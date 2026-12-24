import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runListingCommands } from "../cloudflare/src/listing-commands.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const SELLER = "104536500";
async function scenario(t, item) {
  const raw = new DatabaseSync(":memory:"), calls = [];
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) raw.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({ bind: (...v) => statement(sql, v), first: async () => raw.prepare(sql).get(...args) || null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: raw.prepare(sql).run(...args).changes } }) });
  const env = { DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };
  await saveToken(env, { user_id: SELLER, access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  raw.prepare("INSERT INTO listing_status VALUES (?,?,?,?,1,0)").run(SELLER, "MLB1", "Sistema", 79.9);
  raw.prepare("INSERT INTO listing_commands (seller_id,item_id,command,requested_by,requested_at) VALUES (?,?,'pause','admin',1)").run(SELLER, "MLB1");
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ path: new URL(url).pathname, method: options.method || "GET", body: options.body });
    if (options.method === "PUT") { if (item.fail) return Response.json({ message: "x" }, { status: item.fail }); item.status = JSON.parse(options.body).status; }
    return Response.json({ id: "MLB1", seller_id: item.seller || Number(SELLER), status: item.status });
  };
  return { env, calls, item, row: () => raw.prepare("SELECT * FROM listing_commands").get(), listing: () => raw.prepare("SELECT active FROM listing_status").get().active, audits: () => raw.prepare("SELECT action FROM audit_events").all().map((r) => r.action) };
}

test("pausa uma vez só, atualiza a situação e registra na auditoria", async (t) => {
  const s = await scenario(t, { status: "active" });
  await runListingCommands(s.env); await runListingCommands(s.env);
  assert.equal(s.row().result, "PAUSED"); assert.ok(s.row().finished_at); assert.equal(s.listing(), 0);
  assert.deepEqual(s.calls.filter((c) => c.method === "PUT"), [{ path: "/items/MLB1", method: "PUT", body: '{"status":"paused"}' }]);
  assert.deepEqual(s.audits(), ["listing.paused"]);
});
test("não mexe em anúncio de outro vendedor nem em anúncio encerrado", async (t) => {
  for (const item of [{ status: "active", seller: 999 }, { status: "closed" }]) {
    const s = await scenario(t, item);
    await runListingCommands(s.env);
    assert.equal(s.calls.some((c) => c.method === "PUT"), false); assert.ok(s.row().finished_at); assert.equal(s.listing(), 1);
  }
});
test("falha passageira tenta de novo; recusa do Mercado Livre encerra com o motivo", async (t) => {
  const s = await scenario(t, { status: "active", fail: 503 });
  await runListingCommands(s.env); assert.equal(s.row().finished_at, null);
  s.item.fail = 0; await runListingCommands(s.env); assert.equal(s.row().result, "PAUSED");
  const refused = await scenario(t, { status: "active", fail: 403 });
  await runListingCommands(refused.env); assert.match(refused.row().result, /^UPDATE_403/); assert.ok(refused.row().finished_at); assert.equal(refused.listing(), 1);
});
