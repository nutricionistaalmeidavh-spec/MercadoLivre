-- Respostas avulsas ao comprador, com texto aprovado pelo dono. Cada linha é enviada no máximo uma vez.
CREATE TABLE IF NOT EXISTS buyer_replies (
  id TEXT PRIMARY KEY,
  seller_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'ATTENTION')),
  requested_by TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_buyer_replies_state ON buyer_replies(state, requested_at);
