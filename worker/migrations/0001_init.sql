CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  bytes INTEGER,
  created_at TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  upload_id TEXT,
  parts TEXT
);

CREATE INDEX IF NOT EXISTS idx_videos_created_at ON videos (created_at DESC);
