UPDATE api_keys
SET revoked_at=CAST(strftime('%s','now') AS INTEGER)*1000
WHERE revoked_at IS NULL
  AND id NOT IN (
    SELECT id FROM api_keys AS active_key
    WHERE active_key.user_id=api_keys.user_id AND active_key.revoked_at IS NULL
    ORDER BY active_key.created_at DESC,active_key.id DESC LIMIT 1
  );

CREATE UNIQUE INDEX api_keys_one_active_per_user
  ON api_keys(user_id) WHERE revoked_at IS NULL;

CREATE UNIQUE INDEX users_single_root
  ON users(role) WHERE role='root';

CREATE UNIQUE INDEX topup_orders_one_pending_per_user
  ON topup_orders(user_id) WHERE status='pending';
