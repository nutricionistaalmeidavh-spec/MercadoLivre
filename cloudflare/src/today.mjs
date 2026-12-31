// Resumo do dia para o Início: o que vendeu, quem o agente está esperando e o que precisa do dono.
import { getValidToken } from "./token-service.mjs";
import { mlRequest } from "./mercadolivre.mjs";
import { appendAuditEvent } from "./audit.mjs";
import { LICENSE_PRODUCTS } from "./license-authorities.mjs";

const DAY = 24 * 60 * 60_000;
const PAGE = 50;
const dayInBrasilia = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" });

async function recentOrders(env, sellerId) {
  try {
    const token = await getValidToken(env, sellerId);
    const query = new URLSearchParams({ seller: String(sellerId), limit: String(PAGE), offset: "0", sort: "date_desc" });
    const response = await mlRequest(`/orders/search?${query}`, token.access_token);
    return response.ok && Array.isArray(response.data?.results) ? response.data.results : null;
  } catch {
    return null; // Mercado Livre fora do ar não pode esconder o que está esperando ação.
  }
}

/** Pedido entregue ou atendido pelo vendedor já se resolveu, mesmo que o alerta antigo continue aberto. */
async function openAttention(env, sellerId, now) {
  const result = await env.DB.prepare(`
    SELECT a.entity_id AS order_id, a.id, a.title, a.severity, a.reason, a.updated_at
    FROM alerts a
    LEFT JOIN license_requests l ON l.order_id = a.entity_id
    LEFT JOIN automation_runs r ON r.order_id = a.entity_id AND r.seller_id = ?
    WHERE a.status = 'active' AND a.entity_kind = 'order' AND a.severity IN ('warning', 'critical')
      AND a.updated_at > CASE WHEN a.id LIKE 'license:%' THEN ? ELSE ? END
      AND COALESCE(l.state, '') NOT IN ('DONE', 'MANUAL')
      AND (a.id LIKE 'license:%' OR (l.order_id IS NULL AND COALESCE(r.reason, '') <> 'SELLER_ALREADY_WROTE' AND COALESCE(r.state, '') <> 'SENT'))
    ORDER BY CASE a.severity WHEN 'critical' THEN 0 ELSE 1 END, a.updated_at DESC
    LIMIT 100
  `).bind(String(sellerId), now - 30 * DAY, now - 7 * DAY).all();
  const byOrder = new Map();
  for (const row of result.results || []) {
    if (!byOrder.has(row.order_id)) byOrder.set(row.order_id, { order_id: String(row.order_id), title: String(row.title), severity: String(row.severity), at: Number(row.updated_at) });
  }
  return [...byOrder.values()];
}

export async function getToday(env, sellerId, { now = Date.now() } = {}) {
  const today = dayInBrasilia.format(now);
  const startOfDay = Date.parse(`${today}T00:00:00-03:00`);
  const [orders, waiting, delivered, attention] = await Promise.all([
    recentOrders(env, sellerId),
    env.DB.prepare("SELECT order_id, product, created_at FROM license_requests WHERE seller_id=? AND state='AWAITING_EMAIL' ORDER BY created_at LIMIT 50").bind(String(sellerId)).all(),
    env.DB.prepare("SELECT COUNT(DISTINCT entity_id) AS total FROM audit_events WHERE action='license.released' AND entity_type='order' AND at>=?").bind(startOfDay).first(),
    openAttention(env, sellerId, now)
  ]);
  const paidToday = (orders || []).filter((order) => order?.status === "paid" && order.date_created && dayInBrasilia.format(new Date(order.date_created)) === today);
  const buyers = new Map((orders || []).map((order) => [String(order?.id || ""), String(order?.buyer?.nickname || "")]));
  const oldest = orders?.at(-1)?.date_created;
  return {
    ok: true,
    sales: orders ? {
      count: paidToday.length,
      amount: paidToday.reduce((sum, order) => sum + Number(order.total_amount || 0), 0),
      more: orders.length === PAGE && Boolean(oldest) && dayInBrasilia.format(new Date(oldest)) === today
    } : null,
    delivered: Number(delivered?.total || 0),
    waiting: (waiting.results || []).map((row) => ({ order_id: String(row.order_id), product: LICENSE_PRODUCTS[row.product] || String(row.product), at: Number(row.created_at), buyer: buyers.get(String(row.order_id)) || null })),
    attention: attention.map((item) => ({ ...item, buyer: buyers.get(item.order_id) || null }))
  };
}

/** "Já resolvi": tira o pedido da lista. Se o problema voltar, o alerta reabre sozinho. */
export async function resolveAttention(env, sellerId, orderId) {
  const now = Date.now();
  const result = await env.DB.prepare("UPDATE alerts SET status='dismissed', dismissed_at=?, dismissed_by='admin', dismiss_reason='resolved_by_owner', updated_at=? WHERE entity_kind='order' AND entity_id=? AND status='active'")
    .bind(now, now, String(orderId)).run();
  const changed = Number(result.meta?.changes || 0);
  if (changed) await appendAuditEvent(env, { actorId: "admin", action: "attention.resolved", entityType: "order", entityId: String(orderId), metadata: { seller_id: String(sellerId), alerts: changed } });
  return { ok: true, resolved: changed };
}

export async function handleTodayApi(env, request, sellerId) {
  if (request.method === "GET") return getToday(env, sellerId);
  if (request.method !== "POST") return { error: "Método não permitido.", status: 405 };
  const body = await request.json().catch(() => ({}));
  const orderId = String(body?.order_id || "");
  if (body?.action !== "resolve" || !/^\d{6,24}$/.test(orderId)) return { error: "Pedido inválido.", status: 400 };
  return resolveAttention(env, sellerId, orderId);
}
