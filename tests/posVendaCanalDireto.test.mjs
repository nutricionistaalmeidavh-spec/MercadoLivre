import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { drainQueue, processOrderEvent } from "../cloudflare/src/automation.mjs";
import { toMessagingText } from "../cloudflare/src/mercadolivre.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const SELLER = "104536500";
const EXCEPTED = { cause: "blocked_by_excepted_case", error: "bad_request", message: "This pack belongs to an excepted case, it is requested to use the messaging resource.", status_code: 400 };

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
  return { raw: db, prepare: (sql) => statement(sql), batch: (list) => Promise.all(list.map((item) => item.run())) };
}

/** Mercado Livre simulado: nenhuma chamada sai da máquina. */
async function scenario(t, { message = "Obrigado pela compra! Informe seu e-mail por aqui.", rule = true, guide = [400, EXCEPTED], caps = [400, EXCEPTED], conversation = [200, { conversation_status: { status: "active" }, messages: [] }], post = [201, { id: "msg-1", status: "available" }] } = {}) {
  const DB = database();
  const env = { DB, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ML_AUTOMATION_MODE: "production", ML_JOB_MAX_ATTEMPTS: "3" };
  await saveToken(env, { user_id: SELLER, access_token: "token-de-teste", refresh_token: "r", expires_at: Date.now() + 3600000 });
  if (rule) DB.raw.prepare("INSERT INTO item_message_rules (seller_id,item_id,item_title,message,product_link,enabled,created_at,updated_at) VALUES (?,?,?,?,?,1,0,0)").run(SELLER, "MLB1", "PDV", message, "https://drive.google.com/drive/folders/abc");
  const sent = [], original = globalThis.fetch;
  const answers = { guide, caps, conversation, post };
  globalThis.fetch = async (url, options = {}) => {
    const { pathname, searchParams } = new URL(url);
    let answer;
    if (pathname.startsWith("/orders/")) answer = [200, { id: 555, pack_id: null, status: "paid", seller: { id: Number(SELLER) }, buyer: { id: 9, nickname: "CLIENTE" }, payments: [{ status: "approved" }], order_items: [{ item: { id: "MLB1" } }] }];
    else if (options.method === "POST") { sent.push({ pathname, tag: searchParams.get("tag"), body: JSON.parse(options.body) }); answer = typeof answers.post === "function" ? answers.post(sent.at(-1).body) : answers.post; }
    else if (pathname.endsWith("/caps_available")) answer = answers.caps;
    else if (pathname.includes("/action_guide/")) answer = answers.guide;
    else { assert.equal(searchParams.get("mark_as_read"), "false"); answer = answers.conversation; }
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  };
  t.after(() => { globalThis.fetch = original; });
  return {
    env, sent, answers,
    run: () => processOrderEvent(env, { user_id: SELLER, resource: "/orders/555" }),
    state: () => DB.raw.prepare("SELECT state, reason FROM automation_runs").get(),
    alerts: () => DB.raw.prepare("SELECT reason FROM alerts").all().map((row) => row.reason),
    enqueue: () => DB.raw.prepare("INSERT INTO webhook_events (event_key,topic,resource,user_id,payload,status,attempts,available_at,created_at,updated_at) VALUES ('e','orders_v2','/orders/555',?,?,'PENDING',0,0,0,0)").run(SELLER, JSON.stringify({ user_id: SELLER, resource: "/orders/555" })),
    release: () => DB.raw.prepare("UPDATE webhook_events SET available_at=0").run()
  };
}

test("venda digital sai pelo canal comum, para o agente do Mercado Livre", async (t) => {
  const s = await scenario(t);
  assert.equal((await s.run()).sent, true);
  assert.deepEqual(s.sent, [{ pathname: `/messages/packs/555/sellers/${SELLER}`, tag: "post_sale", body: { from: { user_id: SELLER }, to: { user_id: "3037675074" }, text: "Obrigado pela compra! Informe seu e-mail por aqui." } }]);
  assert.equal(s.state().state, "SENT");
});

test("venda com Mercado Envios 2 continua no action guide", async (t) => {
  const s = await scenario(t, { guide: [200, { options: [{ option_id: "OTHER", char_limit: 350 }] }], caps: [200, [{ option_id: "OTHER", cap_available: 1 }]] });
  await s.run();
  assert.equal(s.sent[0].pathname, "/messages/action_guide/packs/555/option");
  assert.equal(s.sent[0].body.option_id, "OTHER");
});

test("não escreve por cima de quem já respondeu o comprador", async (t) => {
  const s = await scenario(t, { conversation: [200, { conversation_status: { status: "active" }, messages: [{ from: { user_id: Number(SELLER) }, text: "Oi" }] }] });
  assert.equal((await s.run()).reason, "SELLER_ALREADY_WROTE");
  assert.equal(s.sent.length, 0);
});

test("responde quando só o comprador escreveu", async (t) => {
  const s = await scenario(t, { guide: [403, { cause: "blocked_by_conversation_use_message_api" }], conversation: [200, { conversation_status: { status: "active" }, messages: [{ from: { user_id: 3037675074 }, text: "Oi" }] }] });
  assert.equal((await s.run()).sent, true);
});

test("avisos repetidos e simultâneos mandam uma única mensagem", async (t) => {
  const s = await scenario(t);
  await Promise.all([s.run(), s.run(), s.run()]);
  await s.run();
  assert.equal(s.sent.length, 1);
  assert.equal(s.state().state, "SENT");
});

test("conversa bloqueada ou erro sem explicação não envia e vira alerta com o motivo", async (t) => {
  const blocked = await scenario(t, { conversation: [200, { conversation_status: { status: "blocked", substatus: "blocked_by_mediation" }, messages: [] }] });
  assert.equal((await blocked.run()).reason, "CONVERSATION_BLOCKED");
  assert.equal(blocked.sent.length, 0);
  assert.deepEqual(blocked.alerts(), ["CONVERSATION_BLOCKED"]);
  const forbidden = await scenario(t, { guide: [403, { error: "forbidden" }] });
  assert.equal((await forbidden.run()).reason, "ACTION_GUIDE_UNAVAILABLE");
  assert.equal(forbidden.sent.length, 0);
});

test("anúncio sem mensagem cadastrada passa a gerar alerta", async (t) => {
  const s = await scenario(t, { rule: false });
  assert.equal((await s.run()).reason, "NO_ENABLED_MESSAGE_RULE:MLB1");
  assert.deepEqual(s.alerts(), ["NO_ENABLED_MESSAGE_RULE"]);
});

test("instabilidade tenta de novo e envia; se não voltar, avisa", async (t) => {
  const s = await scenario(t, { guide: [503, {}] });
  s.enqueue();
  assert.equal((await drainQueue(s.env))[0].retry, true);
  s.answers.guide = [400, EXCEPTED]; s.answers.post = [500, {}]; s.release();
  assert.equal((await drainQueue(s.env))[0].retry, true);
  assert.equal(s.state().state, "FAILED");
  s.answers.post = [201, { id: "m", status: "available" }]; s.release();
  assert.equal((await drainQueue(s.env))[0].result.sent, true);

  const dead = await scenario(t, { guide: [503, {}] });
  dead.enqueue();
  for (let i = 0; i < 3; i += 1) { await drainQueue(dead.env); dead.release(); }
  assert.ok(dead.alerts().includes("POST_SALE_GAVE_UP"));
  assert.equal(dead.sent.length, 0);
});

test("texto vai sem emoji nem aspas tipográficas, que a mensageria não aceita", () => {
  assert.equal(toMessagingText("Olá! 😊 Obrigado! ❤️\n\n📥: https://x.com/a\n“link“ — ok…"), "Olá! Obrigado!\n\nhttps://x.com/a\n\"link\" - ok...");
});

test("envio que o action guide não reconhece (venda de 28/12/2026) sai pelo canal comum", async (t) => {
  const s = await scenario(t, { guide: [403, { error: "shipment is not valid.", cause: ["shipment_invalid_to_action_guide"] }] });
  assert.equal((await s.run()).sent, true);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].pathname, `/messages/packs/555/sellers/${SELLER}`);
});

const agentRefused = (body) => body.to.user_id === "3037675074"
  ? [400, { status_code: 400, code: "bad_request", message: `to_user_id 3037675074 does not belong to pack /packs/555/sellers/${SELLER}`, stacktrace: null }]
  : [201, { id: "msg-2", status: "available" }];

test("conversa sem o agente do Mercado Livre (vendas de 29 e 30/12/2026) vai direto para o comprador", async (t) => {
  const s = await scenario(t, { post: agentRefused });
  await Promise.all([s.run(), s.run()]);
  await s.run();
  assert.deepEqual(s.sent.map(({ body }) => body.to.user_id), ["3037675074", "9"]);
  assert.equal(s.sent[1].body.text, s.sent[0].body.text);
  assert.equal(s.state().state, "SENT");
  assert.deepEqual(s.alerts(), []);
});

test("outra recusa não reenvia para o comprador", async (t) => {
  const s = await scenario(t, { post: [400, { status_code: 400, message: "The message content is too long" }] });
  await assert.rejects(s.run());
  assert.equal(s.sent.length, 1);
  assert.equal(s.state().state, "FAILED");
});
