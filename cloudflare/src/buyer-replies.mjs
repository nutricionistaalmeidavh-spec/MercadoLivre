import { evaluateConversation, fetchConversation, fetchOrder, sendPostSaleMessage, toMessagingText } from "./mercadolivre.mjs";
import { appendAuditEvent } from "./audit.mjs";

const MAX_ATTEMPTS = 5;
const CHAR_LIMIT = 350;
const STALE_SENDING = 5 * 60_000;
const EXPIRES = 24 * 60 * 60_000;

/**
 * Envia as respostas avulsas pedidas em buyer_replies. Só escreve em pedido do vendedor conectado e em
 * conversa aberta. Se não der para saber se a mensagem saiu, para em ATTENTION: nunca arrisca repetir.
 */
export async function runBuyerReplies(env, { now = Date.now() } = {}) {
  if (String(env.ML_AUTOMATION_MODE || "dry-run").toLowerCase() !== "production") return;
  await env.DB.prepare("UPDATE buyer_replies SET state='ATTENTION', result='INTERRUPTED', updated_at=? WHERE state='SENDING' AND updated_at<?").bind(now, now - STALE_SENDING).run();
  const { results } = await env.DB.prepare("SELECT * FROM buyer_replies WHERE state='PENDING' ORDER BY requested_at LIMIT 5").all();
  for (const row of results || []) {
    // Quem pega a linha primeiro envia; outra execução ao mesmo tempo não encontra mais PENDING.
    const claim = await env.DB.prepare("UPDATE buyer_replies SET state='SENDING', attempts=attempts+1, updated_at=? WHERE id=? AND state='PENDING'").bind(now, row.id).run();
    if (Number(claim.meta?.changes || 0) !== 1) continue;
    const outcome = await reply(env, row, now);
    const giveUp = outcome.state === "PENDING" && Number(row.attempts) + 1 >= MAX_ATTEMPTS;
    await env.DB.prepare("UPDATE buyer_replies SET state=?, result=?, updated_at=? WHERE id=?").bind(giveUp ? "FAILED" : outcome.state, outcome.result, now, row.id).run();
    if (outcome.state === "SENT") {
      await appendAuditEvent(env, { actorId: String(row.requested_by), action: "buyer.reply_sent", entityType: "order", entityId: String(row.order_id), metadata: { seller_id: row.seller_id, reply_id: row.id } })
        .catch((error) => console.error("buyer_reply_audit_failed", String(error?.message || error).slice(0, 120)));
    }
  }
}

const retryOr = (error, fallback) => ({ state: error?.retryable ? "PENDING" : "FAILED", result: `${fallback}_${error?.statusCode || "ERROR"}` });

async function reply(env, row, now) {
  if (now - Number(row.requested_at) > EXPIRES) return { state: "FAILED", result: "EXPIRED" };
  const text = toMessagingText(row.text);
  if (!text) return { state: "FAILED", result: "EMPTY_MESSAGE" };
  if (text.length > CHAR_LIMIT) return { state: "FAILED", result: "MESSAGE_TOO_LONG" };

  let packId;
  try {
    const order = await fetchOrder(env, row.order_id, row.seller_id);
    packId = String(order.packId || order.orderId);
    const open = evaluateConversation(await fetchConversation(env, packId, row.seller_id), null);
    if (!open.allowed) return { state: "FAILED", result: open.reason };
  } catch (error) { return retryOr(error, "LOOKUP"); }

  try {
    const sent = await sendPostSaleMessage(env, {
      packId, sellerId: row.seller_id, orderId: row.order_id, text, channel: "DIRECT",
      idempotencyKey: `${row.seller_id}:${row.order_id}:REPLY:${row.id}`,
      deliveryContext: { order_id: row.order_id, reply_id: row.id }
    });
    return { state: "SENT", result: String(sent?.id || "SENT") };
  } catch (error) {
    // 429 é recusa certa e pode tentar de novo. Queda de rede ou erro 5xx deixa dúvida se a mensagem saiu.
    if (error?.statusCode === 429) return { state: "PENDING", result: "SEND_429" };
    if (error?.statusCode >= 400 && error.statusCode < 500 || error?.moderationStatus && error.moderationStatus !== "unknown") return { state: "FAILED", result: `SEND_${error.statusCode} ${error.moderationStatus || ""}`.trim() };
    return { state: "ATTENTION", result: "SEND_NOT_CONFIRMED" };
  }
}
