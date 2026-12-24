import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runListingClips } from "../cloudflare/src/listing-clips.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const HOUR = 3600000;
async function scenario(t, { state = "SEND", upload = 200, status = "active", clips = [] } = {}) {
  const raw = new DatabaseSync(":memory:"), sent = [], ml = { clips };
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) raw.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({ bind: (...v) => statement(sql, v), first: async () => raw.prepare(sql).get(...args) || null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: raw.prepare(sql).run(...args).changes } }) });
  const env = { DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ASSETS: { fetch: async (request) => new Response(fs.readFileSync(`.${new URL(request.url).pathname}`)) } };
  await saveToken(env, { user_id: "1", access_token: "t", refresh_token: "r", expires_at: Date.now() + 100 * HOUR });
  raw.prepare("INSERT INTO listing_clips VALUES ('1','MLB9','/images/NUTRIWAY-001/atendimento.mp4','{\"site_id\":\"MLB\"}',?,'victor',1,1,NULL)").run(state);
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (input, options = {}) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/clips/upload")) { sent.push(options.body); if (upload === "network") throw new Error("socket"); return Response.json({ clip_uuid: "c1" }, { status: upload }); }
    if (path.endsWith("/clips")) return Response.json({ clips: ml.clips });
    return Response.json({ id: "MLB9", seller_id: 1, status });
  };
  return { env, sent, ml, row: () => raw.prepare("SELECT * FROM listing_clips").get() };
}
test("consulta não envia nada", async (t) => {
  const s = await scenario(t, { state: "CHECK" }); await runListingClips(s.env); await runListingClips(s.env);
  assert.equal(s.row().state, "CHECKED"); assert.equal(s.sent.length, 0);
});
test("envia o vídeo uma vez e acompanha a análise", async (t) => {
  const s = await scenario(t), now = Date.now(); await runListingClips(s.env, { now }); await runListingClips(s.env, { now });
  assert.equal(s.sent.length, 1); assert.equal(s.row().state, "REVIEW"); assert.equal(s.sent[0].get("site_id"), "MLB"); assert.ok(s.sent[0].get("file").size > 1e6);
  s.ml.clips = [{ status: "UNDER_REVIEW" }]; await runListingClips(s.env, { now: now + HOUR }); assert.equal(s.row().state, "REVIEW");
  s.ml.clips = [{ status: "PUBLISHED" }]; await runListingClips(s.env, { now: now + 2 * HOUR }); assert.equal(s.row().state, "PUBLISHED"); assert.equal(s.sent.length, 1);
});
test("resposta incerta não reenvia; recusa guarda o motivo", async (t) => {
  for (const [upload, state] of [["network", "ATTENTION"], [502, "ATTENTION"], [400, "FAILED"], [403, "FAILED"]]) {
    const s = await scenario(t, { upload }); await runListingClips(s.env); await runListingClips(s.env);
    assert.equal(s.row().state, state); assert.equal(s.sent.length, 1);
  }
});
test("não envia para anúncio inativo nem para quem já tem vídeo", async (t) => {
  for (const [options, state] of [[{ status: "paused" }, "FAILED"], [{ clips: [{ status: "PUBLISHED" }] }, "ATTENTION"]]) {
    const s = await scenario(t, options); await runListingClips(s.env); assert.equal(s.row().state, state); assert.equal(s.sent.length, 0);
  }
});
