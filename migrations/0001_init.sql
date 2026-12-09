-- Migration number: 0001 	 2026-12-09T00:00:36.093Z
CREATE TABLE links (
  slug TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE clicks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  ts INTEGER NOT NULL,
  country TEXT,
  referrer TEXT
);

CREATE INDEX idx_clicks_slug_ts ON clicks(slug, ts);
