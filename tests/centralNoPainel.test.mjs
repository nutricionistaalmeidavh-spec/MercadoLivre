import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import panel from "../cloudflare/src/general-panel-index.mjs";

const PASSWORD = "senha-de-teste", ID = "license-abcdef12";
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const JWK = JSON.stringify(await crypto.subtle.exportKey("jwk", keys.privateKey));

async function scenario(t, { confirmed = true } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) db.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({ bind: (...values) => statement(sql, values), first: async () => db.prepare(sql).get(...args) || null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }) });
  const env = { DB: { prepare: (sql) => statement(sql) }, ADMIN_SESSION_SECRET: "segredo", ADMIN_PASSWORD: PASSWORD, LICENSE_AGENT_SIGNING_JWK: JWK };
  const sent = [], state = { answer: () => Response.json({ licenseId: ID, code: "123456", codeExpiresAt: "2027-01-02T00:00:00.000Z", delivery: { status: "sent" } }, { status: 201 }) };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://pdv-artisys.sistema-artisys.workers.dev/v1/agent/licenses/manage");
    assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, Buffer.from(options.headers["x-artisys-signature"], "base64url"), new TextEncoder().encode(`${options.headers["x-artisys-timestamp"]}.${options.body}`)));
    sent.push(JSON.parse(options.body));
    return state.answer();
  };
  t.after(() => { globalThis.fetch = original; });
  const jar = {};
  const post = async (path, body) => {
    const response = await panel.fetch(new Request(`https://painel.test${path}`, { method: "POST", headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ") }, body: JSON.stringify(body) }), env, {});
    const set = response.headers.get("set-cookie");
    if (set) { const [pair] = set.split(";"); jar[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1); }
    return { status: response.status, body: await response.json() };
  };
  const manage = (body) => post("/api/license-center/desktop/manage", body);
  const denied = await manage({ action: "issue" });
  await post("/api/auth?op=login", { password: PASSWORD });
  if (confirmed) await post("/api/auth?op=confirm", { password: PASSWORD });
  return { db, sent, state, manage, denied };
}

test("administrar licença exige login e confirmação recente", async (t) => {
  const s = await scenario(t, { confirmed: false });
  assert.equal(s.denied.status, 401);
  assert.equal((await s.manage({ action: "status", license_id: ID, status: "CANCELLED" })).status, 428);
  assert.equal(s.sent.length, 0);
});

test("libera só com sistema, e-mail e validade escolhidos", async (t) => {
  const s = await scenario(t);
  const issue = (extra) => s.manage({ action: "issue", product: "PDV", email: "Ana@Example.com", period: "lifetime", ...extra });
  for (const wrong of [{ product: "" }, { email: "ana@gmial.com" }, { email: "a@b.com e c@d.com" }, { period: "" }, { period: "toString" }, { period: "date" }, { period: "date", expires_on: "31/12/2027" }]) assert.equal((await issue(wrong)).status, 422, JSON.stringify(wrong));
  assert.equal(s.sent.length, 0, "validade vazia não vira vitalícia");
  const done = await issue();
  assert.deepEqual(done.body, { ok: true, license_id: ID, code: "123456", code_expires_at: "2027-01-02T00:00:00.000Z", emailed: true });
  await issue({ product: "WPPPROSPECTOR", period: "date", expires_on: "2099-01-31", max_devices: 5 });
  assert.deepEqual(s.sent, [{ action: "licenses.issue", product: "PDV", email: "ana@example.com", lifetime: true }, { action: "licenses.issue", product: "WPPPROSPECTOR", email: "ana@example.com", expiresOn: "2099-01-31", maxDevices: 5 }]);
  const audit = JSON.stringify(s.db.prepare("SELECT * FROM audit_events").all());
  assert.ok(!audit.includes("ana@example.com") && !audit.includes("123456"), "código e e-mail inteiro não ficam no histórico");
});

test("ações vão com o identificador certo e recusam o resto", async (t) => {
  const s = await scenario(t);
  s.state.answer = () => Response.json({ updated: true });
  await s.manage({ action: "status", license_id: ID, status: "SUSPENDED" });
  await s.manage({ action: "limit", license_id: ID, max_devices: 2 });
  await s.manage({ action: "computer", license_id: ID, computer_id: "pc-1" });
  assert.deepEqual(s.sent.map((item) => item.action), ["licenses.status", "licenses.limit", "licenses.device"]);
  for (const wrong of [null, {}, { action: "status", license_id: "../x", status: "ACTIVE" }, { action: "status", license_id: ID, status: "DELETE" }, { action: "limit", license_id: ID, max_devices: 99 }]) assert.equal((await s.manage(wrong)).status, 400);
  assert.equal(s.sent.length, 3);
});

test("recusa e demora da Central viram orientação, sem texto interno", async (t) => {
  const s = await scenario(t);
  const issue = () => s.manage({ action: "issue", product: "PDV", email: "ana@example.com", period: "12m" });
  s.state.answer = () => Response.json({ error: "Este e-mail ja possui" }, { status: 409 });
  assert.match((await issue()).body.error, /já tem licença ativa/);
  s.state.answer = () => Response.json({ error: "ACTIVATION_PEPPER ausente." }, { status: 503 });
  assert.ok(!(await issue()).body.error.includes("PEPPER"));
  s.state.answer = () => { throw new Error("timeout"); };
  const late = await issue();
  assert.equal(late.status, 504);
  assert.match(late.body.error, /Confira na lista/);
});
