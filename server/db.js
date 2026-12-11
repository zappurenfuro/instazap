import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS assets(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL,
  size INTEGER, probe TEXT, thumb TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS posts(
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'trial',            -- 'trial' | 'reel'
  caption TEXT NOT NULL DEFAULT '',
  asset_id TEXT, cover_asset_id TEXT, prepared_asset_id TEXT,
  graduation TEXT NOT NULL DEFAULT 'MANUAL',     -- MANUAL | SS_PERFORMANCE (trial only)
  share_to_feed INTEGER NOT NULL DEFAULT 0,      -- regular reels only
  scheduled_at INTEGER, batch_id TEXT,
  container_id TEXT, media_id TEXT, permalink TEXT, published_at INTEGER,
  publish_started_at INTEGER,
  step TEXT, progress REAL, error TEXT, api_snapshot TEXT, api_log TEXT,
  next_check_at INTEGER, verify_only INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS posts_status ON posts(status, scheduled_at);
CREATE UNIQUE INDEX IF NOT EXISTS posts_media ON posts(media_id) WHERE media_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS post_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, post_id TEXT NOT NULL, ts INTEGER NOT NULL,
  status TEXT NOT NULL, message TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS post_events_post ON post_events(post_id, id);
CREATE TABLE IF NOT EXISTS media_links(
  token TEXT PRIMARY KEY, path TEXT NOT NULL, mime TEXT NOT NULL, post_id TEXT,
  expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, hits INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS campaigns(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, keywords TEXT NOT NULL, match_mode TEXT NOT NULL DEFAULT 'contains',
  reply_texts TEXT NOT NULL DEFAULT '[]', dm_text TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1, post_id TEXT, media_id TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS campaigns_post ON campaigns(post_id);
CREATE TABLE IF NOT EXISTS reply_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, campaign_id TEXT, comment_id TEXT UNIQUE,
  commenter TEXT, comment_text TEXT, reply_status TEXT, dm_status TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS insights(
  media_id TEXT NOT NULL, metric TEXT NOT NULL, value REAL, error TEXT, fetched_at INTEGER NOT NULL,
  PRIMARY KEY(media_id, metric));
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  return db;
}

export const DEFAULTS = {
  api_version: 'v27.0',
  api_host: 'graph.facebook.com',
  ig_user_id: '',
  ig_username: '',
  ig_picture: '',
  timezone: 'Asia/Jakarta',
  default_trial: true,
  default_graduation: 'MANUAL',
  default_share_to_feed: false,
  missed_policy: 'publish_late', // publish_late | fail
  missed_grace_min: 30,
  bulk_delay_min: 15,
  auto_convert: true,
  convert_max_width: 1080,
  convert_quality: 'high', // high | balanced | small
  convert_hwaccel: 'auto', // auto | nvenc | cpu
  tunnel_provider: 'cloudflared', // cloudflared | ngrok | manual
  public_base_url: '', // manual provider
  autostart_tunnel: false,
  live_confirmed_at: 0,
  token_info: null, // non-secret facts from the last token check
  trial_verify: null, // result of the last 'Verify with Meta' run
  autoreply_enabled: false,
  autoreply_ig_user_id: '',
  autoreply_api_version: 'v27.0',
  autoreply_max_per_hour: 60,
  theme: 'dark',
};

export function createSettings(db) {
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  const put = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const del = db.prepare('DELETE FROM settings WHERE key=?');
  return {
    get(key) {
      const row = get.get(key);
      return row ? JSON.parse(row.value) : DEFAULTS[key];
    },
    set(key, value) {
      if (!(key in DEFAULTS)) throw new Error(`Unknown setting: ${key}`);
      put.run(key, JSON.stringify(value));
    },
    reset: (key) => del.run(key),
    all() {
      const out = { ...DEFAULTS };
      for (const r of db.prepare('SELECT key,value FROM settings').all()) if (r.key in DEFAULTS) out[r.key] = JSON.parse(r.value);
      return out;
    },
  };
}
