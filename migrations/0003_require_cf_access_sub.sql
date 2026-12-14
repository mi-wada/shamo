-- 紐付け完了に伴い、email カラムを削除し cf_access_sub を必須化する
-- D1では PRAGMA foreign_keys = OFF が効かないため、参照元テーブルも含めて再作成する
DROP TABLE IF EXISTS payments_new;
DROP TABLE IF EXISTS room_users_new;
DROP TABLE IF EXISTS user_profiles_new;
DROP TABLE IF EXISTS users_new;
CREATE TABLE users_new (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, cf_access_sub TEXT NOT NULL UNIQUE);
INSERT INTO users_new SELECT id, created_at, cf_access_sub FROM users;
CREATE TABLE user_profiles_new (user_id TEXT PRIMARY KEY, name TEXT NOT NULL, icon_url TEXT NOT NULL, FOREIGN KEY (user_id) REFERENCES users_new (id));
INSERT INTO user_profiles_new SELECT * FROM user_profiles;
CREATE TABLE room_users_new (room_id TEXT NOT NULL, user_id TEXT NOT NULL, payments_total_amount INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (room_id, user_id), FOREIGN KEY (room_id) REFERENCES rooms (id), FOREIGN KEY (user_id) REFERENCES users_new (id));
INSERT INTO room_users_new SELECT * FROM room_users;
CREATE TABLE payments_new (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, user_id TEXT NOT NULL, amount INTEGER NOT NULL, note TEXT, created_at TEXT NOT NULL, FOREIGN KEY (room_id) REFERENCES rooms (id), FOREIGN KEY (user_id) REFERENCES users_new (id));
INSERT INTO payments_new SELECT * FROM payments;
DROP TABLE payments;
DROP TABLE room_users;
DROP TABLE user_profiles;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
ALTER TABLE user_profiles_new RENAME TO user_profiles;
ALTER TABLE room_users_new RENAME TO room_users;
ALTER TABLE payments_new RENAME TO payments;
CREATE INDEX idx_payments_room_id ON payments (room_id);
CREATE INDEX idx_payments_user_id ON payments (user_id);
CREATE INDEX idx_payments_created_at_desc ON payments (created_at DESC);
