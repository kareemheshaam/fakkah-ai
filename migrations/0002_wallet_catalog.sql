ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'customer'
  CHECK (role IN ('customer','root'));
ALTER TABLE api_requests ADD COLUMN reserved_microusd INTEGER NOT NULL DEFAULT 0 CHECK (reserved_microusd >= 0);
ALTER TABLE api_requests ADD COLUMN charged_microusd INTEGER CHECK (charged_microusd IS NULL OR charged_microusd >= 0);
ALTER TABLE api_requests ADD COLUMN billing_state TEXT NOT NULL DEFAULT 'none'
  CHECK (billing_state IN ('none','reserved','settled','review'));
ALTER TABLE api_requests ADD COLUMN usage_json TEXT;

CREATE TABLE wallets (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  balance_microusd INTEGER NOT NULL DEFAULT 0 CHECK (balance_microusd >= 0),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE wallet_ledger (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  delta_microusd INTEGER NOT NULL CHECK (delta_microusd<>0),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('topup','request_reserve','request_release','admin_adjustment')),
  order_id TEXT,
  request_id TEXT,
  transfer_reference TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES topup_orders(id),
  FOREIGN KEY (request_id) REFERENCES api_requests(id)
) STRICT;
CREATE INDEX wallet_ledger_user_recent ON wallet_ledger(user_id,created_at DESC,id DESC);
CREATE UNIQUE INDEX wallet_ledger_transfer_reference ON wallet_ledger(transfer_reference) WHERE transfer_reference IS NOT NULL;
CREATE UNIQUE INDEX wallet_ledger_request_event ON wallet_ledger(request_id,event_kind) WHERE request_id IS NOT NULL;

CREATE TABLE topup_orders (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  requested_cents INTEGER NOT NULL CHECK (requested_cents BETWEEN 100 AND 100000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','settled','cancelled')),
  received_cents INTEGER,
  transfer_reference TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  settled_by TEXT REFERENCES users(id),
  CHECK (received_cents IS NULL OR received_cents BETWEEN 1 AND requested_cents),
  CHECK ((status='settled' AND received_cents IS NOT NULL AND transfer_reference IS NOT NULL AND settled_at IS NOT NULL AND settled_by IS NOT NULL)
      OR status<>'settled')
) STRICT;
CREATE INDEX topup_orders_user_recent ON topup_orders(user_id,created_at DESC,id DESC);
CREATE UNIQUE INDEX topup_orders_transfer_reference ON topup_orders(transfer_reference) WHERE transfer_reference IS NOT NULL;

CREATE TABLE payment_settings (
  id INTEGER PRIMARY KEY CHECK (id=1),
  instructions TEXT NOT NULL,
  support_contact TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id)
) STRICT;

CREATE TABLE model_catalog (
  model_id TEXT PRIMARY KEY NOT NULL,
  input_price_microusd_per_million INTEGER NOT NULL CHECK (input_price_microusd_per_million >= 0),
  output_price_microusd_per_million INTEGER NOT NULL CHECK (output_price_microusd_per_million >= 0),
  cache_read_price_microusd_per_million INTEGER NOT NULL CHECK (cache_read_price_microusd_per_million >= 0),
  cache_write_price_microusd_per_million INTEGER NOT NULL CHECK (cache_write_price_microusd_per_million >= 0),
  group_rate_milli INTEGER NOT NULL CHECK (group_rate_milli BETWEEN 1 AND 10000),
  margin_percent INTEGER NOT NULL CHECK (margin_percent BETWEEN 1 AND 90),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  synced_at INTEGER NOT NULL
) STRICT;

CREATE TABLE admin_audit (
  id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_id TEXT,
  details_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX admin_audit_recent ON admin_audit(created_at DESC,id DESC);

CREATE INDEX api_requests_user_billing_recent ON api_requests(user_id,finished_at DESC,id DESC);

UPDATE providers SET available=0 WHERE adapter IN ('mock-a','mock-b');
INSERT INTO providers (id,public_slug,display_name,adapter,available)
  VALUES ('sidrune','sidrune','Sidrune','sidrune',0)
  ON CONFLICT(id) DO UPDATE SET public_slug=excluded.public_slug,display_name=excluded.display_name,adapter=excluded.adapter,available=0;
