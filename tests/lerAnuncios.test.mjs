import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runListingReviews } from "../cloudflare/src/listing-reviews.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

test("leitura guarda anúncios, infrações e moderação usando só GET", async (t) => {
  const raw = new DatabaseSync(":memory:"), methods = new Set();
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) raw.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({ bind: (...v) => statement(sql, v), first: async () => raw.prepare(sql).get(...args) || null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: raw.prepare(sql).run(...args).changes } }) });
  const env = { DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };
  await saveToken(env, { user_id: "1", access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  raw.prepare("INSERT INTO listing_reviews (seller_id,requested_at) VALUES ('1',5)").run();
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input); methods.add(options.method || "GET");
    if (url.pathname === "/users/1/items/search") return Response.json(url.searchParams.get("status") === "active" ? { results: ["MLB1"], paging: { total: 1 } } : url.searchParams.get("status") === "under_review" ? { results: ["MLB2", "MLB3"], paging: { total: 2 } } : { results: [], paging: { total: 0 } });
    if (url.pathname === "/items/bulk") return Response.json([{ body: { id: "MLB1", seller_id: 1, title: "A", status: "active" } }, { body: { id: "MLB2", seller_id: 1, title: "B", status: "under_review", sub_status: ["forbidden"] } }, { body: { id: "MLB3", seller_id: 9, title: "C" } }]);
    if (url.pathname === "/moderations/infractions/1") return Response.json({ infractions: [{ related_item_id: "MLB2", reason: "motivo" }] });
    if (url.pathname.endsWith("/description")) return Response.json({ plain_text: "texto" });
    return Response.json({ name: "X" });
  };
  for (let i = 0; i < 4; i++) await runListingReviews(env);
  const review = raw.prepare("SELECT * FROM listing_reviews").get(), items = raw.prepare("SELECT * FROM listing_review_items ORDER BY item_id").all();
  assert.equal(review.result, "DONE"); assert.match(review.infractions, /motivo/);
  assert.deepEqual(items.map((i) => [i.item_id, i.sub_status, i.description, i.detailed]), [["MLB1", "[]", "texto", 1], ["MLB2", '["forbidden"]', "texto", 1]]);
  assert.deepEqual([...methods], ["GET"]);
});
