import test from "node:test";
import assert from "node:assert/strict";
import { evaluateMessagePolicy, summarizePolicyFailure } from "../cloudflare/src/mercadolivre.mjs";

test("guarda o status e o erro do Mercado Livre quando o action guide falha", () => {
  const result = evaluateMessagePolicy({
    guide: { ok: false, status: 403, data: { error: "forbidden", message: "You are not allowed to access the information of the pack 123" } },
    caps: { ok: true, data: { cap_available: 1 } },
    text: "Ola"
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "ACTION_GUIDE_UNAVAILABLE");
  assert.equal(result.details.status, 403);
  assert.equal(result.details.error, "forbidden");
});

test("guarda o status quando os caps falham", () => {
  const result = evaluateMessagePolicy({
    guide: { ok: true, data: { options: [{ option_id: "OTHER" }] } },
    caps: { ok: false, status: 503, data: {} },
    text: "Ola"
  });
  assert.equal(result.reason, "CAPS_UNAVAILABLE");
  assert.equal(result.details.status, 503);
});

test("nao muda o caminho feliz", () => {
  const result = evaluateMessagePolicy({
    guide: { ok: true, data: { options: [{ option_id: "OTHER", char_limit: 350 }] } },
    caps: { ok: true, data: { options: [{ option_id: "OTHER", cap_available: 1 }] } },
    text: "Ola"
  });
  assert.equal(result.allowed, true);
  assert.equal(result.charLimit, 350);
});

test("summarizePolicyFailure corta texto longo e aceita resposta vazia", () => {
  assert.equal(summarizePolicyFailure(null), null);
  const long = summarizePolicyFailure({ status: 400, data: { message: "x".repeat(500) } });
  assert.equal(long.error.length, 200);
});
