-- Cloudflare Access の sub / メールアドレスとユーザーを紐付ける
ALTER TABLE users ADD COLUMN cf_access_sub TEXT;
ALTER TABLE users ADD COLUMN email TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_cf_access_sub ON users (cf_access_sub) WHERE cf_access_sub IS NOT NULL;
