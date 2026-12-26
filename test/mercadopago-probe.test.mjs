import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { runMercadoPagoProbe } from "../cloudflare/src/mercadopago-probe.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

async function setup(t, answer) {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("cloudflare/migrations").sort()) db.exec(readFileSync(`cloudflare/migrations/${f}`, "utf8"));
  const env = { TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), DB: { prepare: (sql) => { const s = db.prepare(sql); let a = []; const api = { bind: (...v) => { a = v; return api; }, run: async () => ({ meta: { changes: Number(s.run(...a).changes) } }), first: async () => s.get(...a) ?? null, all: async () => ({ results: s.all(...a) }) }; return api; } } };
  await saveToken(env, { user_id: 123, access_token: "TOKEN-SECRETO", refresh_token: "r", expires_at: Date.now() + 3_600_000 });
  const calls = [], original = globalThis.fetch;
  globalThis.fetch = async (url, o = {}) => { calls.push([o.method || "GET", new URL(url).pathname]); assert.equal(new URL(url).hostname, "api.mercadopago.com"); return answer(new URL(url).pathname); };
  t.after(() => { globalThis.fetch = original; });
  return { env, calls, audit: () => db.prepare("SELECT metadata FROM audit_events WHERE action='mercadopago.probe'").all() };
}

test("testa uma única vez e não guarda token nem link", async (t) => {
  const { env, calls, audit } = await setup(t, (p) => Response.json(p === "/users/me" ? { id: 123, email: "dono@e.com" } : p === "/checkout/preferences" ? { init_point: "https://mpago/link-secreto" } : { results: [] }));
  const [first] = await Promise.all([runMercadoPagoProbe(env), runMercadoPagoProbe(env)]);
  await runMercadoPagoProbe(env);
  assert.equal(first.payment_link.created, true); assert.equal(first.account.same_seller, true);
  assert.equal(calls.length, 4); assert.equal(audit().length, 1);
  assert.ok(!/TOKEN-SECRETO|link-secreto|dono@/.test(audit()[0].metadata));
});
test("guarda o motivo quando a autorização não vale para o Mercado Pago", async (t) => {
  const { env, audit } = await setup(t, () => Response.json({ message: "invalid scopes" }, { status: 403 }));
  const r = await runMercadoPagoProbe(env);
  assert.equal(r.payment_link.created, false); assert.equal(r.payment_link.reason, "invalid scopes");
  assert.equal(JSON.parse(audit()[0].metadata).state, "finished");
});
