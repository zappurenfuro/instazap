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
CREATE TABLE IF NOT EXISTS campaign_templates(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, keywords TEXT NOT NULL, match_mode TEXT NOT NULL DEFAULT 'contains',
  reply_texts TEXT NOT NULL DEFAULT '[]', dm_text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reply_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, campaign_id TEXT, comment_id TEXT UNIQUE,
  commenter TEXT, comment_text TEXT, reply_status TEXT, dm_status TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS insights(
  media_id TEXT NOT NULL, metric TEXT NOT NULL, value REAL, error TEXT, fetched_at INTEGER NOT NULL,
  PRIMARY KEY(media_id, metric));
-- The reading each number had before its latest refresh, so Analytics can show up, down or unchanged.
CREATE TABLE IF NOT EXISTS insight_prev(
  media_id TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, fetched_at INTEGER NOT NULL,
  PRIMARY KEY(media_id, metric));
-- Everything already on the Instagram account, including posts made outside this app.
-- The account's follower count over time, so a Reel can be put next to the change around its posting.
CREATE TABLE IF NOT EXISTS follower_log(ts INTEGER PRIMARY KEY, followers INTEGER NOT NULL);
-- A/B experiments: Reel variations that share caption, cover and time, compared at fixed ages.
CREATE TABLE IF NOT EXISTS experiments(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'trial', graduation TEXT NOT NULL DEFAULT 'MANUAL',
  caption TEXT NOT NULL DEFAULT '', cover_asset_id TEXT, scheduled_at INTEGER, stagger_min INTEGER NOT NULL DEFAULT 0,
  primary_metric TEXT NOT NULL DEFAULT 'views', canceled_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS experiment_variants(
  experiment_id TEXT NOT NULL, post_id TEXT NOT NULL UNIQUE, label TEXT NOT NULL, caption TEXT,
  PRIMARY KEY(experiment_id, label));
CREATE TABLE IF NOT EXISTS experiment_snapshots(
  post_id TEXT NOT NULL, hours INTEGER NOT NULL, taken_at INTEGER NOT NULL, due_at INTEGER NOT NULL,
  metrics TEXT NOT NULL, missed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(post_id, hours));
CREATE TABLE IF NOT EXISTS ig_gone(media_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL); -- Reels published from here that Instagram no longer returns (deleted there)
CREATE TABLE IF NOT EXISTS ig_media(
  id TEXT PRIMARY KEY, caption TEXT NOT NULL DEFAULT '', media_type TEXT, product_type TEXT, permalink TEXT,
  thumb_url TEXT, posted_at INTEGER, synced_at INTEGER NOT NULL);
`;

// Bump when the schema changes in a way CREATE IF NOT EXISTS cannot express (ALTER TABLE, data fixes) and add the step to MIGRATIONS.
// 1 = first release, 2 = ig_media.
export const SCHEMA_VERSION = 2;
const MIGRATIONS = {}; // version -> (db) => void, applied in order for databases created by an older release

/** Opens (and upgrades) a data file. An older database is backed up first and then migrated in place, so a new release keeps all data. */
export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  const found = db.prepare('PRAGMA user_version').get().user_version;
  if (found > SCHEMA_VERSION) {
    db.close();
    throw new Error(`This data was created by a newer Instazap (database version ${found}, this app understands ${SCHEMA_VERSION}). Install the newer release or point INSTAZAP_DATA at another folder.`);
  }
  const existing = db.prepare("SELECT 1 FROM sqlite_master WHERE name='posts'").get();
  if (existing && found < SCHEMA_VERSION && file !== ':memory:') {
    const dir = path.join(path.dirname(file), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    db.exec(`VACUUM INTO '${path.join(dir, `instazap-before-v${SCHEMA_VERSION}-${Date.now()}.db`).replace(/'/g, "''")}'`);
  }
  db.exec(SCHEMA);
  for (let v = found + 1; v <= SCHEMA_VERSION; v++) MIGRATIONS[v]?.(db);
  if (found < SCHEMA_VERSION) db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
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
  cloudflare_tunnel_name: '', // manual provider: a named Cloudflare tunnel for Instazap to run
  autostart_tunnel: false,
  webhook_url_confirmed: '', // callback URL the user last said they had entered in Meta; a different live URL means Meta is out of date
  live_confirmed_at: 0,
  ig_synced_at: 0, // last time the account's existing posts were pulled in
  ig_full_at: 0, // last complete walk of the account (refreshes the expiring thumbnail links)
  token_info: null, // non-secret facts from the last token check
  trial_verify: null, // result of the last 'Verify with Meta' run
  analytics_limit_enabled: false, // refresh only the newest reels instead of all of them
  analytics_limit: 25,
  autoreply_enabled: false,
  autoreply_ig_user_id: '',
  autoreply_api_version: 'v27.0',
  autoreply_max_per_hour: 60,
  theme: 'dark',
  scheduler_heartbeat: 0, // set by the running app every tick; the CLI reads it to tell whether anything will publish
  trial_cap_at: 0, // when that refusal happened; the number is only trusted for 24 h after it
  trial_cap_observed: 0, // the number of API-published Trial Reels in 24 h at which Meta last refused one (0 = never refused)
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
