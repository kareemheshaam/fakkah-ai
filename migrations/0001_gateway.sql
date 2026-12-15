CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX api_keys_user ON api_keys(user_id, created_at DESC);
CREATE TABLE providers (
  id TEXT PRIMARY KEY NOT NULL,
  public_slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  adapter TEXT NOT NULL,
  available INTEGER NOT NULL CHECK (available IN (0,1))
) STRICT;
CREATE TABLE provider_models (
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  public_model TEXT NOT NULL,
  upstream_model TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  PRIMARY KEY(provider_id, public_model)
) STRICT;
CREATE TABLE customer_provider_assignments (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id,provider_id)
) STRICT;
CREATE INDEX assignments_provider ON customer_provider_assignments(provider_id);
CREATE TABLE customer_settings (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_provider_id TEXT NOT NULL,
  FOREIGN KEY (user_id,active_provider_id) REFERENCES customer_provider_assignments(user_id,provider_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE api_requests (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  api_key_id TEXT NOT NULL REFERENCES api_keys(id),
  provider_id TEXT NOT NULL REFERENCES providers(id),
  public_model TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending','completed','cancelled','timeout','upstream_error','rate_limited','rejected')),
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  CHECK ((input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL) OR
    (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND total_tokens IS NOT NULL AND
     input_tokens >= 0 AND output_tokens >= 0 AND total_tokens = input_tokens + output_tokens))
) STRICT;
CREATE INDEX api_requests_user_recent ON api_requests(user_id, started_at DESC, id DESC);
CREATE INDEX api_requests_key ON api_requests(api_key_id);
CREATE INDEX api_requests_provider ON api_requests(provider_id);
INSERT INTO providers VALUES ('internal-a','aurora','Aurora','mock-a',1), ('internal-b','beacon','Beacon','mock-b',1);
INSERT INTO provider_models (provider_id, public_model, upstream_model) VALUES
  ('internal-a','demo-chat','mock-a-model'), ('internal-b','demo-chat','mock-b-model');
