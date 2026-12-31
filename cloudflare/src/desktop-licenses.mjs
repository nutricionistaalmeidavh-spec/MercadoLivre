// Central de Licenças dentro do painel: liberar e administrar os sistemas desktop.
// As regras continuam na Central; aqui ficam a conferência do que foi digitado, a auditoria e as mensagens.
import { appendAuditEvent } from "./audit.mjs";
import { maskEmail, readBuyerEmail } from "./buyer-email.mjs";
import { LICENSE_PERIODS, expiryDate, manageCentralLicense } from "./license-authorities.mjs";

const LICENSE_ID = /^license-[a-f0-9-]{8,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (error, status = 400) => ({ error, status });

function validity(body) {
  if (body.period === "date") return DATE.test(String(body.expires_on || "")) ? { expiresOn: body.expires_on } : null;
  if (!Object.hasOwn(LICENSE_PERIODS, String(body.period || ""))) return null;
  const expiresOn = expiryDate(body.period);
  return expiresOn ? { expiresOn } : { lifetime: true };
}

function toCentral(body) {
  if (body.action === "issue") {
    const typed = String(body.email || "").trim();
    const read = readBuyerEmail(typed);
    if (read?.problem === "MISTYPED_EMAIL") return fail(`Confira o endereço: "${read.email}" parece digitado errado.`, 422);
    if (!read?.email || read.email !== typed.toLowerCase()) return fail("Informe um único e-mail válido.", 422);
    if (!/^[A-Z0-9_]{2,40}$/.test(String(body.product || ""))) return fail("Escolha o sistema.", 422);
    const until = validity(body);
    if (!until) return fail("Escolha a validade.", 422);
    return { action: "licenses.issue", product: body.product, email: read.email, ...until, ...(body.product === "WPPPROSPECTOR" ? { maxDevices: Number(body.max_devices || 3) } : {}) };
  }
  if (body.action === "recovery") return { action: "licenses.recovery", email: String(body.email || ""), installationId: String(body.computer_id || "") };
  if (!LICENSE_ID.test(String(body.license_id || ""))) return fail("Licença inválida.");
  const licenseId = body.license_id;
  if (body.action === "code") return { action: "licenses.code", licenseId };
  if (body.action === "status" && ["ACTIVE", "SUSPENDED", "CANCELLED"].includes(body.status)) return { action: "licenses.status", licenseId, status: body.status };
  if (body.action === "limit" && Number.isInteger(body.max_devices) && body.max_devices >= 1 && body.max_devices <= 20) return { action: "licenses.limit", licenseId, maxDevices: body.max_devices };
  if (body.action === "computer" && body.computer_id) return { action: "licenses.device", licenseId, installationId: String(body.computer_id) };
  return fail("Ação inválida.");
}

function explain({ status, data }, action) {
  if (status === 504) return "A Central não respondeu a tempo. Confira na lista se a ação foi feita antes de repetir.";
  if (action === "licenses.issue" && status === 409) return "Este e-mail já tem licença ativa deste sistema. Abra o sistema abaixo e use Novo código.";
  if (action === "licenses.limit" && status === 409) return "O limite não pode ser menor que os computadores já ativados.";
  if (status === 404 || (status === 409 && action === "licenses.code")) return "Licença ativa não encontrada.";
  if (/instalador|distribui|assinatura/i.test(String(data.error || ""))) return "O instalador deste sistema ainda não está disponível na Central.";
  return "A Central não concluiu a ação. Tente de novo em instantes.";
}

export async function manageDesktopLicense(env, body) {
  const payload = toCentral(body && typeof body === "object" ? body : {});
  if (payload.error) return payload;
  const result = await manageCentralLicense(env, payload);
  const licenseId = payload.licenseId || result.data.licenseId || null;
  await appendAuditEvent(env, {
    actorId: "admin", action: `central.${payload.action.replace("licenses.", "")}${result.ok ? "" : "_failed"}`, entityType: "license", entityId: String(licenseId || "nova"),
    metadata: { product: payload.product || null, email: payload.email ? maskEmail(payload.email) : null, status: payload.status || null, http: result.status }
  });
  if (!result.ok) return fail(explain(result, payload.action), result.status === 504 ? 504 : 409);
  const { code = null, codeExpiresAt = null, expiresAt = null, delivery = null } = result.data;
  return { ok: true, license_id: licenseId, code, code_expires_at: codeExpiresAt || (payload.action === "licenses.recovery" ? expiresAt : null), emailed: delivery ? delivery.status === "sent" : null };
}
