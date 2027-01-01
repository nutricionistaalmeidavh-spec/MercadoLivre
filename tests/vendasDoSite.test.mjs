import test from "node:test";
import assert from "node:assert/strict";
import worker, { vendasSite } from "../cloudflare/src/general-panel-index.mjs";

const ORDER = "0eb763e1-3671-4386-bc74-081160317d65", EMAIL = "cliente@example.com";
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = JSON.stringify(await crypto.subtle.exportKey("jwk", keys.privateKey));

function scenario(t, central = [201, { status: "released", licenseId: "l1", delivery: { status: "sent" } }]) {
  const sent = [], obra = [], mail = [], original = globalThis.fetch, quiet = console.error;
  globalThis.fetch = async (_url, options) => { sent.push(JSON.parse(options.body)); return Response.json(central[1], { status: central[0] }); };
  console.error = () => {};
  t.after(() => { globalThis.fetch = original; console.error = quiet; });
  const env = {
    LICENSE_AGENT_SIGNING_JWK: jwk, OBRA_LICENSE_CENTER_WRITE_SECRET: "segredo", ALERT_EMAIL_TO: "dono@example.com",
    EMAIL: { send: async (message) => { mail.push(message); } },
    OBRA_LICENSING: { fetch: async (request) => { obra.push(await request.json()); return Response.json({ license: { id: "o1" }, delivery: { status: "sent" } }, { status: 201 }); } }
  };
  const call = async (path, body) => { const response = await vendasSite.fetch(new Request(`https://interno${path}`, { method: "POST", body: JSON.stringify(body) }), env); return { status: response.status, body: await response.json() }; };
  return { env, call, sent, obra, mail };
}

test("PDV vendido no site sai sem vencimento e com o número do pedido", async (t) => {
  const s = scenario(t), result = await s.call("/licenses", { orderId: ORDER, product: "PDV", email: EMAIL });
  assert.deepEqual(result.body, { released: true, retry: false, reason: null });
  assert.deepEqual(s.sent[0], { orderRef: `web-${ORDER}`, product: "PDV", email: EMAIL, lifetime: true });
});

test("Obra na Mão vendida no site sai com 1 ano e identificada como venda do site", async (t) => {
  const s = scenario(t), result = await s.call("/licenses", { orderId: ORDER, product: "OBRA", email: EMAIL, name: "Ana" });
  assert.equal(result.body.released, true);
  assert.equal(s.obra[0].name, "Ana (Site 0eb763e1)");
  assert.equal(s.obra[0].lifetime, undefined);
  assert.deepEqual(s.obra[0].channels, ["desktop"]);
  const days = (Date.parse(s.obra[0].expiresAt) - Date.now()) / 86400000;
  assert.ok(days > 363 && days < 367, String(days));
});

test("quem chama não escolhe período nem sistema fora da lista", async (t) => {
  const s = scenario(t);
  await s.call("/licenses", { orderId: ORDER, product: "OBRA", email: EMAIL, period: "lifetime", source: "ml" });
  assert.ok(s.obra[0].expiresAt);
  for (const bad of [{ product: "OFICINA" }, { product: "constructor" }, { orderId: "123" }, { email: "x" }]) assert.equal((await s.call("/licenses", { orderId: ORDER, product: "PDV", email: EMAIL, ...bad })).status, 422);
  assert.equal(s.sent.length, 0);
});

test("licença já ativa pede atenção; Central fora do ar pede nova tentativa", async (t) => {
  assert.deepEqual((await scenario(t, [409, { error: "active_license_exists" }]).call("/licenses", { orderId: ORDER, product: "PDV", email: EMAIL })).body, { released: false, retry: false, reason: "LICENSE_ALREADY_ACTIVE" });
  assert.equal((await scenario(t, [503, {}]).call("/licenses", { orderId: ORDER, product: "PDV", email: EMAIL })).body.retry, true);
});

test("aviso vai só para o dono, e a porta não existe na rota pública", async (t) => {
  const s = scenario(t);
  assert.equal((await s.call("/notices", { subject: "Venda\r\nBcc: x@example.com", text: "ok", to: "outro@example.com" })).status, 200);
  assert.equal(s.mail[0].to, "dono@example.com");
  assert.equal(s.mail[0].subject, "Venda Bcc: x@example.com");
  const response = await worker.fetch(new Request("https://publico.example/licenses", { method: "POST", body: JSON.stringify({ orderId: ORDER, product: "PDV", email: EMAIL }) }), s.env, { waitUntil() {} });
  assert.notEqual((await response.clone().json().catch(() => ({}))).released, true);
  assert.equal(s.sent.length, 0);
});
