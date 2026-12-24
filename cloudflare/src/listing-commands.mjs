import { getValidToken } from "./token-service.mjs";
import { mlRequest } from "./mercadolivre.mjs";
import { appendAuditEvent } from "./audit.mjs";

const MAX_ATTEMPTS = 5;

/**
 * Pausa os anúncios pedidos em listing_commands. Confere antes que o anúncio é do seller conectado e
 * só marca como feito quando o Mercado Livre devolve o anúncio pausado. Não exclui nem encerra anúncio.
 */
export async function runListingCommands(env, { now = Date.now() } = {}) {
  const { results } = await env.DB.prepare("SELECT seller_id, item_id, requested_by, requested_at, attempts FROM listing_commands WHERE finished_at IS NULL ORDER BY requested_at LIMIT 10").all();
  for (const row of results || []) {
    let outcome;
    try { outcome = await pause(env, row); } catch (error) { outcome = { retry: true, result: String(error?.message || error).slice(0, 160) }; }
    const attempts = Number(row.attempts) + 1, finished = !outcome.retry || attempts >= MAX_ATTEMPTS;
    await env.DB.prepare("UPDATE listing_commands SET attempts=?, finished_at=?, result=? WHERE seller_id=? AND item_id=? AND requested_at=?")
      .bind(attempts, finished ? now : null, outcome.result, row.seller_id, row.item_id, row.requested_at).run();
    if (outcome.paused) {
      await env.DB.prepare("UPDATE listing_status SET active=0, checked_at=? WHERE seller_id=? AND item_id=?").bind(now, row.seller_id, row.item_id).run();
      await appendAuditEvent(env, { actorId: String(row.requested_by), action: "listing.paused", entityType: "listing", entityId: row.item_id, metadata: { seller_id: row.seller_id } });
    }
  }
}

async function pause(env, { seller_id: sellerId, item_id: itemId }) {
  const token = await getValidToken(env, sellerId);
  const path = `/items/${encodeURIComponent(itemId)}`;
  const current = await mlRequest(path, token.access_token);
  if (!current.ok) return { retry: current.status >= 500 || current.status === 429, result: `LOOKUP_${current.status}` };
  if (String(current.data?.seller_id || "") !== String(sellerId)) return { result: "NOT_OWNED" };
  if (current.data.status === "paused") return { paused: true, result: "ALREADY_PAUSED" };
  if (current.data.status !== "active") return { result: `NOT_ACTIVE_${String(current.data.status || "").slice(0, 40)}` };
  const response = await mlRequest(path, token.access_token, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "paused" }) });
  if (response.ok && response.data?.status === "paused") return { paused: true, result: "PAUSED" };
  return { retry: response.ok || response.status >= 500 || response.status === 429, result: `UPDATE_${response.status} ${String(response.data?.message || "").slice(0, 120)}`.trim() };
}
