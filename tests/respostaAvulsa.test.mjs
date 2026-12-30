import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runBuyerReplies } from "../cloudflare/src/buyer-replies.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const SELLER = "104536500", AGENT = "3037675074";
const NOT_IN_PACK = [400, { code: "bad_request", message: `to_user_id ${AGENT} does not belong to pack /packs/555/sellers/${SELLER}` }];

async function scenario(t, { text = "Olá! A versão nova já saiu.", post = [201, { id: "m1", status: "available" }], conversation = [200, { conversation_status: { status: "active" }, messages: [{ from: { user_id: Number(SELLER) }, text: "Oi" }] }], seller = Number(SELLER), order = 200, mode = "production", requestedAt = Date.now() } = {}) {
  const raw = new DatabaseSync(":memory:"), sent = [];
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) raw.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({ bind: (...v) => statement(sql, v), first: async () => raw.prepare(sql).get(...args) || null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: raw.prepare(sql).run(...args).changes } }) });
  const env = { DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ML_AUTOMATION_MODE: mode };
  await saveToken(env, { user_id: SELLER, access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  raw.prepare("INSERT INTO buyer_replies (id,seller_id,order_id,text,requested_by,requested_at,updated_at) VALUES ('r1',?,'555',?,'dono',?,?)").run(SELLER, text, requestedAt, requestedAt);
  const answers = { post, order };
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options = {}) => {
    const { pathname } = new URL(url);
    let answer = conversation;
    if (pathname.startsWith("/orders/")) answer = [answers.order, { id: 555, pack_id: null, status: "paid", seller: { id: seller }, buyer: { id: 9 }, payments: [{ status: "approved" }], order_items: [{ item: { id: "MLB1" } }] }];
    else if (options.method === "POST") {
      const body = JSON.parse(options.body); sent.push(body);
      answer = typeof answers.post === "function" ? answers.post(body) : answers.post;
      if (answer === "queda") throw new TypeError("network");
    }
    return Response.json(answer[1], { status: answer[0] });
  };
  return { env, sent, raw, answers, run: () => runBuyerReplies(env), row: () => raw.prepare("SELECT * FROM buyer_replies").get(), audits: () => raw.prepare("SELECT action FROM audit_events").all().map((r) => r.action) };
}

test("resposta avulsa sai uma única vez, mesmo com execuções ao mesmo tempo", async (t) => {
  const s = await scenario(t);
  await Promise.all([s.run(), s.run()]); await s.run();
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].text, "Olá! A versão nova já saiu.");
  assert.deepEqual([s.row().state, s.row().result], ["SENT", "m1"]); assert.deepEqual(s.audits(), ["buyer.reply_sent"]);
});
test("resposta avulsa vai direto ao comprador quando a venda não passa pelo agente do Mercado Livre", async (t) => {
  const s = await scenario(t, { post: (body) => body.to.user_id === AGENT ? NOT_IN_PACK : [201, { id: "m2", status: "available" }] });
  await s.run();
  assert.deepEqual(s.sent.map((m) => m.to.user_id), [AGENT, "9"]); assert.equal(s.row().state, "SENT");
});
test("resposta avulsa não sai em pedido de outro vendedor, conversa bloqueada, texto longo, pedido velho ou modo de teste", async (t) => {
  for (const [options, result] of [
    [{ seller: 1 }, "LOOKUP_ERROR"],
    [{ conversation: [200, { conversation_status: { status: "blocked" }, messages: [] }] }, "CONVERSATION_BLOCKED"],
    [{ text: "a".repeat(351) }, "MESSAGE_TOO_LONG"],
    [{ requestedAt: Date.now() - 25 * 3600000 }, "EXPIRED"]
  ]) {
    const s = await scenario(t, options); await s.run();
    assert.equal(s.sent.length, 0); assert.deepEqual([s.row().state, s.row().result], ["FAILED", result]);
  }
  const dry = await scenario(t, { mode: "dry-run" }); await dry.run();
  assert.equal(dry.sent.length, 0); assert.equal(dry.row().state, "PENDING");
});
test("resposta avulsa com envio duvidoso não se repete; falha antes do envio tenta de novo", async (t) => {
  for (const post of ["queda", [502, {}]]) {
    const s = await scenario(t, { post }); await s.run(); await s.run();
    assert.equal(s.sent.length, 1); assert.equal(s.row().state, "ATTENTION");
  }
  const moderated = await scenario(t, { post: [201, { status: "moderated" }] }); await moderated.run(); await moderated.run();
  assert.equal(moderated.sent.length, 1); assert.equal(moderated.row().state, "FAILED");
  const later = await scenario(t, { order: 503 }); await later.run();
  assert.equal(later.row().state, "PENDING"); assert.equal(later.sent.length, 0);
  later.answers.order = 200; await later.run(); assert.equal(later.row().state, "SENT");
});
test("resposta avulsa interrompida no meio para em atenção", async (t) => {
  const s = await scenario(t);
  s.raw.prepare("UPDATE buyer_replies SET state='SENDING', updated_at=0").run(); await s.run();
  assert.equal(s.sent.length, 0); assert.deepEqual([s.row().state, s.row().result], ["ATTENTION", "INTERRUPTED"]);
});
