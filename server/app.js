// Composition root: builds every service from a data directory so tests and the real app share one path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAssets } from './assets.js';
import { createAutoReply } from './autoreply.js';
import { createSettings, openDb } from './db.js';
import { createRouter, HttpError, sendJson, serveStatic } from './http.js';
import { createMeta, detectAuthHost, MetaError, explain } from './meta.js';
import { createExperiments } from './experiments.js';
import { createPreflight } from './preflight.js';
import { createPublicServer } from './public.js';
import { createPublisher, ConfirmationRequired, UserError } from './publisher.js';
import { log, redact } from './redact.js';
import { registerRoutes } from './routes.js';
import { createProfiles } from './profiles.js';
import { createSecretStore } from './secrets.js';
import { syncMedia } from './igsync.js';
import { createTunnel } from './tunnel.js';
import * as media from './media.js';

const WEB_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

export function createApp({
  dataDir, rootDir = dataDir, adminPort = 4787, publicPort = 4788, mockMetaUrl = null, secretsBackend, fetchImpl = fetch,
  tunnelOpts = {}, now = Date.now, tickMs = 5000, pollMs, webRoot = WEB_ROOT, onSwitchProfile = null,
} = {}) {
  // dataDir is this account's folder; rootDir holds what is shared by all accounts (launch key, profile list).
  const profiles = createProfiles(rootDir);
  const dirs = { library: path.join(dataDir, 'library'), converted: path.join(dataDir, 'converted'), covers: path.join(dataDir, 'covers'), thumbs: path.join(dataDir, 'thumbs') };
  const db = openDb(path.join(dataDir, 'instazap.db'));
  const settings = createSettings(db);
  const secrets = createSecretStore(dataDir, secretsBackend ? { backend: secretsBackend } : undefined);
  const assets = createAssets({ db, dirs });
  // Only someone who can read the data folder (the launcher, this user) can open a session: the page URL carries ?k=<launchKey>.
  const keyFile = path.join(rootDir, 'launch.key');
  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(24).toString('base64url'), { mode: 0o600 });
  const launchKey = fs.readFileSync(keyFile, 'utf8').trim();
  // Derived, not random: an open tab keeps working across a restart, and only someone who can read the data folder can compute it.
  const sessionToken = crypto.createHmac('sha256', launchKey).update('instazap-session').digest('hex');
  const startedAt = now();

  const metaOpts = (onCall) => ({ fetchImpl, baseUrl: mockMetaUrl || undefined, onCall });
  /** Publishing client; null until an account is connected. Independent of the auto-reply credentials. */
  const getMeta = (onCall) => {
    const token = secrets.get('publish_token'), igUserId = settings.get('ig_user_id');
    if (!token || !igUserId) return null;
    return createMeta({ token, igUserId, version: settings.get('api_version'), host: settings.get('api_host') }, metaOpts(onCall));
  };
  /** Auto-reply uses its own token when one is saved; otherwise the account connected in Settings. */
  const getReplyMeta = () => {
    const own = secrets.get('reply_token');
    const token = own || secrets.get('publish_token');
    if (!token) throw new UserError('Connect an Instagram account in Settings first.');
    const igUserId = settings.get('autoreply_ig_user_id') || settings.get('ig_user_id');
    return createMeta(own
      ? { token, igUserId, version: settings.get('autoreply_api_version'), host: detectAuthHost(token) }
      : { token, igUserId, version: settings.get('api_version'), host: settings.get('api_host') }, metaOpts());
  };

  const tunnel = createTunnel({ settings, publicPort, fetchImpl, allowHttp: !!mockMetaUrl, ...tunnelOpts });
  const autoreply = createAutoReply({ db, settings, secrets, getReplyMeta, now });
  const preflight = createPreflight({ db, settings, getMeta, tunnel, assets, dirs, now });
  const publisher = createPublisher({
    db, settings, getMeta, tunnel, assets, dirs, now, pollMs, allowHttpUrls: !!mockMetaUrl, preflight,
    onPublished: (post) => autoreply.linkPublished(post),
  });
  const experiments = createExperiments({ db, settings, publisher, assets, now });

  const jobs = new Map();
  const state = { lastTick: 0, syncing: false, followerTried: 0 };
  /** Pull the account's existing posts so they show up here too. Never throws; the result is recorded for the UI. */
  const syncInstagram = async ({ full = false } = {}) => {
    const meta = getMeta();
    if (!meta) throw new UserError('Connect an Instagram account first.');
    if (state.syncing) return null;
    state.syncing = true;
    try { const r = await syncMedia({ db, meta, now, full }); settings.set('ig_synced_at', now()); if (full && r.complete) settings.set('ig_full_at', now()); return r; }
    finally { state.syncing = false; }
  };

  const publicServer = createPublicServer({ db, webhook: () => autoreply.webhook(), now });

  // ---------- admin server ----------
  const router = createRouter();
  const ctx = { db, settings, profiles, onSwitchProfile, syncInstagram, snapshotFollowers, secrets, assets, dirs, tunnel, publisher, preflight, experiments, autoreply, getMeta, getReplyMeta, media, jobs, state, now, publicPort, adminPort, mockMetaUrl, fetchImpl, metaOpts, startedAt };
  registerRoutes(router, ctx);

  const adminServer = http.createServer(async (req, res) => {
    try {
      if (!HOST_RE.test(req.headers.host || '')) throw new HttpError(403, 'Forbidden host');
      const url = new URL(req.url, 'http://x');
      const cookieOk = (req.headers.cookie || '').split(/;\s*/).includes(`iz=${sessionToken}`);

      if (!url.pathname.startsWith('/api/')) {
        if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Method not allowed');
        const html = url.pathname === '/' || url.pathname === '/index.html';
        if (html && !cookieOk) {
          if (url.searchParams.get('k') !== launchKey) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Open Instazap from its shortcut (launch\\Instazap.cmd). This address needs the launch key.'); return; }
          res.setHeader('Set-Cookie', `iz=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`);
        }
        if (!serveStatic(req, res, webRoot, url.pathname, { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob: https://*.fbcdn.net https://*.cdninstagram.com; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })) throw new HttpError(404, 'Not found');
        return;
      }
      if (!cookieOk) throw new HttpError(401, 'Session expired. Reload the page.');
      if (!['GET', 'HEAD'].includes(req.method)) {
        const origin = req.headers.origin;
        if (req.headers['x-instazap'] !== '1' || (origin && new URL(origin).host !== req.headers.host)) throw new HttpError(403, 'Cross-site request blocked');
      }
      const m = router.match(req.method === 'HEAD' ? 'GET' : req.method, url.pathname);
      if (!m) throw new HttpError(404, 'Unknown endpoint');
      const out = await m.handler({ req, res, url, params: m.params });
      if (out !== undefined && !res.headersSent) sendJson(res, 200, out);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      const map = e instanceof HttpError ? [e.status, e.code]
        : e instanceof ConfirmationRequired ? [409, e.code]
          : e instanceof UserError || e?.userFacing ? [400, e.kind]
            : e instanceof MetaError ? [502, e.kind]
              : [500, 'internal'];
      if (map[0] === 500) log('error', e);
      sendJson(res, map[0], { error: { message: e instanceof MetaError ? explain(e) : map[0] === 500 ? 'Internal error (see the app log).' : redact(e.message), code: map[1] } });
    }
  });

  let timer = null;
  const SYNC_EVERY_MS = 6 * 3600e3;
  /** One follower-count reading, at most every `minGapMs`; a failed attempt is not retried for 10 minutes so a bad token does not hit Instagram every tick. */
  async function snapshotFollowers({ minGapMs = SYNC_EVERY_MS } = {}) {
    const meta = getMeta();
    if (!meta || now() - state.followerTried < 600e3 || now() - (db.prepare('SELECT MAX(ts) t FROM follower_log').get().t || 0) < minGapMs) return;
    state.followerTried = now();
    const r = await meta.followers();
    if (r.profile_picture_url) settings.set('ig_picture', r.profile_picture_url); // Instagram's picture links expire after a few days
    if (Number.isInteger(r.followers_count)) db.prepare('INSERT OR REPLACE INTO follower_log(ts,followers) VALUES(?,?)').run(now(), r.followers_count);
  }
  const tick = () => {
    state.lastTick = now();
    settings.set('scheduler_heartbeat', now()); // lets the CLI see that something is going to publish
    snapshotFollowers().catch((e) => log('error', 'follower count failed', e));
    experiments.collect(getMeta()).catch((e) => log('error', 'experiment numbers failed', e));
    try { publisher.tick(); db.prepare('DELETE FROM media_links WHERE revoked=1 OR expires_at<?').run(now()); } catch (e) { log('error', 'tick failed', e); }
    // The first sync, and one a day after that, walk the whole account: Instagram's picture links expire, so older posts need refreshing too.
    if (getMeta() && now() - (settings.get('ig_synced_at') || 0) > SYNC_EVERY_MS) syncInstagram({ full: now() - (settings.get('ig_full_at') || 0) > 24 * 3600e3 }).catch((e) => { settings.set('ig_synced_at', now()); log('error', 'instagram sync failed', e); });
  };

  return {
    ctx, db, settings, secrets, profiles, publisher, preflight, experiments, tunnel, autoreply, adminServer, publicServer, sessionToken, launchKey, tick,
    async start({ host = '127.0.0.1' } = {}) {
      await new Promise((resolve, reject) => { adminServer.once('error', reject); adminServer.listen(adminPort, host, resolve); });
      await new Promise((resolve, reject) => { publicServer.once('error', reject); publicServer.listen(publicPort, '127.0.0.1', resolve); });
      publisher.recover();
      snapshotFollowers({ minGapMs: 0 }).catch((e) => log('error', 'follower count failed', e)); // also renews an expired picture link
      tick();
      timer = setInterval(tick, tickMs);
      if (settings.get('autostart_tunnel')) tunnel.start().catch(() => {});
      return { adminPort: adminServer.address().port, publicPort: publicServer.address().port };
    },
    async stop() {
      clearInterval(timer);
      await tunnel.stop();
      await Promise.all([adminServer, publicServer].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); })));
      await publisher.idle();
      db.close();
    },
  };
}

