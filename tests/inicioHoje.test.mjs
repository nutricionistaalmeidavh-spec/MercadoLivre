import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getToday, handleTodayApi } from "../cloudflare/src/today.mjs";
import { upsertAlert } from "../cloudflare/src/alerts.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";
import { listCentralLicenses } from "../cloudflare/src/license-authorities.mjs";
import panel from "../cloudflare/src/general-panel-index.mjs";

const SELLER = "104536500";
const NOW = Date.parse("2026-12-31T10:00:00-03:00");

async function scenario(t, { ml = [] } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) db.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.prepare(sql).get(...args) || null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } })
  });
  const env = { DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };
  await saveToken(env, { user_id: SELLER, access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  const original = globalThis.fetch;
  globalThis.fetch = async () => ml ? Response.json({ results: ml }) : new Response("{}", { status: 503 });
  t.after(() => { globalThis.fetch = original; });
  const alert = async (order, { id = "post-sale", severity = "critical", daysAgo = 0 } = {}) => {
    await upsertAlert(env, { id: `${id}:${order}:X`, entityRef: { kind: "order", id: order }, title: "Pós-venda não foi enviado", severity, reason: "X" });
    db.prepare("UPDATE alerts SET updated_at=? WHERE entity_id=?").run(NOW - daysAgo * 864e5, order);
  };
  const run = (order, state, reason) => db.prepare("INSERT INTO automation_runs VALUES (?,?,?,'AFTER_SALE','v2',?,?,NULL,1,1)").run(order, SELLER, order, state, reason);
  const license = (order, state) => db.prepare("INSERT INTO license_requests (order_id,seller_id,conversation_id,item_id,product,period,state,next_check_at,created_at,updated_at) VALUES (?,?,?,'MLB1','POSPDV','lifetime',?,0,?,?)").run(order, SELLER, order, state, NOW, NOW);
  return { env, db, alert, run, license };
}

test("vendas do dia seguem o horário de Brasília e só contam pagas", async (t) => {
  const order = (id, date_created, status = "paid") => ({ id, status, date_created, total_amount: 39.9, buyer: { nickname: `C${id}` } });
  const s = await scenario(t, { ml: [order(3, "2026-12-31T02:30:00.000Z"), order(2, "2026-12-31T03:30:00.000Z"), order(1, "2026-12-31T09:00:00.000-03:00", "cancelled")] });
  s.license("2", "AWAITING_EMAIL");
  const today = await getToday(s.env, SELLER, { now: NOW });
  assert.deepEqual(today.sales, { count: 1, amount: 39.9, more: false });
  assert.deepEqual(today.waiting.map((item) => [item.buyer, item.product]), [["C2", "POSPDV ArtiSys"]]);
});

test("só fica em 'Para resolver' o que ainda não se resolveu", async (t) => {
  const s = await scenario(t, { ml: null });
  await s.alert("100000"); s.run("100000", "FAILED", "MESSAGE_SEND_FAILED"); s.license("100000", "DONE");
  await s.alert("100001"); s.run("100001", "SKIPPED", "SELLER_ALREADY_WROTE");
  await s.alert("100002"); s.run("100002", "SENT", "MESSAGE_SENT");
  await s.alert("100003", { daysAgo: 8 }); s.run("100003", "FAILED", "X");
  await s.alert("100004", { severity: "info" }); s.run("100004", "FAILED", "X");
  await s.alert("100005"); s.run("100005", "FAILED", "X");
  await s.alert("100006", { id: "license", daysAgo: 8 }); s.run("100006", "SENT", "X"); s.license("100006", "NEEDS_ATTENTION");
  const today = await getToday(s.env, SELLER, { now: NOW });
  assert.equal(today.sales, null, "Mercado Livre fora do ar não derruba o resumo");
  assert.deepEqual(today.attention.map((item) => item.order_id), ["100005", "100006"]);

  const resolve = (body) => handleTodayApi(s.env, new Request("https://x/api/today", { method: "POST", body: JSON.stringify(body) }), SELLER);
  assert.equal((await resolve({ action: "resolve", order_id: "1 OR 1=1" })).status, 400);
  assert.equal((await resolve({ action: "resolve", order_id: "100005" })).resolved, 1);
  assert.deepEqual((await getToday(s.env, SELLER, { now: NOW })).attention.map((item) => item.order_id), ["100006"]);
});

test("lista da Central vai assinada, e falha vira mensagem clara", async (t) => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const env = { LICENSE_AGENT_SIGNING_JWK: JSON.stringify(await crypto.subtle.exportKey("jwk", keys.privateKey)) };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://pdv-artisys.sistema-artisys.workers.dev/v1/agent/licenses");
    assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, Buffer.from(options.headers["x-artisys-signature"], "base64url"), new TextEncoder().encode(`${options.headers["x-artisys-timestamp"]}.${options.body}`)));
    assert.deepEqual(JSON.parse(options.body), { action: "licenses.list", q: "ana", product: "", status: "all", limit: 30, offset: 0 });
    return Response.json({ total: 0, licenses: [] });
  };
  assert.deepEqual(await listCentralLicenses(env, { q: "ana", action: "outra" }), { total: 0, licenses: [] });
  globalThis.fetch = async () => new Response("não é json", { status: 404 });
  assert.equal((await listCentralLicenses(env)).status, 502);
  assert.equal((await listCentralLicenses({})).status, 503);
});

test("Início e licenças exigem login", async () => {
  for (const [path, method] of [["/api/today", "GET"], ["/api/today", "POST"], ["/api/license-center/desktop", "POST"]]) {
    const response = await panel.fetch(new Request(`https://x${path}`, { method, body: method === "POST" ? "{}" : undefined }), {}, {});
    assert.equal(response.status, 401, `${method} ${path}`);
  }
});
