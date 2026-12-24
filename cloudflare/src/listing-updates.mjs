import { getValidToken } from "./token-service.mjs";
import { mlRequest } from "./mercadolivre.mjs";
import { appendAuditEvent } from "./audit.mjs";
import { loadCatalog, uploadProductPictures } from "./publisher.mjs";

const ASSETS_REQUEST = { url: "https://assets.local/" };
const MAX_ATTEMPTS = 5;
const json = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Deixa fotos e descrição do anúncio iguais às do catálogo. Não muda título, preço, estoque nem situação. */
export async function runListingUpdates(env, { now = Date.now() } = {}) {
  const row = await env.DB.prepare("SELECT * FROM listing_updates WHERE finished_at IS NULL ORDER BY requested_at LIMIT 1").first();
  if (!row) return;
  let outcome;
  try { outcome = await update(env, row); } catch (error) { outcome = { retry: true, result: String(error?.message || error).slice(0, 300) }; }
  const attempts = Number(row.attempts) + 1;
  await env.DB.prepare("UPDATE listing_updates SET attempts=?, finished_at=?, result=? WHERE seller_id=? AND item_id=? AND requested_at=?")
    .bind(attempts, outcome.retry && attempts < MAX_ATTEMPTS ? null : now, outcome.result, row.seller_id, row.item_id, row.requested_at).run();
  if (outcome.done) await appendAuditEvent(env, { actorId: String(row.requested_by), action: "listing.updated", entityType: "listing", entityId: row.item_id, metadata: { seller_id: row.seller_id, sku: row.sku } });
}

const failure = (step, response) => ({ retry: response.status === 429 || response.status >= 500, result: `${step}_${response.status} ${JSON.stringify(response.data?.cause || response.data || null).slice(0, 600)}` });

async function update(env, row) {
  const product = (await loadCatalog(env, ASSETS_REQUEST)).find((entry) => entry.sku === row.sku);
  if (!product?.images?.length || !product.description) return { result: "SKU_INCOMPLETE" };
  const token = (await getValidToken(env, row.seller_id)).access_token;
  const path = `/items/${encodeURIComponent(row.item_id)}`;
  const current = await mlRequest(path, token);
  if (!current.ok) return failure("LOOKUP", current);
  if (String(current.data?.seller_id || "") !== String(row.seller_id)) return { result: "NOT_OWNED" };
  if (!["active", "paused"].includes(current.data.status)) return { result: `STATUS_${current.data.status}` };

  if (!row.picture_ids) {
    row.picture_ids = JSON.stringify(await uploadProductPictures(env, product, ASSETS_REQUEST, token));
    await env.DB.prepare("UPDATE listing_updates SET picture_ids=? WHERE seller_id=? AND item_id=? AND requested_at=?").bind(row.picture_ids, row.seller_id, row.item_id, row.requested_at).run();
  }
  const pictures = await mlRequest(path, token, json("PUT", { pictures: JSON.parse(row.picture_ids).map((id) => ({ id })) }));
  if (!pictures.ok) return failure("PICTURES", pictures);
  const description = await mlRequest(`${path}/description?api_version=2`, token, json("PUT", { plain_text: product.description }));
  if (!description.ok) return failure("DESCRIPTION", description);

  const [item, text] = [await mlRequest(path, token), await mlRequest(`${path}/description`, token)];
  const count = item.data?.pictures?.length || 0, same = String(text.data?.plain_text || "").trim() === product.description.trim();
  if (count !== product.images.length || !same) return { retry: true, result: `CHECK pictures=${count} description=${same}` };
  return { done: true, result: `UPDATED pictures=${count} status=${item.data.status}` };
}
