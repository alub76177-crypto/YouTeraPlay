const { Pool } = require("pg");
const { DATABASE_URL } = require("../config/env");

const pool = new Pool({ connectionString: DATABASE_URL });

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS thumbnails (
      id SERIAL PRIMARY KEY,
      surl TEXT UNIQUE NOT NULL,
      share_url TEXT NOT NULL,
      title TEXT NOT NULL,
      thumbnail_url TEXT DEFAULT '',
      size_mb NUMERIC(10, 2) DEFAULT 0,
      duration_s INTEGER DEFAULT 0,
      views INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS videos (
      id SERIAL PRIMARY KEY,
      surl TEXT UNIQUE NOT NULL,
      token TEXT UNIQUE NOT NULL,
      url_1080 TEXT DEFAULT '',
      url_720 TEXT DEFAULT '',
      url_480 TEXT DEFAULT '',
      url_360 TEXT DEFAULT '',
      dlink TEXT DEFAULT '',
      default_quality TEXT NOT NULL,
      playlist_text TEXT NOT NULL,
      playlists_map JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);

  await pool.query(`ALTER TABLE videos ADD COLUMN IF NOT EXISTS dlink TEXT DEFAULT '';`);
  await pool.query(`ALTER TABLE videos ADD COLUMN IF NOT EXISTS playlists_map JSONB DEFAULT '{}'::jsonb;`);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_videos_surl_exp ON videos (surl, expires_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_videos_token ON videos (token);`);
}

module.exports = { pool, initDb };
