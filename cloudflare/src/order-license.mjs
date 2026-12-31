// Licença de um pedido, pelas mãos do dono: consultar, liberar com o e-mail do comprador e reenviar o código.
import { evaluateOrderEligibility, fetchOrder } from "./mercadolivre.mjs";
import { getItemMessageRules } from "./repository.mjs";
import { readBuyerEmail } from "./buyer-email.mjs";
import { LICENSE_PRODUCTS, resendCentralLicense } from "./license-authorities.mjs";
import { releaseByOwner } from "./license-release.mjs";
import { appendAuditEvent } from "./audit.mjs";

const BUSY = new Set(["RELEASING", "RELEASED", "NOTIFYING"]);
const RELEASE_ERRORS = {
  LICENSE_ALREADY_ACTIVE: "Este e-mail já tem uma licença ativa deste sistema. Se for o mesmo cliente, reenvie o código pela lista de licenças.",
  ORDER_ALREADY_RELEASED: "Este pedido já foi liberado para outro e-mail. Confira na lista de licenças.",
  OBRA_NOT_CONFIRMED: "O Obra na Mão não confirmou. Confira no painel do Obra se a empresa foi criada antes de tentar de novo.",
  EMAIL_NOT_SENT: "A licença foi criada, mas o e-mail não saiu. Tente de novo em instantes: não será criada outra.",
  IN_PROGRESS: "O agente está liberando este pedido agora. Atualize em um minuto."
};
const RESEND_ERRORS = {
  resend_too_soon: "Acabou de sair um código. Espere um minuto antes de reenviar.",
  license_not_active: "Esta licença não está ativa.",
  license_not_found: "Licença não encontrada na Central.",
  product_not_supported: "Este sistema não tem reenvio pelo painel."
};
const periodLabel = (period) => ({ lifetime: "vitalícia", "1m": "1 mês", "3m": "3 meses", "6m": "6 meses", "12m": "1 ano", "24m": "2 anos", "48m": "4 anos" })[period] || String(period);

async function load(env, sellerId, orderId) {
  const [order, request] = await Promise.all([
    fetchOrder(env, orderId, sellerId),
    env.DB.prepare("SELECT * FROM license_requests WHERE order_id=? AND seller_id=?").bind(orderId, String(sellerId)).first()
  ]);
  const rules = (await getItemMessageRules(env, sellerId, order.itemIds)).filter((rule) => rule.license_product && rule.license_period);
  return { order, request, rules };
}

function whyNot({ order, request, rules }) {
  if (request?.license_id) return "Licença já liberada.";
  if (BUSY.has(request?.state)) return RELEASE_ERRORS.IN_PROGRESS;
  if (request?.product === "OBRA" && request.reason === "OBRA_NOT_CONFIRMED") return RELEASE_ERRORS.OBRA_NOT_CONFIRMED;
  if (!evaluateOrderEligibility(order).eligible) return "Pedido cancelado, sem pagamento aprovado ou com suspeita de fraude.";
  if (!rules.length) return "Este anúncio não tem sistema e validade definidos. Configure em Anúncios.";
  const units = (Array.isArray(order.raw?.order_items) ? order.raw.order_items : []).reduce((sum, line) => sum + Number(line?.quantity || 1), 0);
  if (units > 1 || rules.length > 1) return "Compra com mais de uma licença: libere na Central, uma por e-mail.";
  return null;
}

async function describe(env, sellerId, orderId) {
  const data = await load(env, sellerId, orderId);
  const blocked = whyNot(data);
  const [rule] = data.rules;
  const licenseId = String(data.request?.license_id || "");
  return {
    ok: true,
    product: rule ? LICENSE_PRODUCTS[rule.license_product] || rule.license_product : null,
    period: rule ? periodLabel(rule.license_period) : null,
    can_release: !blocked,
    blocked,
    license_id: licenseId.startsWith("license-") ? licenseId : null
  };
}

export async function resendLicense(env, licenseId, orderId = null) {
  if (!/^license-[a-f0-9-]{8,64}$/.test(String(licenseId || ""))) return { error: "Licença inválida.", status: 400 };
  const result = await resendCentralLicense(env, licenseId);
  await appendAuditEvent(env, { actorId: "admin", action: result.sent ? "license.code_resent" : "license.code_not_resent", entityType: orderId ? "order" : "license", entityId: String(orderId || licenseId), metadata: { license_id: licenseId, reason: result.reason || null } });
  return result.sent ? { ok: true, message: "Código novo enviado para o e-mail da licença. O anterior deixou de valer." } : { error: RESEND_ERRORS[result.reason] || "Não foi possível reenviar agora. Tente de novo em instantes.", status: 409 };
}

export async function handleOrderLicenseApi(env, request, sellerId) {
  if (request.method === "GET") {
    const orderId = new URL(request.url).searchParams.get("order_id") || "";
    return /^\d{6,24}$/.test(orderId) ? describe(env, sellerId, orderId) : { error: "Pedido inválido.", status: 400 };
  }
  if (request.method !== "POST") return { error: "Método não permitido.", status: 405 };
  const body = await request.json().catch(() => null);
  if (body?.action === "resend") return resendLicense(env, body.license_id, /^\d{6,24}$/.test(String(body.order_id || "")) ? String(body.order_id) : null);
  const orderId = String(body?.order_id || "");
  if (body?.action !== "release" || !/^\d{6,24}$/.test(orderId)) return { error: "Pedido inválido.", status: 400 };

  const typed = String(body.email || "").trim();
  const read = readBuyerEmail(typed);
  if (read?.problem === "MISTYPED_EMAIL") return { error: `Confira o endereço: "${read.email}" parece digitado errado.`, status: 422 };
  if (!read?.email || read.email !== typed.toLowerCase()) return { error: "Informe um único e-mail válido.", status: 422 };

  const data = await load(env, sellerId, orderId);
  const blocked = whyNot(data);
  if (blocked) return { error: blocked, status: 409 };
  const result = await releaseByOwner(env, { order: data.order, sellerId, rule: data.rules[0], previous: data.request || null, email: read.email, notify: body.notify === true });
  if (!result.released) return { error: RELEASE_ERRORS[result.reason] || "A Central não liberou agora. Tente de novo em instantes: não será criada licença repetida.", status: 409 };
  return { ok: true, message: result.notified === false ? "Licença liberada e e-mail enviado, mas o aviso no chat falhou. Avise o comprador por lá." : result.notified ? "Licença liberada: e-mail enviado e comprador avisado no chat." : "Licença liberada e e-mail enviado." };
}
