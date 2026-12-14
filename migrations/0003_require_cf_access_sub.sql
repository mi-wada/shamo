-- 紐付け完了に伴い、email カラムを削除し cf_access_sub を必須化する
PRAGMA foreign_keys = OFF;

CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  cf_access_sub TEXT NOT NULL UNIQUE
);

INSERT INTO users_new (id, created_at, cf_access_sub)
SELECT id, created_at, cf_access_sub FROM users;

DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

PRAGMA foreign_keys = ON;
