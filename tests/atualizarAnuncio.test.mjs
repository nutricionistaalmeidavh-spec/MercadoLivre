import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runListingUpdates } from "../cloudflare/src/listing-updates.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const product = JSON.parse(fs.readFileSync("catalog-novos.json", "utf8")).find((entry) => entry.sku === "NUTRIWAY-001");
async function scenario(t, item) {
  const raw = new DatabaseSync(":memory:"), calls = [], state = { description: "antiga", ...item };
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) raw.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({ bind: (...v) => statement(sql, v), first: async () => raw.prepare(sql).get(...args) || null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: raw.prepare(sql).run(...args).changes } }) });
  const env = { DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ASSETS: { fetch: async (request) => { const file = `.${new URL(request.url).pathname}`; return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response("", { status: 404 }); } } };
  await saveToken(env, { user_id: "1", access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  raw.prepare("INSERT INTO listing_updates (seller_id,item_id,sku,requested_by,requested_at) VALUES ('1','MLB9','NUTRIWAY-001','victor',1)").run();
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (input, options = {}) => {
    const path = new URL(input).pathname, method = options.method || "GET", body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    calls.push({ path, method, body });
    if (path === "/pictures/items/upload") return Response.json({ id: `P${calls.length}` });
    if (path.endsWith("/description")) { if (method === "PUT") { if (state.fail) return Response.json({}, { status: state.fail }); state.description = body.plain_text; } return Response.json({ plain_text: state.description }); }
    if (method === "PUT") Object.assign(state, body);
    return Response.json({ id: "MLB9", seller_id: state.seller || 1, status: state.status, pictures: state.pictures || [] });
  };
  return { env, calls, state, row: () => raw.prepare("SELECT * FROM listing_updates").get() };
}
test("troca só fotos e descrição e confere o resultado", async (t) => {
  const s = await scenario(t, { status: "active" }); await runListingUpdates(s.env); await runListingUpdates(s.env);
  assert.match(s.row().result, /^UPDATED pictures=8/); assert.equal(s.state.description, product.description);
  assert.deepEqual(s.calls.filter((c) => c.method === "PUT").map((c) => Object.keys(c.body)), [["pictures"], ["plain_text"]]);
});
test("não mexe em anúncio de outro vendedor nem em anúncio cancelado", async (t) => {
  for (const item of [{ status: "active", seller: 2 }, { status: "under_review" }]) {
    const s = await scenario(t, item); await runListingUpdates(s.env);
    assert.equal(s.calls.some((c) => c.method !== "GET"), false); assert.ok(s.row().finished_at);
  }
});
test("falha passageira repete sem enviar as fotos de novo", async (t) => {
  const s = await scenario(t, { status: "active", fail: 503 }); await runListingUpdates(s.env); assert.equal(s.row().finished_at, null);
  s.state.fail = 0; await runListingUpdates(s.env); assert.match(s.row().result, /^UPDATED/);
  assert.equal(s.calls.filter((c) => c.path === "/pictures/items/upload").length, 8);
});
