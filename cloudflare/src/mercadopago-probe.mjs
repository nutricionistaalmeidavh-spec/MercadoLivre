import { getValidToken } from "./token-service.mjs";
import { listSellers } from "./repository.mjs";

const API = "https://api.mercadopago.com";
const PROBE_ID = "mercadopago-probe-1";

async function call(path, accessToken, init = {}) {
  const response = await fetch(API + path, {
    ...init,
    headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000)
  });
  return { status: response.status, ok: response.ok, data: await response.json().catch(() => ({})) };
}
const reason = (r) => (r.ok ? null : String(r.data?.message || r.data?.error || "").slice(0, 160));

/**
 * Teste único: a autorização do Mercado Livre também serve para cobrar pelo Mercado Pago?
 * Cria um link de pagamento que vence em 10 minutos e não é enviado a ninguém; não movimenta dinheiro.
 * Guarda só situação e motivo na auditoria, nunca token, link ou dados da conta.
 */
export async function runMercadoPagoProbe(env, { now = Date.now() } = {}) {
  // A reserva vem antes das chamadas: o teste roda uma única vez, mesmo com rotinas simultâneas.
  const claim = await env.DB.prepare("INSERT OR IGNORE INTO audit_events (id, at, actor_id, action, entity_type, entity_id, metadata) VALUES (?, ?, 'system', 'mercadopago.probe', 'integration', 'mercadopago', '{\"state\":\"started\"}')")
    .bind(PROBE_ID, now).run();
  if (Number(claim.meta?.changes || 0) !== 1) return null;
  let result;
  try {
    const [seller] = await listSellers(env);
    if (!seller) throw new Error("NOT_CONNECTED");
    const { access_token: token } = await getValidToken(env, seller.seller_id);
    const account = await call("/users/me", token);
    const payments = await call("/v1/payments/search?limit=1", token);
    const subscriptions = await call("/preapproval/search?limit=1", token);
    const link = await call("/checkout/preferences", token, {
      method: "POST",
      body: JSON.stringify({
        items: [{ title: "Teste de integração ArtiSys", quantity: 1, currency_id: "BRL", unit_price: 39.9 }],
        external_reference: PROBE_ID,
        expires: true,
        expiration_date_to: new Date(now + 10 * 60_000).toISOString()
      })
    });
    result = {
      state: "finished",
      account: { status: account.status, same_seller: String(account.data?.id || "") === String(seller.seller_id), reason: reason(account) },
      payments: { status: payments.status, reason: reason(payments) },
      subscriptions: { status: subscriptions.status, reason: reason(subscriptions) },
      payment_link: { status: link.status, created: Boolean(link.ok && link.data?.init_point), reason: reason(link) }
    };
  } catch (error) {
    result = { state: "failed", reason: String(error?.message || error).slice(0, 160) };
  }
  await env.DB.prepare("UPDATE audit_events SET metadata=? WHERE id=?").bind(JSON.stringify(result), PROBE_ID).run();
  return result;
}
