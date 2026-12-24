import { getValidToken } from "./token-service.mjs";
import { mlRequest } from "./mercadolivre.mjs";

const STATUSES = ["active", "paused", "pending", "under_review", "inactive", "closed"];
const FIELDS = ["id", "title", "status", "sub_status", "tags", "category_id", "seller_id", "sold_quantity"].map((name) => `body.${name}`).join(",");
const PAGE = 100, MAX_PER_STATUS = 200, INFRACTIONS_PAGE = 20, MAX_INFRACTIONS = 300, DETAILS_PER_RUN = 10, MAX_ATTEMPTS = 5;

/** Só lê: lista os anúncios, o histórico de infrações e, aos poucos, o texto e a última moderação de cada um. */
export async function runListingReviews(env, { now = Date.now() } = {}) {
  const review = await env.DB.prepare("SELECT * FROM listing_reviews WHERE finished_at IS NULL ORDER BY requested_at LIMIT 1").first();
  if (!review) return;
  const key = [review.seller_id, review.requested_at];
  try {
    const token = (await getValidToken(env, review.seller_id)).access_token;
    if (!review.listed_at) await list(env, key, token, now);
    else if (!(await detail(env, key, token))) await env.DB.prepare("UPDATE listing_reviews SET finished_at=?, result='DONE' WHERE seller_id=? AND requested_at=?").bind(now, ...key).run();
  } catch (error) {
    const attempts = Number(review.attempts) + 1;
    await env.DB.prepare("UPDATE listing_reviews SET attempts=?, result=?, finished_at=? WHERE seller_id=? AND requested_at=?")
      .bind(attempts, String(error?.message || error).slice(0, 300), attempts >= MAX_ATTEMPTS ? now : null, ...key).run();
  }
}

async function list(env, key, token, now) {
  const seller = encodeURIComponent(key[0]), notes = [], ids = new Set();
  for (const status of STATUSES) {
    for (let offset = 0; offset < MAX_PER_STATUS; offset += PAGE) {
      const page = await mlRequest(`/users/${seller}/items/search?status=${status}&limit=${PAGE}&offset=${offset}`, token);
      if (!page.ok) { notes.push(`${status}:${page.status}`); break; }
      for (const id of page.data?.results || []) ids.add(String(id));
      if (offset + PAGE >= Number(page.data?.paging?.total || 0)) break;
    }
  }
  const infractions = [];
  for (let offset = 0; offset < MAX_INFRACTIONS; offset += INFRACTIONS_PAGE) {
    const page = await mlRequest(`/moderations/infractions/${seller}?limit=${INFRACTIONS_PAGE}&offset=${offset}`, token);
    if (!page.ok) { notes.push(`infractions:${page.status} ${String(page.data?.message || "").slice(0, 120)}`); break; }
    const found = page.data?.infractions || [];
    infractions.push(...found);
    // Anúncio cancelado pode não aparecer na busca do vendedor: entra pela infração.
    for (const entry of found) if (/^MLB\d+$/.test(String(entry?.related_item_id || ""))) ids.add(String(entry.related_item_id));
    if (!found.length || offset + INFRACTIONS_PAGE >= Number(page.data?.paging?.total || 0)) break;
  }
  if (!ids.size) throw new Error(`NO_ITEMS ${notes.join(" ")}`);
  const all = [...ids];
  for (let i = 0; i < all.length; i += 20) {
    const response = await mlRequest(`/items/bulk?${new URLSearchParams({ ids: all.slice(i, i + 20).join(","), attributes: FIELDS })}`, token);
    if (!response.ok || !Array.isArray(response.data)) { notes.push(`bulk:${response.status}`); continue; }
    for (const { body } of response.data) {
      if (!body?.id || String(body.seller_id || "") !== key[0]) continue;
      await env.DB.prepare("INSERT OR IGNORE INTO listing_review_items (seller_id, requested_at, item_id, title, status, sub_status, tags, category_id, sold) VALUES (?,?,?,?,?,?,?,?,?)")
        .bind(...key, String(body.id), String(body.title || ""), String(body.status || ""), JSON.stringify(body.sub_status || []), JSON.stringify(body.tags || []), String(body.category_id || ""), Number(body.sold_quantity || 0)).run();
    }
  }
  await env.DB.prepare("UPDATE listing_reviews SET listed_at=?, infractions=?, result=? WHERE seller_id=? AND requested_at=?")
    .bind(now, JSON.stringify(infractions), `LISTED ${notes.join(" ")}`.trim(), ...key).run();
}

async function detail(env, key, token) {
  const { results } = await env.DB.prepare("SELECT item_id FROM listing_review_items WHERE seller_id=? AND requested_at=? AND detailed=0 ORDER BY status='closed', item_id LIMIT ?").bind(...key, DETAILS_PER_RUN).all();
  for (const { item_id: id } of results || []) {
    const [description, moderation] = await Promise.all([
      mlRequest(`/items/${encodeURIComponent(id)}/description`, token),
      mlRequest(`/moderations/last_moderation/${encodeURIComponent(id)}-ITM`, token)
    ]);
    await env.DB.prepare("UPDATE listing_review_items SET detailed=1, description=?, moderation=? WHERE seller_id=? AND requested_at=? AND item_id=?")
      .bind(description.ok ? String(description.data?.plain_text || "").slice(0, 20_000) : `HTTP_${description.status}`, JSON.stringify({ status: moderation.status, data: moderation.data }).slice(0, 8000), ...key, id).run();
  }
  return results?.length || 0;
}
