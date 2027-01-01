// Quem emite a licença de cada sistema. O painel da Obra fica no Worker ligado por OBRA_LICENSING;
// os demais ficam na Central de Licenças, em outra conta Cloudflare.
const CENTRAL_RELEASES_URL = "https://pdv-artisys.sistema-artisys.workers.dev/v1/agent/releases";
const CENTRAL_LICENSES_URL = "https://pdv-artisys.sistema-artisys.workers.dev/v1/agent/licenses";
const OBRA_MODULES = ["finance", "rh", "contracts", "rdo", "obra360", "dre", "procurement", "measurements", "documents", "universidade", "ai"];

export const LICENSE_PRODUCTS = Object.freeze({
  PDV: "PDV ArtiSys",
  OFICINA: "ArtiSys Oficina",
  ALMOXARIFADO: "ArtiSys Almoxarifado",
  PETSHOP: "PetShop ArtiSys",
  POSPDV: "POSPDV ArtiSys",
  MARKETPDV: "MarketPDV",
  LOJA_ROUPAS: "Loja de Roupas ArtiSys",
  NUTRIWAY: "NutriWay",
  WPPPROSPECTOR: "ArtiSys CRM", // sem "WhatsApp": este nome vai no chat e o Mercado Livre pode barrar
  HOLERITE: "ArtiSys Ponto e Holerite",
  BARBEARIA: "Nexus Barber",
  OBRA: "Obra na Mão"
});
export const LICENSE_PERIODS = Object.freeze({ lifetime: 0, "1m": 1, "3m": 3, "6m": 6, "12m": 12, "24m": 24, "48m": 48 });

/** Vencimento no calendário de Brasília. 31/01 + 1 mês vira 28 ou 29/02, nunca março. */
export function expiryDate(period, now = new Date()) {
  if (!Object.hasOwn(LICENSE_PERIODS, period)) throw new TypeError("Validade desconhecida.");
  const months = LICENSE_PERIODS[period];
  if (!months) return null;
  const [year, month, day] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now).split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, lastDay))).toISOString().slice(0, 10);
}

const retry = (reason) => ({ retry: true, reason });
const attention = (reason) => ({ attention: true, reason });

async function sign(jwk, content) {
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(content)));
  return btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function postSigned(url, jwk, body) {
  const timestamp = String(Date.now());
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", "x-artisys-timestamp": timestamp, "x-artisys-signature": await sign(jwk, `${timestamp}.${body}`) },
    body,
    signal: AbortSignal.timeout(20_000)
  });
}

/** Licenças dos sistemas desktop, só leitura. A Central valida os filtros; aqui só passam os campos conhecidos. */
export async function listCentralLicenses(env, { q = "", product = "", status = "all", limit = 30, offset = 0 } = {}) {
  let jwk;
  try { jwk = JSON.parse(env.LICENSE_AGENT_SIGNING_JWK || ""); } catch { return { error: "Chave da Central não configurada.", status: 503 }; }
  let response;
  try {
    response = await postSigned(CENTRAL_LICENSES_URL, jwk, JSON.stringify({ action: "licenses.list", q: String(q).slice(0, 120), product: String(product), status: String(status), limit: Number(limit), offset: Number(offset) }));
  } catch { return { error: "A Central de Licenças não respondeu. Tente de novo em instantes.", status: 502 }; }
  const data = await response.json().catch(() => null);
  if (response.status === 400) return { error: "Filtro inválido.", status: 400 };
  if (!response.ok || !Array.isArray(data?.licenses)) return { error: "A Central de Licenças está indisponível.", status: 502 };
  return data;
}

/** O destino é sempre o e-mail gravado na licença; daqui só vai o identificador. */
export async function resendCentralLicense(env, licenseId) {
  let jwk;
  try { jwk = JSON.parse(env.LICENSE_AGENT_SIGNING_JWK || ""); } catch { return { sent: false, reason: "signing_key_missing" }; }
  try {
    const response = await postSigned(`${CENTRAL_LICENSES_URL}/resend`, jwk, JSON.stringify({ action: "licenses.resend", licenseId: String(licenseId) }));
    const data = await response.json().catch(() => ({}));
    return response.ok && data.delivery?.status === "sent" ? { sent: true } : { sent: false, reason: String(data.error || "email_not_sent") };
  } catch { return { sent: false, reason: "central_unreachable" }; }
}

/** Ações da tela da Central. Devolve o corpo e o status dela; quem chama decide o que mostrar. */
export async function manageCentralLicense(env, payload) {
  let jwk;
  try { jwk = JSON.parse(env.LICENSE_AGENT_SIGNING_JWK || ""); } catch { return { ok: false, status: 503, data: {} }; }
  try {
    const response = await postSigned(`${CENTRAL_LICENSES_URL}/manage`, jwk, JSON.stringify(payload));
    return { ok: response.ok, status: response.status, data: await response.json().catch(() => ({})) };
  } catch { return { ok: false, status: 504, data: {} }; }
}

async function releaseAtCentral(env, { orderId, source = "ml", product, email, expiresOn }) {
  let jwk;
  try { jwk = JSON.parse(env.LICENSE_AGENT_SIGNING_JWK || ""); } catch { return attention("SIGNING_KEY_MISSING"); }
  const body = JSON.stringify({ orderRef: `${source}-${orderId}`, product, email, ...(expiresOn ? { expiresOn } : { lifetime: true }) });
  let response;
  try {
    response = await postSigned(CENTRAL_RELEASES_URL, jwk, body);
  } catch { return retry("CENTRAL_UNREACHABLE"); }
  const result = await response.json().catch(() => ({}));
  if (response.status === 409 && result.error === "active_license_exists") return attention("LICENSE_ALREADY_ACTIVE");
  if (response.status === 409 && result.error === "release_in_progress") return retry("RELEASE_IN_PROGRESS");
  if (response.status === 429 || response.status >= 500) return retry(String(result.error || "CENTRAL_UNAVAILABLE").toUpperCase());
  if (!response.ok || result.status !== "released") return attention(String(result.error || "CENTRAL_REJECTED").toUpperCase());
  // A Central reconhece o pedido repetido: tentar de novo reenvia o e-mail sem criar outra licença.
  return result.delivery?.status === "sent" ? { released: true, licenseId: String(result.licenseId || "") } : retry("EMAIL_NOT_SENT");
}

async function releaseAtObra(env, { orderId, source = "ml", email, expiresOn, buyerName }) {
  const secret = String(env.OBRA_LICENSE_CENTER_WRITE_SECRET || "").trim();
  if (!env.OBRA_LICENSING?.fetch || !secret) return attention("OBRA_LICENSING_MISSING");
  let response;
  try {
    response = await env.OBRA_LICENSING.fetch(new Request("https://obra.internal/api/internal/license-center/obra/companies", {
      method: "POST",
      headers: { "content-type": "application/json", "x-artisys-license-center-write-secret": secret },
      body: JSON.stringify({
        name: `${buyerName || "Cliente"} (${source === "web" ? "Site" : "ML"} ${source === "web" ? orderId.slice(0, 8) : orderId})`,
        adminEmail: email,
        plan: expiresOn ? "manual" : "lifetime-manual",
        ...(expiresOn ? { expiresAt: expiresOn } : { lifetime: true }),
        maxUsers: 10,
        maxProjects: 5,
        maxDevices: 2,
        modules: OBRA_MODULES,
        channels: ["desktop"] // web e celular são contratados à parte e ligados no painel do Obra
      })
    }));
  } catch { return attention("OBRA_NOT_CONFIRMED"); }
  const result = await response.json().catch(() => ({}));
  if (response.status === 409) return attention("LICENSE_ALREADY_ACTIVE");
  // Esta emissão não reconhece pedido repetido: na dúvida, alguém confere em vez de o agente insistir.
  if (!response.ok || !result.license?.id) return attention("OBRA_NOT_CONFIRMED");
  return result.delivery?.status === "sent" ? { released: true, licenseId: String(result.license.id) } : { ...attention("EMAIL_NOT_SENT"), licenseId: String(result.license.id) };
}

/** request.source: "ml" (padrão) ou "web", para vendas do site. */
export function releaseLicense(env, request) {
  const expiresOn = expiryDate(request.period);
  return request.product === "OBRA" ? releaseAtObra(env, { ...request, expiresOn }) : releaseAtCentral(env, { ...request, expiresOn });
}
