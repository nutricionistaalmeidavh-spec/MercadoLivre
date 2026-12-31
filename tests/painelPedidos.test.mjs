import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleOrdersApi } from "../cloudflare/src/orders.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const SELLER = "104536500";

function database() {
  const db = new DatabaseSync(":memory:");
  const dir = "cloudflare/migrations/";
  for (const file of fs.readdirSync(dir).sort()) db.exec(fs.readFileSync(dir + file, "utf8"));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.prepare(sql).get(...args) || null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } })
  });
  return { raw: db, prepare: (sql) => statement(sql) };
}

test("pedido entregue pelo agente traz a licença, mesmo com a primeira mensagem recusada", async (t) => {
  const DB = database();
  const env = { DB, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };
  await saveToken(env, { user_id: SELLER, access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  DB.raw.prepare("INSERT INTO automation_runs VALUES ('k',?,'1','AFTER_SALE','v2','FAILED','MESSAGE_SEND_FAILED',NULL,1,1)").run(SELLER);
  DB.raw.prepare("INSERT INTO license_requests (order_id,seller_id,conversation_id,item_id,product,period,state,email,next_check_at,created_at,updated_at) VALUES ('1',?,'1','MLB1','POSPDV','lifetime','DONE','cliente@example.com',0,1,2)").run(SELLER);
  const original = globalThis.fetch, urls = [];
  globalThis.fetch = async (url) => {
    urls.push(new URL(url));
    return url.includes("/orders/search") ? Response.json({ results: [{ id: 1 }, { id: 2 }], paging: { total: 90 } }) : Response.json({ id: 1 });
  };
  t.after(() => { globalThis.fetch = original; });

  const list = await handleOrdersApi(env, new Request("https://x/api/orders?limit=40&offset=40"), SELLER);
  assert.equal(urls[0].searchParams.get("offset"), "40");
  assert.deepEqual(list.orders.map((order) => order.license?.state || null), ["DONE", null]);
  assert.equal(list.orders[0].automation.state, "FAILED");
  const detail = await handleOrdersApi(env, new Request("https://x/api/orders?order_id=1"), SELLER);
  assert.equal(detail.license.state, "DONE");
  assert.ok(!JSON.stringify([list, detail]).includes("cliente@example.com"), "o e-mail do comprador não vai para o painel");
});
