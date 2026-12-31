import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import worker from "../cloudflare/src/index.mjs";
import { processLicenseRequest } from "../cloudflare/src/license-release.mjs";
import { upsertAlert } from "../cloudflare/src/alerts.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const SELLER = "104536500", SITE = "https://painel.example.test", PASSWORD = "senha-de-teste", BUYER = "cliente@example.com", ORDER = "2000020511572218";
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const JWK = JSON.stringify(await crypto.subtle.exportKey("jwk", keys.privateKey));

async function scenario(t, { product = "POSPDV", quantity = 1 } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) db.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.prepare(sql).get(...args) || null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } })
  });
  const central = [], chat = [], mail = [];
  const state = { central: () => [201, { status: "released", licenseId: "license-abcdef12", delivery: { status: "sent" } }], resend: () => [200, { delivery: { status: "sent" } }], obra: () => [503, {}], order: "paid" };
  const env = {
    DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ADMIN_SESSION_SECRET: "segredo-de-sessao", ADMIN_PASSWORD: PASSWORD,
    LICENSE_AGENT_SIGNING_JWK: JWK, ML_AUTOMATION_MODE: "production", ALERT_EMAIL_TO: "dono@example.com", EMAIL: { send: async (message) => mail.push(message) },
    OBRA_LICENSE_CENTER_WRITE_SECRET: "x", OBRA_LICENSING: { fetch: async () => { const [status, body] = state.obra(); return Response.json(body, { status }); } }
  };
  await saveToken(env, { user_id: SELLER, access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  db.prepare("INSERT INTO item_message_rules (seller_id,item_id,item_title,message,product_link,enabled,license_product,license_period,created_at,updated_at) VALUES (?,'MLB1','PDV','Informe o e-mail','',1,?,'lifetime',0,0)").run(SELLER, product);
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const { pathname } = new URL(url);
    if (pathname === "/v1/agent/releases") { central.push(JSON.parse(options.body)); const [status, body] = await state.central(); return Response.json(body, { status }); }
    if (pathname === "/v1/agent/licenses/resend") { central.push(JSON.parse(options.body)); const [status, body] = state.resend(); return Response.json(body, { status }); }
    if (pathname.startsWith("/orders/")) return Response.json({ id: Number(ORDER), status: state.order, seller: { id: Number(SELLER) }, buyer: { id: 9, nickname: "ANA" }, payments: [{ status: state.order === "paid" ? "approved" : "refunded" }], order_items: [{ item: { id: "MLB1" }, quantity }] });
    if (options.method === "POST") { chat.push(JSON.parse(options.body).text); return Response.json({ id: "m", status: "available" }, { status: 201 }); }
    throw new Error(`chamada inesperada: ${url}`);
  };
  t.after(() => { globalThis.fetch = original; });
  const jar = {};
  const call = async (path, data, { cookies = jar, origin = SITE, ip = "1.1.1.1", site = SITE } = {}) => {
    const response = await worker.fetch(new Request(site + path, { method: data === undefined ? "GET" : "POST", headers: { origin, "cf-connecting-ip": ip, cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; "), "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) }), env, {});
    const set = response.headers.get("set-cookie");
    if (set && response.ok) { const [pair] = set.split(";"); const i = pair.indexOf("="); cookies[pair.slice(0, i)] = pair.slice(i + 1); }
    return { status: response.status, body: await response.json().catch(() => ({})), set };
  };
  const login = () => call("/api/auth?op=login", { password: PASSWORD });
  const confirm = () => call("/api/auth?op=confirm", { password: PASSWORD });
  const release = (extra = {}) => call("/api/order-license", { action: "release", order_id: ORDER, email: BUYER, notify: true, ...extra });
  const request = () => db.prepare("SELECT * FROM license_requests").get();
  const waiting = (fields = {}) => { const row = { state: "AWAITING_EMAIL", reason: null, ...fields }; db.prepare("INSERT INTO license_requests (order_id,seller_id,conversation_id,item_id,product,period,state,reason,next_check_at,created_at,updated_at) VALUES (?,?,?,'MLB1',?,'lifetime',?,?,0,?,?)").run(ORDER, SELLER, ORDER, product, row.state, row.reason, Date.now(), Date.now()); };
  return { env, db, state, central, chat, mail, jar, call, login, confirm, release, request, waiting };
}

test("liberar exige sessão e confirmação recente, presa à sessão que confirmou", async (t) => {
  const s = await scenario(t);
  assert.equal((await s.release()).status, 401);
  await s.login();
  const blocked = await s.release();
  assert.equal(blocked.status, 428);
  assert.equal(blocked.body.confirm, true);
  assert.equal(s.central.length, 0);
  assert.equal((await s.call("/api/auth?op=confirm", { password: "errada" })).status, 403);
  assert.match((await s.confirm()).set, /artisys_step=.*HttpOnly; Secure; SameSite=Strict; Max-Age=300/);
  const other = { artisys_step: s.jar.artisys_step };
  await s.call("/api/auth?op=login", { password: PASSWORD }, { cookies: other });
  assert.equal((await s.call("/api/order-license", { action: "release", order_id: ORDER, email: BUYER }, { cookies: other })).status, 428);
  assert.equal((await s.release()).status, 200);
});

test("libera com o produto do anúncio, avisa no chat e encerra a pendência", async (t) => {
  const s = await scenario(t);
  await upsertAlert(s.env, { id: "post-sale:1", entityRef: { kind: "order", id: ORDER }, title: "Falhou", severity: "critical", reason: "X" });
  s.db.prepare("INSERT INTO automation_runs VALUES ('k',?,?,'AFTER_SALE','v2','FAILED','X',NULL,1,1)").run(SELLER, ORDER);
  await s.login(); await s.confirm();
  assert.equal((await s.call(`/api/order-license?order_id=${ORDER}`)).body.can_release, true);
  const result = await s.release({ email: "Cliente@Example.com", product: "OBRA", period: "1m" });
  assert.match(result.body.message, /comprador avisado/);
  assert.deepEqual(s.central, [{ orderRef: `ml-${ORDER}`, product: "POSPDV", email: BUYER, lifetime: true }]);
  assert.equal(s.request().state, "DONE");
  assert.equal(s.chat.length, 1);
  assert.equal(s.db.prepare("SELECT status FROM alerts").get().status, "dismissed");
  assert.equal(s.db.prepare("SELECT reason FROM automation_runs").get().reason, "RELEASED_BY_OWNER");
  assert.ok(!JSON.stringify(s.db.prepare("SELECT * FROM audit_events").all()).includes(BUYER));
  assert.equal((await s.release()).status, 409, "não libera duas vezes");
  assert.equal(s.central.length, 1);
  assert.equal((await s.call(`/api/order-license?order_id=${ORDER}`)).body.license_id, "license-abcdef12");
});

test("dono e agente ao mesmo tempo liberam uma vez só", async (t) => {
  const s = await scenario(t);
  s.waiting(); await s.login(); await s.confirm();
  const row = s.request();
  let open; const gate = new Promise((resolve) => { open = resolve; });
  s.state.central = async () => { await gate; return [201, { status: "released", licenseId: "license-abcdef12", delivery: { status: "sent" } }]; };
  const mine = s.release({ notify: false });
  while (!s.central.length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await s.release()).status, 409);
  assert.equal(s.request().state, "RELEASING");
  open();
  assert.equal((await mine).status, 200);
  assert.equal(s.central.length, 1);
  assert.equal(s.chat.length, 0, "sem aviso quando o dono desmarca");
  assert.equal(row.state, "AWAITING_EMAIL");
});

test("falha devolve o pedido ao estado anterior e não cria pendência nova", async (t) => {
  const s = await scenario(t);
  await s.login(); await s.confirm();
  s.state.central = () => [409, { error: "active_license_exists" }];
  assert.match((await s.release()).body.error, /já tem uma licença ativa/);
  assert.equal(s.request(), undefined);
  s.waiting();
  s.state.central = () => [503, {}];
  assert.equal((await s.release()).status, 409);
  assert.equal(s.request().state, "AWAITING_EMAIL");
  assert.equal(s.request().email, null);
  assert.equal(s.mail.length, 0);
});

test("e-mail duvidoso, pedido cancelado e compra múltipla não liberam", async (t) => {
  const s = await scenario(t);
  await s.login(); await s.confirm();
  for (const email of ["a@gmial.com", "a@b.com c@d.com", "meu e-mail é a@b.com", "", "sem-arroba"]) assert.equal((await s.release({ email })).status, 422, email);
  s.state.order = "cancelled";
  assert.equal((await s.release()).status, 409);
  const many = await scenario(t, { quantity: 2 });
  await many.login(); await many.confirm();
  assert.match((await many.release()).body.error, /mais de uma licença/);
  assert.equal(s.central.length + many.central.length, 0);
});

test("Obra sem confirmação trava novas tentativas", async (t) => {
  const s = await scenario(t, { product: "OBRA" });
  await s.login(); await s.confirm();
  assert.equal((await s.release()).status, 409);
  assert.equal(s.request().reason, "OBRA_NOT_CONFIRMED");
  s.state.obra = () => [201, { license: { id: "o1" }, delivery: { status: "sent" } }];
  assert.match((await s.release()).body.error, /Confira no painel do Obra/);
});

test("reenvio só manda o identificador e traduz o motivo da recusa", async (t) => {
  const s = await scenario(t);
  await s.login();
  const resend = (license_id = "license-abcdef12") => s.call("/api/order-license", { action: "resend", license_id, email: "outro@example.com" });
  assert.equal((await resend()).status, 428);
  await s.confirm();
  assert.equal((await resend()).status, 200);
  assert.deepEqual(s.central, [{ action: "licenses.resend", licenseId: "license-abcdef12" }]);
  s.state.resend = () => [429, { error: "resend_too_soon" }];
  assert.match((await resend()).body.error, /Espere um minuto/);
  assert.equal((await resend("x' OR 1")).status, 400);
});

test("senha tem limite de tentativas, e falta da tabela não tranca o dono", async (t) => {
  const s = await scenario(t);
  for (let i = 0; i < 10; i += 1) assert.equal((await s.call("/api/auth?op=login", { password: "x" })).status, 403);
  assert.equal((await s.login()).status, 429);
  assert.equal((await s.call("/api/auth?op=login", { password: PASSWORD }, { ip: "2.2.2.2" })).status, 200);
  s.db.exec("DROP TABLE admin_attempts");
  assert.equal((await s.login()).status, 200);
});

// Autenticador de mentira, só para o teste: monta as mesmas respostas que o iPhone devolve.
const head = (kind, length) => length < 24 ? Buffer.from([kind | length]) : length < 256 ? Buffer.from([kind | 24, length]) : Buffer.from([kind | 25, length >> 8, length & 255]);
function cbor(value) {
  if (Number.isInteger(value)) return value >= 0 ? head(0, value) : head(32, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(64, value.length), value]);
  if (typeof value === "string") return Buffer.concat([head(96, value.length), Buffer.from(value)]);
  return Buffer.concat([head(160, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

test("Face ID cadastra, entra, confirma e deixa de valer ao remover ou trocar a senha", async (t) => {
  const s = await scenario(t);
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" }), rawId = randomBytes(32), id = rawId.toString("base64url");
  const rp = createHash("sha256").update(new URL(SITE).hostname).digest();
  const client = (type, challenge, origin = SITE) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const credential = (response) => ({ id, rawId: id, type: "public-key", clientExtensionResults: {}, response });
  let handle;
  const assertion = async (action, { flags = 5, origin = SITE } = {}) => {
    const offer = (await s.call(`/api/passkeys/${action}-options`, {})).body;
    const data = client("webauthn.get", offer.options.challenge, origin), auth = Buffer.concat([rp, Buffer.from([flags, 0, 0, 0, 0])]);
    return { id: offer.id, response: credential({ userHandle: handle, clientDataJSON: data.toString("base64url"), authenticatorData: auth.toString("base64url"), signature: sign("sha256", Buffer.concat([auth, createHash("sha256").update(data).digest()]), privateKey).toString("base64url") }) };
  };

  assert.equal((await s.call("/api/passkeys/register-options", { password: PASSWORD })).status, 401);
  await s.login();
  assert.equal((await s.call("/api/passkeys/register-options", { password: "errada" })).status, 403);
  assert.equal((await s.call("/api/passkeys/login-options", {}, { origin: "https://falso.example" })).status, 403);
  const offer = (await s.call("/api/passkeys/register-options", { password: PASSWORD })).body;
  handle = offer.options.user.id;
  const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
  const auth = Buffer.concat([rp, Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, 32]), rawId, cose]);
  const enroll = { id: offer.id, label: "iPhone", response: credential({ clientDataJSON: client("webauthn.create", offer.options.challenge).toString("base64url"), attestationObject: cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", auth]])).toString("base64url") }) };
  assert.equal((await s.call("/api/passkeys/register", enroll)).status, 201);
  assert.equal((await s.call("/api/passkeys/register", enroll)).status, 400, "desafio é de uso único");

  s.db.exec("DELETE FROM admin_attempts");
  assert.equal((await s.call("/api/passkeys/confirm", await assertion("confirm", { flags: 1 }))).status, 403, "sem verificar o rosto não vale");
  assert.equal((await s.call("/api/passkeys/confirm", await assertion("confirm", { origin: "https://falso.example" }))).status, 403);
  assert.equal((await s.call("/api/passkeys/login", await assertion("confirm"))).status, 400, "desafio de confirmação não serve para entrar");
  assert.equal((await s.release()).status, 428);
  assert.equal((await s.call("/api/passkeys/confirm", await assertion("confirm"))).status, 200);
  assert.equal((await s.call("/api/passkeys/list")).body.confirmed, true);
  assert.equal((await s.release()).status, 200);

  s.db.exec("DELETE FROM admin_attempts");
  const fresh = {};
  assert.equal((await s.call("/api/passkeys/login", await assertion("login"), { cookies: fresh })).status, 200);
  assert.equal((await s.call("/api/auth?op=status", undefined, { cookies: fresh })).body.authenticated, true);
  s.env.ADMIN_PASSWORD = "senha-nova";
  assert.equal((await s.call("/api/passkeys/login", await assertion("login"), { cookies: {} })).status, 403);
  s.env.ADMIN_PASSWORD = PASSWORD;
  s.db.exec("DELETE FROM admin_attempts");
  assert.equal((await s.call("/api/passkeys/remove", { id, password: PASSWORD })).status, 200);
  assert.equal((await s.call("/api/passkeys/login", await assertion("login"), { cookies: {} })).status, 403);
});

test("pedido liberado pelo dono e interrompido no meio é concluído pelo agente sem duplicar", async (t) => {
  const s = await scenario(t);
  s.waiting({ state: "RELEASING" });
  s.db.prepare("UPDATE license_requests SET email=?, updated_at=?").run(BUYER, Date.now() - 6 * 60_000);
  await processLicenseRequest(s.env, s.request()).catch(() => {});
  assert.equal(s.central.length, 1);
  assert.equal(s.central[0].orderRef, `ml-${ORDER}`);
});
