CREATE TABLE imap_state (
  folder TEXT PRIMARY KEY,
  uidvalidity INTEGER NOT NULL,
  last_uid INTEGER NOT NULL
);

CREATE TABLE emails (
  id INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  folder TEXT NOT NULL,
  uid INTEGER NOT NULL,
  from_name TEXT, from_address TEXT,
  subject TEXT,
  received_at TEXT NOT NULL,           -- ISO 8601
  status TEXT NOT NULL,                -- pending | irrelevant | extracted | failed
  category TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  processed_at TEXT
);
CREATE INDEX emails_status ON emails(status);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  merchant_name TEXT NOT NULL,
  merchant_key TEXT NOT NULL,          -- normalized for matching (domain, else name)
  merchant_name_key TEXT NOT NULL,     -- normalized name; second matching key (domain may be missing in some mails)
  order_number TEXT,
  order_number_key TEXT,
  order_date TEXT,
  total_cents INTEGER,
  currency TEXT,
  payment_method TEXT,
  expected_delivery_date TEXT,
  tracking_number TEXT,
  carrier TEXT,
  status TEXT NOT NULL,
  orphan INTEGER NOT NULL DEFAULT 0,
  suspicious INTEGER NOT NULL DEFAULT 0,
  user_confirmed TEXT,                 -- NULL | ok | disputed
  user_confirmed_at TEXT,
  user_arrived INTEGER NOT NULL DEFAULT 0,
  user_arrived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX orders_merchant_ordernr
  ON orders(merchant_key, order_number_key) WHERE order_number_key IS NOT NULL;
CREATE INDEX orders_merchant_name ON orders(merchant_name_key);

CREATE TABLE order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  price_cents INTEGER
);
CREATE INDEX order_items_order ON order_items(order_id);

CREATE TABLE order_events (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  email_id INTEGER NOT NULL REFERENCES emails(id),
  category TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  summary TEXT,
  suspicious INTEGER NOT NULL DEFAULT 0,
  suspicious_reasons TEXT,             -- JSON array
  raw_extraction TEXT NOT NULL         -- JSON, for debugging
);
CREATE INDEX order_events_order ON order_events(order_id);

CREATE TABLE alerts (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                  -- suspicious | refund_missing
  ref TEXT NOT NULL,                   -- email message_id or order id
  status TEXT NOT NULL,                -- sent | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  UNIQUE(kind, ref)
);

-- Small key/value store for runtime info (last run etc.)
CREATE TABLE app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
