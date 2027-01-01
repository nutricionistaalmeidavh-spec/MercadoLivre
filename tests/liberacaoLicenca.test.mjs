import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { drainQueue, processOrderEvent } from "../cloudflare/src/automation.mjs";
import { processDueLicenseRequests } from "../cloudflare/src/license-release.mjs";
import { expiryDate } from "../cloudflare/src/license-authorities.mjs";
import { readBuyerEmail } from "../cloudflare/src/buyer-email.mjs";
import { syncListings } from "../cloudflare/src/message-rules.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const SELLER = "104536500", AGENT = 3037675074, BUYER = "cliente@example.com";
const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", keys.privateKey));

function database() {
  const db = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) db.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.prepare(sql).get(...args) || null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } })
  });
  return { raw: db, prepare: (sql) => statement(sql), batch: (list) => Promise.all(list.map((item) => item.run())) };
}

/** Compra já feita e mensagem do anúncio enviada; Mercado Livre, Central e Obra são simulados. */
async function sale(t, { product = "PDV", period = "lifetime", quantity = 1 } = {}) {
  const DB = database(), messages = [], central = [], obra = [], ownerMail = [];
  const state = { order: "paid", central: () => [201, { status: "released", licenseId: "license-1", delivery: { status: "sent" } }], obra: () => [201, { license: { id: "obra-1" }, delivery: { status: "sent" } }], chat: 201 };
  const env = {
    DB, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ML_AUTOMATION_MODE: "production", ML_JOB_MAX_ATTEMPTS: "3",
    LICENSE_AGENT_SIGNING_JWK: privateJwk, OBRA_LICENSE_CENTER_WRITE_SECRET: "segredo-de-teste", ALERT_EMAIL_TO: "dono@example.com",
    EMAIL: { send: async (mail) => { ownerMail.push(mail); } },
    OBRA_LICENSING: { fetch: async (request) => { obra.push({ url: request.url, secret: request.headers.get("x-artisys-license-center-write-secret"), body: await request.json() }); const [status, body] = state.obra(); return Response.json(body, { status }); } }
  };
  await saveToken(env, { user_id: SELLER, access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  DB.raw.prepare("INSERT INTO item_message_rules (seller_id,item_id,item_title,message,product_link,enabled,license_product,license_period,created_at,updated_at) VALUES (?,?,?,?,'',1,?,?,0,0)").run(SELLER, "MLB1", "Sistema", "Informe seu e-mail por aqui.", product, period);
  let clock = Date.now();
  const add = (from, text) => messages.push({ id: `m${messages.length + 1}`, from: { user_id: from }, text, message_date: { created: new Date(clock += 1000).toISOString() } });
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.pathname === "/v1/agent/releases") {
      const signature = Buffer.from(options.headers["x-artisys-signature"], "base64url");
      const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, signature, new TextEncoder().encode(`${options.headers["x-artisys-timestamp"]}.${options.body}`));
      assert.ok(valid, "pedido à Central vai assinado");
      central.push(JSON.parse(options.body));
      const [status, body] = state.central();
      return Response.json(body, { status });
    }
    if (target.pathname.startsWith("/orders/")) return Response.json({ id: 555666, status: state.order, seller: { id: Number(SELLER) }, buyer: { first_name: "Ana" }, payments: [{ status: state.order === "paid" ? "approved" : "refunded" }], order_items: [{ item: { id: "MLB1" }, quantity }] });
    if (target.pathname.includes("/action_guide/")) return Response.json({ cause: "blocked_by_excepted_case" }, { status: 400 });
    if (options.method === "POST") {
      if (state.chat !== 201) return Response.json({}, { status: state.chat });
      add(Number(SELLER), JSON.parse(options.body).text);
      return Response.json({ id: "x", status: "available" }, { status: 201 });
    }
    return Response.json({ conversation_status: { status: "active" }, messages: [...messages].reverse() });
  };
  t.after(() => { globalThis.fetch = original; });
  await processOrderEvent(env, { user_id: SELLER, resource: "/orders/555666" });
  let event = 0;
  return {
    env, state, messages, central, obra, ownerMail, add,
    buyer: async (text) => {
      add(AGENT, text);
      event += 1;
      DB.raw.prepare("INSERT INTO webhook_events (event_key,topic,resource,user_id,payload,status,attempts,available_at,created_at,updated_at) VALUES (?,'messages','abc',?,?,'PENDING',0,0,0,0)").run(`e${event}`, SELLER, JSON.stringify({ user_id: Number(SELLER), actions: ["created"] }));
      await drainQueue(env);
    },
    later: async (ms = 0) => { DB.raw.prepare("UPDATE license_requests SET next_check_at=0, created_at=created_at-?, updated_at=updated_at-?").run(ms, ms); return processDueLicenseRequests(env); },
    request: () => DB.raw.prepare("SELECT * FROM license_requests").get(),
    fromAgent: () => messages.filter((message) => message.from.user_id === Number(SELLER)).map((message) => message.text),
    dump: () => JSON.stringify([DB.raw.prepare("SELECT metadata FROM audit_events").all(), DB.raw.prepare("SELECT metadata FROM alerts").all()])
  };
}

test("lê o e-mail da resposta, libera com a validade do anúncio e só então avisa", async (t) => {
  const s = await sale(t, { period: "12m" });
  assert.equal(s.request().state, "AWAITING_EMAIL");
  await s.buyer("Bom dia! É Cliente@Example.com, obrigada");
  assert.deepEqual(s.central, [{ orderRef: "ml-555666", product: "PDV", email: BUYER, expiresOn: expiryDate("12m") }]);
  assert.equal(s.request().state, "DONE");
  assert.match(s.fromAgent()[1], /^Pronto! Enviamos o acesso do PDV ArtiSys para o e-mail que você informou/);
  assert.ok(s.fromAgent().every((text) => !text.includes("@")), "mensagem com endereço pode ser barrada pelo Mercado Livre");
  await s.buyer("Recebi, obrigada!"); await s.later();
  assert.equal(s.central.length, 1); assert.equal(s.fromAgent().length, 2);
  assert.ok(!s.dump().includes(BUYER), "auditoria e alertas não guardam o e-mail aberto");
});

test("os dois anúncios da Obra liberam prazos diferentes", async (t) => {
  const fourYears = await sale(t, { product: "OBRA", period: "48m" });
  await fourYears.buyer(BUYER);
  assert.equal(fourYears.obra[0].body.expiresAt, expiryDate("48m")); assert.equal(fourYears.obra[0].body.lifetime, undefined);
  assert.deepEqual(fourYears.obra[0].body.channels, ["desktop"]); assert.equal(fourYears.obra[0].body.webAccess, undefined);
  assert.equal(fourYears.obra[0].secret, "segredo-de-teste");
  assert.equal(fourYears.central.length, 0);
  const yearly = await sale(t, { product: "OBRA", period: "12m" });
  await yearly.buyer(BUYER);
  assert.equal(yearly.obra[0].body.expiresAt, expiryDate("12m")); assert.equal(yearly.obra[0].body.lifetime, undefined);
  assert.equal(yearly.request().state, "DONE");
});

test("e-mail duvidoso é perguntado de novo uma vez; depois vira aviso para o dono", async (t) => {
  const s = await sale(t);
  await s.buyer("fulano@gmial.com");
  assert.match(s.fromAgent()[1], /Não consegui confirmar/); assert.equal(s.central.length, 0);
  await s.later(); assert.equal(s.fromAgent().length, 2, "não repete a pergunta para a mesma mensagem");
  await s.buyer("fulano@gmail.com");
  assert.equal(s.central[0].email, "fulano@gmail.com");
  const bad = await sale(t);
  await bad.buyer("a@@x"); await bad.buyer("um@example.com ou dois@example.com");
  assert.equal(bad.request().reason, "EMAIL_UNCLEAR");
  assert.equal(bad.central.length, 0); assert.equal(bad.ownerMail.length, 1);
});

test("mensagem sem e-mail não dispara nada e quem o dono atendeu fica com ele", async (t) => {
  const s = await sale(t);
  await s.buyer("Boa tarde, funciona no Windows 7?");
  assert.equal(s.request().state, "AWAITING_EMAIL"); assert.equal(s.fromAgent().length, 1);
  s.add(Number(SELLER), "Funciona sim, já te libero");
  await s.buyer(BUYER);
  assert.equal(s.request().state, "MANUAL"); assert.equal(s.central.length, 0); assert.equal(s.fromAgent().length, 2);
});

test("pedido cancelado, licença já ativa ou mais de uma unidade: não promete nada ao comprador", async (t) => {
  const cancelled = await sale(t); cancelled.state.order = "cancelled"; await cancelled.buyer(BUYER);
  assert.equal(cancelled.request().reason, "ORDER_NOT_ELIGIBLE"); assert.equal(cancelled.central.length, 0);
  const active = await sale(t); active.state.central = () => [409, { error: "active_license_exists" }]; await active.buyer(BUYER);
  assert.equal(active.request().reason, "LICENSE_ALREADY_ACTIVE");
  const two = await sale(t, { quantity: 2 });
  assert.equal(two.request().reason, "MULTIPLE_LICENSES");
  for (const s of [cancelled, active, two]) { assert.equal(s.fromAgent().length, 1); assert.equal(s.ownerMail.length, 1); }
});

test("Central fora do ar ou e-mail que não saiu: tenta de novo antes de avisar o comprador", async (t) => {
  const s = await sale(t);
  s.state.central = () => [503, { error: "x" }]; await s.buyer(BUYER);
  assert.equal(s.request().state, "AWAITING_EMAIL");
  s.state.central = () => [201, { status: "released", licenseId: "license-1", delivery: { status: "failed" } }]; await s.later();
  assert.equal(s.fromAgent().length, 1);
  s.state.central = () => [200, { status: "released", licenseId: "license-1", delivery: { status: "sent" } }]; await s.later();
  assert.equal(s.request().state, "DONE"); assert.equal(s.fromAgent().length, 2);
  const dead = await sale(t); dead.state.central = () => [503, {}]; await dead.buyer(BUYER);
  for (let i = 0; i < 6; i += 1) await dead.later();
  assert.equal(dead.request().state, "NEEDS_ATTENTION"); assert.equal(dead.central.length, 5);
});

test("chat indisponível não libera de novo; só repete o aviso", async (t) => {
  const s = await sale(t); s.state.chat = 503; await s.buyer(BUYER);
  assert.equal(s.request().state, "RELEASED");
  s.state.chat = 201; await s.later();
  assert.equal(s.request().state, "DONE"); assert.equal(s.central.length, 1); assert.equal(s.fromAgent().length, 2);
});

test("comprador que some por 7 dias gera aviso; em dry-run nada roda", async (t) => {
  const s = await sale(t);
  s.env.ML_AUTOMATION_MODE = "dry-run"; assert.deepEqual(await s.later(), []);
  s.env.ML_AUTOMATION_MODE = "production"; await s.later(8 * 864e5);
  assert.equal(s.request().reason, "NO_EMAIL_RECEIVED");
});

test("anúncio com link direto continua sem pedir e-mail", async (t) => {
  const s = await sale(t, { product: "", period: "" });
  assert.equal(s.request(), undefined); assert.equal(s.fromAgent().length, 1);
});

test("leitura do e-mail", () => {
  for (const [text, email] of [["joao.silva@gmail.com", "joao.silva@gmail.com"], ["Meu email: JOAO@Empresa.com.br.", "joao@empresa.com.br"], ["maria @ hotmail.com", "maria@hotmail.com"], ["ana@x.com ana@x.com", "ana@x.com"], ["(loja_1+nf@sub.loja.com)", "loja_1+nf@sub.loja.com"]]) assert.deepEqual(readBuyerEmail(text), { email }, text);
  for (const text of ["a@gmail.con", "a@hotmal.com", "a@gmail.com.br", "a@gmail", "me segue @loja", "a@b.com, c@d.com"]) assert.ok(readBuyerEmail(text).problem, text);
  assert.equal(readBuyerEmail("pode mandar por aqui"), null);
});

test("vencimento respeita o calendário de Brasília e o fim do mês", () => {
  assert.equal(expiryDate("lifetime"), null);
  assert.equal(expiryDate("1m", new Date("2027-01-31T15:00:00Z")), "2027-02-28");
  assert.equal(expiryDate("48m", new Date("2028-02-29T15:00:00Z")), "2032-02-29");
  assert.equal(expiryDate("48m", new Date("2026-12-24T15:00:00Z")), "2030-12-24");
  assert.equal(expiryDate("12m", new Date("2026-12-25T01:00:00Z")), "2027-12-24");
  assert.throws(() => expiryDate("2 anos"));
});

test("guarda só os anúncios ativos, atualiza títulos e não mexe nas regras", async (t) => {
  const s = await sale(t);
  let listed = ["MLB1", "MLB2"];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url) => url.includes("/items/search")
    ? (assert.match(url, /status=active/), Response.json({ results: listed }))
    : Response.json(["MLB1", "MLB2"].filter((id) => listed.includes(id)).map((id) => ({ status_code: 200, body: { id, title: `Título ${id}`, status: "active", seller_id: Number(SELLER), price: 10 } })));
  const rows = () => s.env.DB.raw.prepare("SELECT item_id, active FROM listing_status ORDER BY item_id").all().map((row) => `${row.item_id}:${row.active}`);
  assert.equal((await syncListings(s.env)).active, 2);
  assert.equal((await syncListings(s.env)).skipped, true);
  listed = ["MLB2"]; await syncListings(s.env, { now: Date.now() + 7 * 3600_000 });
  assert.deepEqual(rows(), ["MLB1:0", "MLB2:1"]);
  listed = []; await syncListings(s.env, { now: Date.now() + 14 * 3600_000 });
  assert.deepEqual(rows(), ["MLB1:0", "MLB2:1"], "consulta vazia não desativa nada");
  globalThis.fetch = previous;
  assert.deepEqual({ ...s.env.DB.raw.prepare("SELECT item_title, enabled, message, license_product FROM item_message_rules").get() }, { item_title: "Título MLB1", enabled: 1, message: "Informe seu e-mail por aqui.", license_product: "PDV" });
});
