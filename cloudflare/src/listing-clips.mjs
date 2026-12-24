import { getValidToken } from "./token-service.mjs";
import { mlRequest } from "./mercadolivre.mjs";
import { appendAuditEvent } from "./audit.mjs";

const REVIEW_EVERY = 30 * 60_000, SEND_TIMEOUT = 10 * 60_000, MAX_BYTES = 25 * 1024 * 1024;
const brief = (response) => `${response.status} ${JSON.stringify(response.data ?? null).slice(0, 1500)}`;

/**
 * CHECK só consulta os vídeos do anúncio. SEND envia uma única vez: resposta incerta vira ATTENTION.
 * REVIEW acompanha a análise do Mercado Livre até publicar ou recusar.
 */
export async function runListingClips(env, { now = Date.now() } = {}) {
  const row = await env.DB.prepare("SELECT * FROM listing_clips WHERE state IN ('CHECK','SEND') OR (state='REVIEW' AND updated_at<?) OR (state='SENDING' AND updated_at<?) ORDER BY updated_at LIMIT 1")
    .bind(now - REVIEW_EVERY, now - SEND_TIMEOUT).first();
  if (!row) return;
  const save = (state, result) => env.DB.prepare("UPDATE listing_clips SET state=?, result=?, updated_at=? WHERE seller_id=? AND item_id=? AND video=? AND state=?")
    .bind(state, result, now, row.seller_id, row.item_id, row.video, row.state).run();
  if (row.state === "SENDING") return void await save("ATTENTION", "SEND_INTERRUPTED: confira no Mercado Livre antes de reenviar.");

  const token = (await getValidToken(env, row.seller_id)).access_token;
  const path = `/marketplace/items/${encodeURIComponent(row.item_id)}/clips`;
  const clips = await mlRequest(path, token);
  if (row.state === "CHECK") return void await save("CHECKED", brief(clips));
  if (row.state === "REVIEW") {
    if (!clips.ok) return void await save("REVIEW", brief(clips));
    const text = JSON.stringify(clips.data || {});
    return void await save(/"PUBLISHED"/.test(text) ? "PUBLISHED" : /"REJECTED"/.test(text) ? "REJECTED" : "REVIEW", brief(clips));
  }

  const item = await mlRequest(`/items/${encodeURIComponent(row.item_id)}`, token);
  if (!item.ok) return void await save("SEND", `RETRY ${brief(item)}`);
  if (String(item.data?.seller_id || "") !== String(row.seller_id) || item.data.status !== "active") return void await save("FAILED", `ITEM_${item.data?.status}`);
  if (clips.ok && (clips.data?.clips || []).length) return void await save("ATTENTION", `ALREADY_HAS_CLIP ${brief(clips)}`);
  const asset = await env.ASSETS.fetch(new Request(new URL(row.video, "https://assets.local/").href));
  const bytes = asset.ok ? await asset.arrayBuffer() : null;
  if (!bytes?.byteLength || bytes.byteLength > MAX_BYTES) return void await save("FAILED", `VIDEO_${asset.status}_${bytes?.byteLength || 0}`);

  const claim = await env.DB.prepare("UPDATE listing_clips SET state='SENDING', updated_at=? WHERE seller_id=? AND item_id=? AND video=? AND state='SEND'").bind(now, row.seller_id, row.item_id, row.video).run();
  if (!claim.meta?.changes) return;
  row.state = "SENDING";
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "video/mp4" }), row.video.split("/").pop());
  for (const [name, value] of Object.entries(JSON.parse(row.form_fields || "{}"))) form.append(name, typeof value === "string" ? value : JSON.stringify(value));
  let sent;
  try { sent = await mlRequest(`${path}/upload`, token, { method: "POST", body: form }); }
  catch (error) { sent = { ok: false, status: 0, data: String(error?.message || error) }; }
  await save(sent.ok ? "REVIEW" : sent.status === 0 || sent.status >= 500 ? "ATTENTION" : "FAILED", brief(sent));
  if (sent.ok) await appendAuditEvent(env, { actorId: String(row.requested_by), action: "listing.clip_sent", entityType: "listing", entityId: row.item_id, metadata: { seller_id: row.seller_id, video: row.video } });
}
