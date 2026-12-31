// Chave de acesso (Face ID) do painel. A senha continua valendo como reserva.
// Mesmo desenho já usado na Central de Licenças: desafio de uso único e verificação do rosto obrigatória.
import { decryptJson, encryptJson, sha256Base64Url, timingSafeSecretEqual } from "./crypto.mjs";

export const STEP_COOKIE = "artisys_step";
const MAX_KEYS = 8;
const CHALLENGE_MS = 120_000;
const STEP_MS = 5 * 60_000;
const ATTEMPTS_PER_MINUTE = 10;
const PRIVATE = new Set(["list", "register-options", "register", "confirm-options", "confirm", "remove"]);
const PUBLIC = new Set(["login-options", "login"]);

const encode = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const decode = (value) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=")), (char) => char.charCodeAt(0));
const idOf = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,1024}$/.test(value) ? value : null;
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });
const cookie = (name, value, maxAge) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

/** Limite por minuto. Se a tabela ainda não existir, não tranca o dono do lado de fora. */
export async function allowAttempt(env, request, kind) {
  const bucket = Math.floor(Date.now() / 60_000);
  try {
    const subject = await sha256Base64Url(`${kind}:${request.headers.get("cf-connecting-ip") || "unknown"}:${env.ADMIN_SESSION_SECRET}`);
    const result = await env.DB.prepare("INSERT INTO admin_attempts (subject, bucket, hits) VALUES (?, ?, 1) ON CONFLICT(subject, bucket) DO UPDATE SET hits=hits+1 WHERE hits<?").bind(subject, bucket, ATTEMPTS_PER_MINUTE).run();
    if (Number(result.meta?.changes || 0) !== 1) return false;
    await env.DB.prepare("DELETE FROM admin_attempts WHERE bucket<?").bind(bucket - 10).run();
    return true;
  } catch (error) {
    console.error("attempt_limit_unavailable", { message: String(error?.message || error).slice(0, 120) });
    return true;
  }
}

/** Confirmação recente do dono, presa à sessão que confirmou. */
export async function stepCookie(env, sessionToken) {
  const token = await encryptJson({ kind: "step_v1", session: await sha256Base64Url(sessionToken), exp: Date.now() + STEP_MS }, env.ADMIN_SESSION_SECRET);
  return cookie(STEP_COOKIE, token, STEP_MS / 1000);
}
export async function hasRecentStep(env, stepToken, sessionToken) {
  if (!stepToken || !sessionToken) return false;
  try {
    const step = await decryptJson(stepToken, env.ADMIN_SESSION_SECRET);
    return step?.kind === "step_v1" && Number(step.exp) > Date.now() && step.session === await sha256Base64Url(sessionToken);
  } catch { return false; }
}

export async function handlePasskeys(request, env, { action, sessionToken, stepToken, newSession }) {
  const url = new URL(request.url);
  if (!PRIVATE.has(action) && !PUBLIC.has(action)) return json({ error: "Rota não encontrada." }, 404);
  if (url.protocol !== "https:" || !env.ADMIN_SESSION_SECRET || !env.ADMIN_PASSWORD) return json({ error: "Face ID indisponível neste endereço." }, 404);
  if (request.method !== (action === "list" ? "GET" : "POST")) return json({ error: "Método não permitido." }, 405);
  if (action !== "list" && request.headers.get("origin") !== url.origin) return json({ error: "Origem inválida." }, 403);
  if (PRIVATE.has(action) && !sessionToken) return json({ error: "Acesso administrativo necessário." }, 401);

  // Trocar a senha do painel invalida as chaves cadastradas com a senha antiga.
  const scope = await sha256Base64Url(JSON.stringify(["PANEL_PASSKEY_V1", env.ADMIN_SESSION_SECRET, env.ADMIN_PASSWORD, url.origin]));
  const session = PRIVATE.has(action) ? await sha256Base64Url(sessionToken) : "";
  const sql = (query, ...args) => env.DB.prepare(query).bind(...args);
  const keys = async () => (await sql("SELECT id, label, created_at, last_used_at FROM admin_passkeys WHERE scope=? ORDER BY created_at", scope).all()).results || [];
  if (action === "list") return json({ keys: await keys(), confirmed: await hasRecentStep(env, stepToken, sessionToken) });
  if (!await allowAttempt(env, request, "passkey")) return json({ error: "Muitas tentativas. Aguarde um minuto." }, 429);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Dados inválidos." }, 400);
  if ((action === "register-options" || action === "remove") && !await timingSafeSecretEqual(body.password, env.ADMIN_PASSWORD)) return json({ error: "Senha incorreta." }, 403);
  if (action === "remove") {
    const removed = await sql("DELETE FROM admin_passkeys WHERE id=? AND scope=?", String(body.id || ""), scope).run();
    return Number(removed.meta?.changes || 0) === 1 ? json({ removed: true }) : json({ error: "Chave não encontrada." }, 404);
  }

  const lib = await import("@simplewebauthn/server");
  const now = Date.now();
  const purpose = action.replace("-options", "");
  if (action.endsWith("-options")) {
    const existing = await keys();
    if (action === "register-options" && existing.length >= MAX_KEYS) return json({ error: "Limite de chaves atingido. Remova uma antes." }, 409);
    const options = action === "register-options"
      ? await lib.generateRegistrationOptions({ rpName: "ArtiSys", rpID: url.hostname, userName: "artisys", userDisplayName: "Painel ArtiSys", userID: new TextEncoder().encode(scope), attestationType: "none", supportedAlgorithmIDs: [-7, -257], authenticatorSelection: { residentKey: "required", userVerification: "required" }, excludeCredentials: existing.map(({ id }) => ({ id })) })
      : await lib.generateAuthenticationOptions({ rpID: url.hostname, userVerification: "required", allowCredentials: purpose === "confirm" ? existing.map(({ id }) => ({ id })) : [] });
    const id = crypto.randomUUID();
    await sql("DELETE FROM admin_passkey_challenges WHERE expires_at<=?", now).run();
    await sql("INSERT INTO admin_passkey_challenges (id, scope, purpose, challenge, session_digest, expires_at) VALUES (?, ?, ?, ?, ?, ?)", id, scope, purpose, options.challenge, session, now + CHALLENGE_MS).run();
    return json({ id, options });
  }

  const credentialId = idOf(body.response?.id);
  if (!idOf(body.id) || !credentialId || body.response.type !== "public-key") return json({ error: "Resposta da chave inválida." }, 400);
  const challenge = await sql("DELETE FROM admin_passkey_challenges WHERE id=? AND purpose=? AND scope=? AND session_digest=? AND expires_at>? RETURNING challenge", body.id, purpose, scope, session, now).first();
  if (!challenge) return json({ error: "Pedido expirado ou já usado. Tente de novo." }, 400);
  const expected = { expectedChallenge: challenge.challenge, expectedOrigin: url.origin, expectedRPID: url.hostname, requireUserVerification: true };

  if (action === "register") {
    const result = await lib.verifyRegistrationResponse({ ...expected, response: body.response, supportedAlgorithmIDs: [-7, -257] }).catch(() => null);
    const credential = result?.verified ? result.registrationInfo?.credential : null;
    if (!credential || credential.id !== credentialId) return json({ error: "Não foi possível validar a chave." }, 400);
    const label = String(body.label || "").trim().slice(0, 60) || "Meu aparelho";
    const stored = await sql("INSERT INTO admin_passkeys (id, scope, public_key, counter, label, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM admin_passkeys WHERE scope=?)<? ON CONFLICT(id) DO NOTHING", credential.id, scope, encode(credential.publicKey), credential.counter, label, now, scope, MAX_KEYS).run();
    return Number(stored.meta?.changes || 0) === 1 ? json({ registered: true }, 201) : json({ error: "Essa chave já está cadastrada." }, 409);
  }

  const denied = () => json({ error: "Não foi possível confirmar a chave de acesso." }, 403);
  const userHandle = body.response.response?.userHandle;
  if (action === "login" ? !userHandle : false) return denied();
  if (userHandle && userHandle !== encode(new TextEncoder().encode(scope))) return denied();
  const key = await sql("SELECT id, public_key, counter FROM admin_passkeys WHERE id=? AND scope=?", credentialId, scope).first();
  if (!key) return denied();
  const verified = await lib.verifyAuthenticationResponse({ ...expected, response: body.response, credential: { id: key.id, publicKey: decode(key.public_key), counter: key.counter } }).catch(() => null);
  if (!verified?.verified) return denied();
  const used = await sql("UPDATE admin_passkeys SET counter=?, last_used_at=? WHERE id=? AND scope=? AND counter=?", verified.authenticationInfo.newCounter, now, key.id, scope, key.counter).run();
  if (Number(used.meta?.changes || 0) !== 1) return denied();
  return json({ ok: true }, 200, { "set-cookie": action === "login" ? await newSession() : await stepCookie(env, sessionToken) });
}
