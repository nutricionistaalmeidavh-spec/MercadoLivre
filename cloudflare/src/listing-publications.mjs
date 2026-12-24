import { getValidToken } from "./token-service.mjs";
import { mlRequest } from "./mercadolivre.mjs";
import { appendAuditEvent } from "./audit.mjs";
import { loadCatalog, uploadProductPictures } from "./publisher.mjs";
import { getItemMessageRules, upsertItemMessageRule } from "./repository.mjs";

const ASSETS_REQUEST = { url: "https://assets.local/" };
const JSON_POST = { method: "POST", headers: { "content-type": "application/json" } };
const CREATE_TIMEOUT = 10 * 60_000;
const ACTIVE_TIMEOUT = 48 * 60 * 60_000;
// Identificam o produto antigo ou são calculados pelo Mercado Livre: não vão para o anúncio novo.
const SKIP_ATTRIBUTES = new Set(["SELLER_SKU", "GTIN", "ITEM_CONDITION"]);

// O dono não anuncia licença com este termo: o Mercado Livre não aceita.
const BANNED_TERMS = /vital[ií]ci/i;

const temporary = (status) => status === 429 || status >= 500;
const brief = (value) => JSON.stringify(value ?? null).slice(0, 3000);

/**
 * Cria o anúncio de um SKU do catálogo com categoria, tipo e ficha do anúncio de origem.
 * A criação é tentada uma única vez: resposta incerta vira ATTENTION, para não duplicar anúncio.
 * O anúncio de origem só é pausado depois que o novo aparece ativo e com a mensagem configurada.
 */
export async function runListingPublications(env, { now = Date.now() } = {}) {
  const { results } = await env.DB.prepare("SELECT * FROM listing_publications WHERE state IN ('CHECK','PUBLISH','CREATING','CREATED') ORDER BY requested_at LIMIT 3").all();
  for (const row of results || []) {
    try {
      if (row.state === "CREATING") {
        if (now - Number(row.updated_at) > CREATE_TIMEOUT) await save(env, row, now, { state: "ATTENTION", result: "CREATE_INTERRUPTED: confira no Mercado Livre se o anúncio foi criado." });
      } else if (row.state === "CREATED") await finish(env, row, now);
      else await createOrCheck(env, row, now);
    } catch (error) {
      await save(env, row, now, { result: `RETRY ${String(error?.message || error).slice(0, 300)}` });
    }
  }
}

// Só grava se ninguém mudou a etapa nesse meio tempo: uma execução atrasada não reabre a criação.
async function save(env, row, now, fields) {
  const next = { ...row, ...fields };
  await env.DB.prepare("UPDATE listing_publications SET state=?, updated_at=?, picture_ids=?, item_id=?, permalink=?, result=? WHERE seller_id=? AND sku=? AND state=?")
    .bind(next.state, now, next.picture_ids ?? null, next.item_id ?? null, next.permalink ?? null, next.result ?? null, row.seller_id, row.sku, row.state).run();
  Object.assign(row, next);
}

async function read(path, token) {
  const response = await mlRequest(path, token);
  if (!response.ok && temporary(response.status)) throw new Error(`${path} ${response.status}`);
  return response;
}

export function buildFromSource(product, source, pictureIds, { userProduct }) {
  const own = product.attribute_values_by_id || {};
  const attributes = (source.attributes || [])
    .filter((entry) => entry?.id && !SKIP_ATTRIBUTES.has(entry.id) && !(entry.id in own) && (entry.value_id || entry.value_name))
    .map((entry) => entry.value_id ? { id: entry.id, value_id: entry.value_id, value_name: entry.value_name } : { id: entry.id, value_name: entry.value_name });
  // null no catálogo: o dado do anúncio de origem não vale para este produto e fica de fora.
  for (const [id, value] of Object.entries(own)) if (value != null) attributes.push({ id, value_name: value });
  const shipping = source.shipping || {};
  // Só a garantia se copia; os outros termos (promoções, por exemplo) são do próprio Mercado Livre.
  const warranty = (source.sale_terms || []).filter((entry) => /^WARRANTY_(TYPE|TIME)$/.test(entry?.id));
  return {
    [userProduct ? "family_name" : "title"]: product.title,
    category_id: source.category_id,
    price: Number(product.price),
    currency_id: source.currency_id || "BRL",
    available_quantity: Math.max(1, Number(source.available_quantity || product.available_quantity || 1)),
    buying_mode: source.buying_mode || "buy_it_now",
    listing_type_id: source.listing_type_id,
    condition: source.condition || "new",
    shipping: { mode: shipping.mode || "not_specified", local_pick_up: Boolean(shipping.local_pick_up), free_shipping: Boolean(shipping.free_shipping) },
    ...(warranty.length ? { sale_terms: warranty.map(({ id, value_id, value_name }) => ({ id, ...(value_id ? { value_id } : {}), value_name })) } : {}),
    attributes,
    pictures: pictureIds.map((id) => ({ id }))
  };
}

async function createOrCheck(env, row, now) {
  const product = (await loadCatalog(env, ASSETS_REQUEST)).find((entry) => entry.sku === row.sku);
  if (!product) return save(env, row, now, { state: "FAILED", result: "SKU_NOT_FOUND" });
  const token = (await getValidToken(env, row.seller_id)).access_token;
  const [sourceResponse, me] = [await read(`/items/${encodeURIComponent(row.source_item_id)}`, token), await read("/users/me", token)];
  const source = sourceResponse.data || {};
  if (!sourceResponse.ok || String(source.seller_id || "") !== String(row.seller_id)) return save(env, row, now, { state: "FAILED", result: `SOURCE_${sourceResponse.ok ? "NOT_OWNED" : sourceResponse.status}` });
  if (!me.ok) return save(env, row, now, { state: "FAILED", result: `SELLER_${me.status}` });

  if (!row.picture_ids) {
    row.picture_ids = JSON.stringify(await uploadProductPictures(env, product, ASSETS_REQUEST, token));
    await save(env, row, now, {});
  }
  const payload = buildFromSource(product, source, JSON.parse(row.picture_ids), { userProduct: (me.data?.tags || []).includes("user_product_seller") });
  const old = String(product.replaces_name || "").toLowerCase();
  if (old && JSON.stringify(payload).toLowerCase().includes(old)) return save(env, row, now, { state: "FAILED", result: `OLD_NAME_IN_PAYLOAD ${brief(payload.attributes)}` });

  if (BANNED_TERMS.test(`${JSON.stringify(payload)} ${product.description}`)) return save(env, row, now, { state: "FAILED", result: "BANNED_TERM" });

  const check = await mlRequest("/items/validate", token, { ...JSON_POST, body: JSON.stringify(payload) });
  if (!check.ok && temporary(check.status)) throw new Error(`/items/validate ${check.status}`);
  // O validador responde 400 também quando só há avisos; aviso não impede a criação.
  const causes = Array.isArray(check.data?.cause) ? check.data.cause : [];
  const warnings = causes.length > 0 && causes.every((cause) => cause?.type === "warning");
  if (!check.ok && !warnings) return save(env, row, now, { state: "FAILED", result: `VALIDATE_${check.status} ${brief(check.data?.cause || check.data)}` });
  if (row.state === "CHECK") return save(env, row, now, { state: "CHECKED", result: brief({ source: { title: source.title, price: source.price, sold: source.sold_quantity }, warnings: causes.map((cause) => cause?.code), payload }) });

  const claim = await env.DB.prepare("UPDATE listing_publications SET state='CREATING', updated_at=? WHERE seller_id=? AND sku=? AND state='PUBLISH' AND item_id IS NULL").bind(now, row.seller_id, row.sku).run();
  if (!claim.meta?.changes) return;
  row.state = "CREATING";
  let created;
  try { created = await mlRequest("/items", token, { ...JSON_POST, body: JSON.stringify(payload) }); }
  catch (error) { created = { ok: false, status: 0, data: { message: String(error?.message || error) } }; }
  if (created.ok && created.data?.id) {
    await save(env, row, now, { state: "CREATED", item_id: String(created.data.id), permalink: created.data.permalink || null, result: "CREATED" });
    await appendAuditEvent(env, { actorId: String(row.requested_by), action: "listing.created", entityType: "listing", entityId: String(created.data.id), metadata: { seller_id: row.seller_id, sku: row.sku, source_item_id: row.source_item_id } });
  } else {
    const uncertain = created.ok || created.status === 0 || created.status >= 500;
    await save(env, row, now, { state: uncertain ? "ATTENTION" : "FAILED", result: `CREATE_${created.status} ${brief(created.data?.cause || created.data)}` });
  }
}

async function finish(env, row, now) {
  const age = now - Number(row.requested_at);
  const product = (await loadCatalog(env, ASSETS_REQUEST)).find((entry) => entry.sku === row.sku);
  const token = (await getValidToken(env, row.seller_id)).access_token;
  const path = `/items/${encodeURIComponent(row.item_id)}`;
  // Todo passo confere o que já existe, então repetir a cada minuto não duplica nada.
  const wait = (result) => save(env, row, now, age > ACTIVE_TIMEOUT ? { state: "ATTENTION", result } : { result });

  const current = await mlRequest(`${path}/description`, token);
  if (String(current.data?.plain_text || "").trim() !== product.description.trim()) {
    const method = current.ok && current.data?.plain_text ? "PUT" : "POST";
    const sent = await mlRequest(`${path}/description`, token, { ...JSON_POST, method, body: JSON.stringify({ plain_text: product.description }) });
    if (!sent.ok) return wait(`DESCRIPTION_${sent.status} ${brief(sent.data?.cause || sent.data)}`);
  }

  const rules = await getItemMessageRules(env, row.seller_id, [row.item_id, row.source_item_id]);
  const rule = rules.find((entry) => entry.item_id === row.item_id), base = rules.find((entry) => entry.item_id === row.source_item_id);
  if (!rule) {
    if (!base?.enabled) return wait("SOURCE_RULE_MISSING");
    await upsertItemMessageRule(env, { sellerId: row.seller_id, itemId: row.item_id, itemTitle: product.title, message: base.message, productLink: base.product_link, enabled: true, licenseProduct: base.license_product, licensePeriod: base.license_period });
  }

  const item = await mlRequest(path, token);
  if (!item.ok || item.data?.status !== "active") return wait(`WAITING_ACTIVE ${item.ok ? `${item.data?.status} ${brief(item.data?.sub_status)}` : item.status}`);
  await env.DB.prepare(`INSERT INTO listing_status (seller_id, item_id, title, price, active, checked_at) VALUES (?, ?, ?, ?, 1, ?)
    ON CONFLICT(seller_id, item_id) DO UPDATE SET title=excluded.title, price=excluded.price, active=1, checked_at=excluded.checked_at`)
    .bind(row.seller_id, row.item_id, String(item.data.title || product.title), Number(item.data.price), now).run();
  if (Number(row.pause_source)) {
    await env.DB.prepare("INSERT OR IGNORE INTO listing_commands (seller_id, item_id, command, requested_by, requested_at) VALUES (?, ?, 'pause', ?, ?)")
      .bind(row.seller_id, row.source_item_id, row.requested_by, row.requested_at).run();
  }
  await save(env, row, now, { state: "DONE", result: "ACTIVE", permalink: item.data.permalink || row.permalink });
}
