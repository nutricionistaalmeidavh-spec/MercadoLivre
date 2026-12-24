import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runListingPublications } from "../cloudflare/src/listing-publications.mjs";
import { runListingCommands } from "../cloudflare/src/listing-commands.mjs";
import { saveToken } from "../cloudflare/src/repository.mjs";

const SELLER = "104536500", SOURCE = "MLB5240301163", NEW = "MLB900";
const product = JSON.parse(fs.readFileSync("catalog-novos.json", "utf8")).find((entry) => entry.sku === "NUTRIWAY-001");

async function scenario(t, { state = "PUBLISH", tags = ["user_product_seller"], create = 201, validate = 204, status = "active", seller = Number(SELLER), sourceAttributes } = {}) {
  const raw = new DatabaseSync(":memory:"), calls = [], ml = { create, validate, description: "", items: {
    [SOURCE]: { id: SOURCE, seller_id: seller, title: "Antigo", status: "active", category_id: "MLB1", listing_type_id: "gold_pro", available_quantity: 50, price: 180.5, condition: "new", buying_mode: "buy_it_now", currency_id: "BRL",
      shipping: { mode: "not_specified", free_shipping: false }, sale_terms: [{ id: "WARRANTY_TYPE", value_id: "1", value_name: "Garantia do vendedor", name: "x" }, { id: "ALL_METHODS_REBATE_PRICE", value_name: "150 BRL" }],
      attributes: sourceAttributes || [{ id: "BRAND", value_name: "ArtiSys" }, { id: "MODEL", value_name: "NutriDesk" }, { id: "SELLER_SKU", value_name: "OLD" }, { id: "WITH_UNLIMITED_LICENSE", value_id: "242085", value_name: "Sim" }, { id: "VERSION", value_name: "5.0.0" }, { id: "FORMAT", value_id: "9", value_name: "Digital" }] } } };
  for (const file of fs.readdirSync("cloudflare/migrations").sort()) raw.exec(fs.readFileSync(`cloudflare/migrations/${file}`, "utf8"));
  const statement = (sql, args = []) => ({ bind: (...v) => statement(sql, v), first: async () => raw.prepare(sql).get(...args) || null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => ({ meta: { changes: raw.prepare(sql).run(...args).changes } }) });
  const env = { DB: { prepare: (sql) => statement(sql) }, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    ASSETS: { fetch: async (request) => { const file = `.${new URL(request.url).pathname}`; return fs.existsSync(file) ? new Response(fs.readFileSync(file), { headers: { "content-type": "image/jpeg" } }) : new Response("", { status: 404 }); } } };
  await saveToken(env, { user_id: SELLER, access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600000 });
  raw.prepare("INSERT INTO item_message_rules (seller_id,item_id,item_title,message,enabled,created_at,updated_at,license_product,license_period) VALUES (?,?,'Antigo','Informe seu e-mail',1,1,1,'NUTRIWAY','lifetime')").run(SELLER, SOURCE);
  raw.prepare("INSERT INTO listing_publications (seller_id,sku,source_item_id,state,requested_by,requested_at,updated_at) VALUES (?,'NUTRIWAY-001',?,?,'victor',?,1)").run(SELLER, SOURCE, state, Date.now());
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname, method = options.method || "GET", body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    calls.push({ path, method, body });
    if (path === "/users/me") return Response.json({ tags });
    if (path === "/pictures/items/upload") return Response.json({ id: `PIC${calls.filter((c) => c.path === path).length}` });
    if (path === "/items/validate") return ml.validate === 204 ? new Response(null, { status: 204 }) : ml.validate === "warning" ? Response.json({ cause: [{ type: "warning", code: "shipping.digital" }] }, { status: 400 }) : ml.validate === "mixed" ? Response.json({ cause: [{ type: "warning" }, { type: "error" }] }, { status: 400 }) : Response.json({ cause: [{ message: "falta atributo" }] }, { status: ml.validate });
    if (path === "/items" && method === "POST") {
      if (ml.create === "network") throw new Error("socket");
      if (ml.create !== 201) return Response.json({ message: "x" }, { status: ml.create });
      ml.items[NEW] = { id: NEW, seller_id: Number(SELLER), title: product.title, status, price: body.price, permalink: "https://ml/novo" };
      return Response.json(ml.items[NEW], { status: 201 });
    }
    if (path.endsWith("/description")) {
      if (method === "GET") return ml.description ? Response.json({ plain_text: ml.description }) : Response.json({}, { status: 404 });
      ml.description = body.plain_text; return Response.json({});
    }
    const item = ml.items[path.split("/")[2]];
    if (method === "PUT") Object.assign(item, body);
    return Response.json(item);
  };
  const run = async (times = 1) => { for (let i = 0; i < times; i++) { await runListingPublications(env); await runListingCommands(env); } };
  return { env, raw, calls, ml, run, row: () => raw.prepare("SELECT * FROM listing_publications").get(), rule: () => raw.prepare("SELECT * FROM item_message_rules WHERE item_id=?").get(NEW), created: () => calls.filter((c) => c.path === "/items" && c.method === "POST") };
}

test("conferência valida no Mercado Livre e não cria nem pausa nada", async (t) => {
  const s = await scenario(t, { state: "CHECK" });
  await s.run(3);
  assert.equal(s.row().state, "CHECKED"); assert.equal(s.created().length, 0); assert.equal(s.ml.items[SOURCE].status, "active"); assert.equal(s.rule(), undefined);
});
test("cria uma vez, copia a ficha sem o nome antigo, configura a licença e só então pausa o antigo", async (t) => {
  const s = await scenario(t);
  await s.run(4);
  assert.equal(s.created().length, 1);
  const body = s.created()[0].body;
  assert.equal(body.family_name, product.title); assert.equal(body.title, undefined); assert.equal(body.listing_type_id, "gold_pro"); assert.equal(body.category_id, "MLB1"); assert.equal(body.pictures.length, product.images.length);
  const sheet = Object.fromEntries(body.attributes.map((entry) => [entry.id, entry.value_name]));
  assert.deepEqual([sheet.FORMAT, sheet.BRAND, sheet.MODEL, sheet.OFFICE_SOFTWARE_NAME], ["Digital", "ArtiSys", "NutriWay", "NutriWay"]);
  for (const id of ["SELLER_SKU", "WITH_UNLIMITED_LICENSE"]) assert.equal(id in sheet, false);
  assert.equal(sheet.VERSION, "0.2"); assert.deepEqual(body.sale_terms, [{ id: "WARRANTY_TYPE", value_id: "1", value_name: "Garantia do vendedor" }]);
  assert.equal(s.ml.description, product.description);
  assert.deepEqual([s.rule().license_product, s.rule().license_period, s.rule().enabled, s.rule().message], ["NUTRIWAY", "lifetime", 1, "Informe seu e-mail"]);
  assert.equal(s.row().state, "DONE"); assert.equal(s.row().item_id, NEW); assert.equal(s.ml.items[SOURCE].status, "paused");
});
test("vendedor sem o modelo novo de anúncio usa title", async (t) => {
  const s = await scenario(t, { tags: [] }); await s.run();
  assert.equal(s.created()[0].body.title, product.title); assert.equal(s.created()[0].body.family_name, undefined);
});
test("enquanto o novo está em análise, o antigo continua ativo", async (t) => {
  const s = await scenario(t, { status: "under_review" }); await s.run(3);
  assert.equal(s.row().state, "CREATED"); assert.match(s.row().result, /^WAITING_ACTIVE under_review/); assert.equal(s.ml.items[SOURCE].status, "active");
  s.ml.items[NEW].status = "active"; await s.run(2);
  assert.equal(s.row().state, "DONE"); assert.equal(s.ml.items[SOURCE].status, "paused"); assert.equal(s.created().length, 1);
});
test("resposta incerta na criação não tenta de novo", async (t) => {
  for (const create of ["network", 502]) {
    const s = await scenario(t, { create }); await s.run(3);
    assert.equal(s.created().length, 1); assert.equal(s.row().state, "ATTENTION"); assert.equal(s.ml.items[SOURCE].status, "active");
  }
});
test("criação interrompida no meio pede conferência em vez de criar outro", async (t) => {
  const s = await scenario(t, { state: "CREATING" }); await s.run(2);
  assert.equal(s.created().length, 0); assert.equal(s.row().state, "ATTENTION");
});
test("para antes de criar se a validação recusa, se o anúncio é de outro vendedor ou se sobra o nome antigo", async (t) => {
  for (const [options, reason] of [[{ validate: 400 }, /^VALIDATE_400/], [{ validate: "mixed" }, /^VALIDATE_400/], [{ seller: 999 }, /^SOURCE_NOT_OWNED/], [{ sourceAttributes: [{ id: "LINE", value_name: "NutriDesk Pro" }] }, /^OLD_NAME_IN_PAYLOAD/], [{ sourceAttributes: [{ id: "LICENSE", value_name: "Vitalícia" }] }, /^BANNED_TERM/]]) {
    const s = await scenario(t, options); await s.run(2);
    assert.equal(s.created().length, 0); assert.equal(s.row().state, "FAILED"); assert.match(s.row().result, reason);
  }
});
test("falha passageira na validação volta a tentar", async (t) => {
  const s = await scenario(t, { validate: 503 }); await s.run();
  assert.equal(s.row().state, "PUBLISH"); assert.match(s.row().result, /^RETRY/);
  s.ml.validate = 204; await s.run(2);
  assert.equal(s.row().state, "DONE"); assert.equal(s.calls.filter((c) => c.path === "/pictures/items/upload").length, product.images.length);
});
test("título cabe em 60 caracteres e a descrição é texto puro", () => {
  assert.doesNotMatch(JSON.stringify(product), /vital[ií]ci|@|whatsapp|telefone/i);
  assert.ok(product.title.length <= 60); assert.doesNotMatch(product.description, /<|https?:|[\u{1F300}-\u{1FAFF}]/u);
});
test("validação só com avisos segue para a criação", async (t) => {
  const s = await scenario(t, { validate: "warning" }); await s.run(2);
  assert.equal(s.row().state, "DONE"); assert.equal(s.created().length, 1);
});
