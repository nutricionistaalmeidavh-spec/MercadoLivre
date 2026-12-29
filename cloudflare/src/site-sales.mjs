// Porta interna para as vendas do site: só existe por service binding (entrypoint "vendasSite"),
// sem rota pública. A central de pagamentos confirma o pagamento e pede aqui a licença ou o aviso.
import { appendAuditEvent } from "./audit.mjs";
import { maskEmail } from "./buyer-email.mjs";
import { releaseLicense } from "./license-authorities.mjs";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
// Só o que é vendido no site com licença automática, sempre no período anunciado lá.
const SITE_LICENSES = Object.freeze({ PDV: "lifetime", OBRA: "12m" });
const ORDER = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

async function license(env, { orderId, product, email, name }) {
  if (!ORDER.test(String(orderId || "")) || !Object.hasOwn(SITE_LICENSES, product) || !EMAIL.test(String(email || "")) || email.length > 254) return json({ error: "invalid_license_request" }, 422);
  const result = await releaseLicense(env, { orderId, source: "web", product, period: SITE_LICENSES[product], email, buyerName: String(name || "").trim().slice(0, 80) });
  await appendAuditEvent(env, { actorId: "site", action: result.released ? "license.released" : "license.not_released", entityType: "site_order", entityId: orderId, metadata: { product, email: maskEmail(email), reason: result.reason || null, license_id: result.licenseId || null } })
    .catch((error) => console.error("site_license_audit_failed", String(error?.message || error).slice(0, 120)));
  return json({ released: Boolean(result.released), retry: Boolean(result.retry), reason: result.reason || null });
}

async function notice(env, { subject, text }) {
  if (typeof subject !== "string" || !subject.trim() || typeof text !== "string" || text.length > 4000) return json({ error: "invalid_notice" }, 422);
  if (!env.EMAIL?.send || !env.ALERT_EMAIL_TO) return json({ error: "email_not_configured" }, 503);
  await env.EMAIL.send({ from: "contato@artisys.dev", to: env.ALERT_EMAIL_TO, subject: subject.replace(/[\r\n]+/g, " ").slice(0, 150), text });
  return json({ sent: true });
}

export async function handleSiteSales(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const raw = await request.text();
  if (raw.length > 8192) return json({ error: "too_large" }, 413);
  let input;
  try { input = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }
  if (!input || typeof input !== "object") return json({ error: "invalid_json" }, 400);
  try {
    const { pathname } = new URL(request.url);
    if (pathname === "/licenses") return await license(env, input);
    if (pathname === "/notices") return await notice(env, input);
    return json({ error: "not_found" }, 404);
  } catch (error) {
    console.error("site_sales_failed", { message: String(error?.message || error).slice(0, 160) });
    return json({ error: "unavailable" }, 502);
  }
}
