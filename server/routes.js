// Admin API. Secrets never appear in any response: connection views expose only non-secret facts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { view as assetView, MAX_UPLOAD_BYTES } from './assets.js';
import { HttpError, readJson } from './http.js';
import { COMPARE } from './experiments.js';
import { METRICS, PERMISSION_HELP, readInsights, refreshInsights } from './insights.js';
import { createMeta, detectAuthHost, explain, MetaError } from './meta.js';
import { UserError, WAIT_STEP } from './publisher.js';
import { sendFile } from './public.js';
import { log, redact } from './redact.js';
import { distribute, fromLocalInput, isValidTimezone, toLocalInput } from './tz.js';
import { typeLabel } from './igsync.js';

const PUBLISH_PERMS = [['instagram_basic', 'instagram_business_basic'], ['instagram_content_publish', 'instagram_business_content_publish']];
const OPTIONAL_PERMS = [
  ['instagram_manage_insights', 'instagram_business_manage_insights', 'Analytics'],
  ['instagram_manage_comments', 'instagram_business_manage_comments', 'Auto-reply'],
  ['instagram_manage_messages', 'instagram_business_manage_messages', 'Auto-DM'],
];
const TRIAL_QUOTA_NOTE = 'Meta caps Trial Reels separately from the limit above and does not say how many. This counts the Trial Reels Instazap published.';

const SETTING_RULES = {
  timezone: (v) => isValidTimezone(v) || 'Unknown timezone',
  api_version: (v) => /^v\d{2}\.\d$/.test(v) || 'Use a version like v27.0',
  default_trial: (v) => typeof v === 'boolean',
  default_graduation: (v) => ['MANUAL', 'SS_PERFORMANCE'].includes(v),
  default_share_to_feed: (v) => typeof v === 'boolean',
  missed_policy: (v) => ['publish_late', 'fail'].includes(v),
  missed_grace_min: (v) => Number.isInteger(v) && v >= 0 && v <= 1440,
  bulk_delay_min: (v) => Number.isInteger(v) && v >= 1 && v <= 1440,
  auto_convert: (v) => typeof v === 'boolean',
  convert_max_width: (v) => [720, 1080, 1440, 1920].includes(v),
  convert_quality: (v) => ['high', 'balanced', 'small'].includes(v),
  convert_hwaccel: (v) => ['auto', 'nvenc', 'cpu'].includes(v),
  tunnel_provider: (v) => ['cloudflared', 'ngrok', 'manual'].includes(v),
  public_base_url: (v) => {
    if (v === '') return true;
    let u; try { u = new URL(v); } catch { return 'Must be an https:// URL'; }
    const priv = /^(localhost|\[.*\]|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/i.test(u.hostname) || !u.hostname.includes('.');
    if (typeof v !== 'string' || u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/' || priv) return 'Must be a public https:// address without a path, login or query';
    return true;
  },
  autostart_tunnel: (v) => typeof v === 'boolean',
  cloudflare_tunnel_name: (v) => v === '' || /^\w[\w.-]{0,63}$/.test(v) || 'Use the tunnel\'s name: letters, numbers, dots and dashes', // it becomes a program argument
  analytics_limit_enabled: (v) => typeof v === 'boolean',
  analytics_limit: (v) => Number.isInteger(v) && v >= 1 && v <= 1000,
  autoreply_enabled: (v) => typeof v === 'boolean',
  autoreply_max_per_hour: (v) => Number.isInteger(v) && v >= 1 && v <= 500,
  theme: (v) => ['dark', 'light'].includes(v),
};

export function registerRoutes(r, ctx) {
  const { db, settings, secrets, assets, publisher, tunnel, autoreply, getMeta, jobs, now, preflight, experiments } = ctx;
  const tz = () => settings.get('timezone');

  // ---------- views ----------
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  function postView(p, detail = false) {
    const a = p.asset_id ? assets.get(p.asset_id) : null;
    const camp = db.prepare('SELECT id FROM campaigns WHERE post_id=?').get(p.id);
    // The cover chosen for Instagram is also the picture shown everywhere in the app.
    const cover = p.cover_asset_id ? assets.get(p.cover_asset_id) : null;
    const v = {
      id: p.id, status: p.status, kind: p.kind, caption: p.caption, graduation: p.graduation, shareToFeed: !!p.share_to_feed,
      scheduledAt: p.scheduled_at, scheduledLocal: p.scheduled_at ? toLocalInput(p.scheduled_at, tz()) : null,
      publishedAt: p.published_at, mediaId: p.media_id, permalink: p.permalink, containerId: p.container_id,
      step: p.step, progress: p.progress, error: parse(p.error), verifyOnly: !!p.verify_only, waitingUntil: p.status === 'scheduled' && p.next_check_at && p.step === WAIT_STEP ? p.next_check_at : null,
      asset: assetView(a), coverAssetId: p.cover_asset_id, thumbAssetId: cover?.thumb ? cover.id : a?.thumb ? a.id : null, batchId: p.batch_id, campaignId: camp?.id || null,
      requestedTrial: p.kind === 'trial', experiment: experiments.ofPost(p.id), removedOnInstagram: !!(p.media_id && isGone.get(p.media_id)),
      // Meta documents no field that reveals trial status, so this can never be "confirmed".
      verifiedTrial: p.kind === 'trial' ? 'unverifiable' : null,
      createdAt: p.created_at, updatedAt: p.updated_at,
    };
    if (detail) {
      v.events = db.prepare('SELECT ts,status,message FROM post_events WHERE post_id=? ORDER BY id').all(p.id);
      v.apiLog = parse(p.api_log) || [];
      v.snapshot = parse(p.api_snapshot);
    }
    return v;
  }
  const isGone = db.prepare('SELECT 1 FROM ig_gone WHERE media_id=?');
  /** A post that exists on Instagram but was not made here. Read-only. */
  const igView = (r) => ({
    id: `ig:${r.id}`, source: 'instagram', status: 'published', kind: 'instagram', typeLabel: typeLabel(r), caption: r.caption, mediaId: r.id,
    permalink: r.permalink, publishedAt: r.posted_at, createdAt: r.posted_at, thumbUrl: /^https:\/\//.test(r.thumb_url || '') ? r.thumb_url : null,
    requestedTrial: false, asset: null, thumbAssetId: null, error: null,
  });
  const NOT_OURS = 'id NOT IN (SELECT media_id FROM posts WHERE media_id IS NOT NULL)';
  const must = (id) => { const p = publisher.get(id); if (!p) throw new HttpError(404, 'Post not found'); return p; };

  // ---------- connection ----------
  const connection = () => {
    const connected = !!(secrets.get('publish_token') && settings.get('ig_user_id'));
    return {
      connected, hasToken: !!secrets.get('publish_token'), username: settings.get('ig_username'), igUserId: settings.get('ig_user_id'),
      picture: settings.get('ig_picture'), version: settings.get('api_version'), host: settings.get('api_host'),
      tokenInfo: settings.get('token_info'), storage: secrets.backend === 'dpapi' ? 'Windows DPAPI (this Windows user only)' : 'AES-256-GCM key file',
    };
  };
  const has = (scopes, [fb, ig]) => scopes.includes(fb) || scopes.includes(ig);

  /** Authenticate, discover accounts, check quota access and permissions. Writes nothing. */
  async function testConnection({ token, version, host, igUserId }) {
    if (version != null && SETTING_RULES.api_version(version) !== true) throw new UserError('Use an API version like v27.0');
    if (igUserId != null && igUserId !== '' && !/^\d{5,25}$/.test(String(igUserId))) throw new UserError('The Instagram User ID is numeric.');
    const steps = [];
    const step = (name, ok, detail) => steps.push({ name, ok, detail });
    // Testing the saved token means testing the saved account: some tokens cannot list their accounts, and its ID was typed by hand.
    if (!token) igUserId = igUserId || settings.get('ig_user_id') || undefined;
    token = token || secrets.get('publish_token');
    if (!token) throw new UserError('Paste an access token first.');
    version = version || settings.get('api_version');
    host = host || detectAuthHost(token);
    const meta = createMeta({ token, version, host, igUserId: null }, ctx.metaOpts());
    step('Authentication method', true, host === 'graph.instagram.com' ? 'Instagram Login token (graph.instagram.com)' : 'Facebook / Unified Login token (graph.facebook.com)');

    let info = null;
    try {
      const d = (await meta.debugToken()).data || {};
      info = { valid: d.is_valid !== false, type: d.type || null, expiresAt: d.expires_at || 0, dataAccessExpiresAt: d.data_access_expires_at || 0, scopes: d.scopes || [], targetIds: (d.granular_scopes || []).flatMap((g) => g.target_ids || []), checkedAt: now() };
      step('Token inspection', info.valid, info.valid ? `${info.type || 'token'} · ${info.expiresAt ? `expires ${new Date(info.expiresAt * 1000).toISOString().slice(0, 10)}` : 'does not expire'}` : 'Meta reports this token as invalid');
      if (!info.valid) return { ok: false, steps, accounts: [], selected: null, info };
    } catch (e) {
      if (e instanceof MetaError && e.kind === 'auth') { step('Token inspection', false, explain(e)); return { ok: false, steps, accounts: [], selected: null, info: null }; }
      if (e instanceof MetaError && ['transient', 'rate_limit', 'network'].includes(e.kind)) { step('Token inspection', false, explain(e)); return { ok: false, steps, accounts: [], selected: null, info: null }; }
      step('Token inspection', true, 'Not available for this token type; permissions will be verified through the endpoints themselves');
    }

    const ids = new Set([igUserId, ...(info?.targetIds || [])].filter(Boolean));
    if (!ids.size) {
      try { for (const pg of (await meta.pageAccounts()).data || []) if (pg.instagram_business_account?.id) ids.add(pg.instagram_business_account.id); } catch { /* optional */ }
    }
    try { const me = await meta.account('me'); if (me.username) ids.add(me.id); } catch { /* not an IG-user token */ }

    const accounts = [];
    for (const id of [...ids].slice(0, 12)) {
      try { const a = await meta.account(id); accounts.push({ id: a.id, username: a.username, name: a.name, picture: a.profile_picture_url || '' }); }
      catch (e) { if (id === igUserId) { step('Instagram account', false, explain(e)); return { ok: false, steps, accounts, selected: null, info }; } }
    }
    if (!accounts.length) {
      step('Instagram account', false, 'No Instagram account could be discovered from this token. Enter the Instagram User ID manually.');
      return { ok: false, steps, accounts, selected: null, info };
    }
    const selected = accounts.find((a) => a.id === igUserId) || (accounts.length === 1 ? accounts[0] : null);
    step('Instagram account', true, selected ? `@${selected.username} (${selected.id})` : `${accounts.length} accounts available: choose one`);
    if (!selected) return { ok: false, needsSelection: true, steps, accounts, selected: null, info };

    const bound = createMeta({ token, version, host, igUserId: selected.id }, ctx.metaOpts());
    let quota = null;
    try { quota = await bound.quota(); step('Publishing quota access', true, `${quota.used} of ${quota.total} used in the last ${Math.round((quota.windowSec || 86400) / 3600)}h`); }
    catch (e) { step('Publishing quota access', false, explain(e)); }

    const scopes = info?.scopes || [];
    const permissions = info
      ? [...PUBLISH_PERMS.map((p) => ({ name: p[0], purpose: 'Publishing', state: has(scopes, p) ? 'granted' : 'missing' })), ...OPTIONAL_PERMS.map((p) => ({ name: p[0], purpose: p[2], state: has(scopes, p) ? 'granted' : 'missing', optional: true }))]
      : [{ name: 'instagram_content_publish', purpose: 'Publishing', state: quota ? 'granted' : 'unknown' }];
    const missing = permissions.filter((p) => !p.optional && p.state === 'missing');
    step('Publishing permissions', !missing.length, missing.length ? `Missing: ${missing.map((m) => m.name).join(', ')}` : info ? 'instagram_basic and instagram_content_publish are granted' : 'Inferred from quota access (token inspection unavailable)');
    return { ok: !!quota && !missing.length, steps, accounts, selected, quota, permissions, info, host, version };
  }

  r.get('/api/connection', () => connection());
  r.post('/api/connection/test', async ({ req }) => testConnection(await readJson(req)));
  r.post('/api/connection/save', async ({ req }) => {
    const body = await readJson(req);
    const res = await testConnection(body);
    if (!res.ok || !res.selected) throw new UserError(`Connection not saved: ${res.steps.filter((s) => !s.ok).map((s) => s.detail).join(' · ') || 'select an account first'}`);
    const token = body.token || secrets.get('publish_token');
    secrets.set('publish_token', token);
    settings.set('api_version', res.version);
    settings.set('api_host', res.host);
    settings.set('ig_user_id', res.selected.id);
    settings.set('ig_username', res.selected.username || '');
    settings.set('ig_picture', res.selected.picture || '');
    settings.set('token_info', res.info ? { ...res.info, targetIds: undefined } : null);
    ctx.profiles.rename(ctx.profiles.activeId(), `@${res.selected.username || res.selected.id}`);
    ctx.syncInstagram({ full: true }).catch((e) => log('error', 'instagram sync failed', e)); // bring in the posts that already exist
    return { ...connection(), test: res };
  });
  r.post('/api/connection/disconnect', () => {
    secrets.delete('publish_token');
    for (const k of ['ig_user_id', 'ig_username', 'ig_picture', 'token_info', 'ig_synced_at', 'ig_full_at']) settings.reset(k);
    db.exec('DELETE FROM ig_media; DELETE FROM ig_gone; DELETE FROM follower_log;'); // they belong to the account that was just disconnected
    return connection();
  });

  // ---------- quota / overview ----------
  let quotaCache = { at: 0, value: null };
  async function quota(force) {
    if (!force && now() - quotaCache.at < 20000 && quotaCache.value) return quotaCache.value;
    const upcoming = db.prepare("SELECT COUNT(*) c FROM posts WHERE status='scheduled'").get().c;
    const last24h = db.prepare("SELECT published_at t FROM posts WHERE kind='trial' AND published_at > ? ORDER BY published_at").all(now() - 86400e3).map((x) => x.t);
    const base = { trial: { count24h: last24h.length, freesAt: last24h[0] ? last24h[0] + 86400e3 : null, capObserved: preflight.learnedCap() || null, note: TRIAL_QUOTA_NOTE }, upcoming, fetchedAt: now() };
    const meta = getMeta();
    let value;
    if (!meta) value = { ...base, error: 'Not connected' };
    else try { value = { ...base, general: await meta.quota() }; } catch (e) { value = { ...base, error: explain(e) }; }
    quotaCache = { at: now(), value };
    return value;
  }
  r.get('/api/quota', ({ url }) => quota(url.searchParams.get('refresh') === '1'));

  r.get('/api/overview', async () => {
    const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) c FROM posts GROUP BY status').all().map((x) => [x.status, x.c]));
    const next = db.prepare("SELECT * FROM posts WHERE status='scheduled' ORDER BY scheduled_at LIMIT 5").all().map((p) => postView(p));
    const active = db.prepare("SELECT * FROM posts WHERE status IN ('validating','converting','preparing_upload','uploading','processing','ready_to_publish','publishing') ORDER BY updated_at DESC").all().map((p) => postView(p));
    const recent = db.prepare("SELECT * FROM posts WHERE status IN ('published','failed') ORDER BY updated_at DESC LIMIT 5").all().map((p) => postView(p));
    return {
      connection: connection(), imported: db.prepare('SELECT COUNT(*) c FROM ig_media').get().c, dataDir: ctx.profiles.rootDir, counts, next, active, recent, quota: await quota(false), timezone: tz(),
      liveConfirmed: !!settings.get('live_confirmed_at'), trialVerify: settings.get('trial_verify'),
      tunnel: { ...tunnel.state, lines: undefined }, tools: toolInfo(), schedulerLastTick: ctx.state.lastTick,
      autoreplyEnabled: autoreply.enabled(), webhookStale: webhookStale(), startedAt: ctx.startedAt, theme: settings.get('theme'),
    };
  });

  // ---------- settings ----------
  const publicSettings = () => { const s = settings.all(); for (const k of ['ig_user_id', 'ig_username', 'ig_picture', 'token_info', 'autoreply_ig_user_id', 'autoreply_api_version', 'api_host', 'live_confirmed_at', 'ig_synced_at', 'ig_full_at', 'scheduler_heartbeat', 'trial_cap_observed', 'trial_cap_at']) delete s[k]; return s; };
  r.get('/api/settings', () => ({ settings: publicSettings(), liveConfirmedAt: settings.get('live_confirmed_at') }));
  r.put('/api/settings', async ({ req }) => {
    const body = await readJson(req);
    for (const [k, v] of Object.entries(body)) {
      const rule = Object.hasOwn(SETTING_RULES, k) ? SETTING_RULES[k] : null;
      if (!rule) throw new HttpError(400, `Setting "${k}" cannot be changed here`);
      const ok = rule(v);
      if (ok !== true) throw new UserError(typeof ok === 'string' ? ok : `Invalid value for ${k}`);
    }
    const tunnelWas = () => ['tunnel_provider', 'public_base_url', 'cloudflare_tunnel_name'].map((k) => settings.get(k)).join('\n');
    const before = tunnelWas();
    for (const [k, v] of Object.entries(body)) settings.set(k, k === 'public_base_url' ? v.replace(/\/+$/, '') : v);
    // a tunnel that is up or still starting belongs to the old choice; the next Start or publish opens the new one
    if (tunnelWas() !== before) await tunnel.stop();
    return { settings: publicSettings() };
  });

  // ---------- tools & tunnel ----------
  function toolInfo() {
    const t = ctx.media.toolStatus();
    return { ffmpeg: !!t.ffmpeg, ffprobe: !!t.ffprobe, cloudflared: !!t.cloudflared, ngrok: !!t.ngrok, platform: process.platform };
  }
  r.get('/api/tools', async () => ({ ...toolInfo(), nvenc: await ctx.media.nvencAvailable() }));
  const newJob = (title) => {
    const job = { id: crypto.randomUUID(), title, status: 'running', progress: 0, log: [], result: null, error: null };
    jobs.set(job.id, job);
    if (jobs.size > 50) jobs.delete(jobs.keys().next().value);
    return job;
  };
  r.post('/api/tools/install', async ({ req }) => {
    const { name } = await readJson(req);
    const id = { ffmpeg: 'Gyan.FFmpeg', cloudflared: 'Cloudflare.cloudflared' }[name];
    if (!id) throw new HttpError(400, 'Unknown tool');
    if (process.platform !== 'win32') throw new UserError('Automatic install is only available on Windows (winget).');
    const job = newJob(`Install ${name}`);
    ctx.media.wingetInstall(id, (l) => { job.log.push(redact(l)); if (job.log.length > 60) job.log.shift(); }).then((code) => { job.status = code === 0 || ctx.media.findBin(name) ? 'done' : 'failed'; job.progress = 1; if (job.status === 'failed') job.error = `winget exited with ${code}`; });
    return { jobId: job.id };
  });
  r.get('/api/jobs/:id', ({ params }) => jobs.get(params.id) || (() => { throw new HttpError(404, 'Unknown job'); })());
  r.get('/api/tunnel', () => ({ ...tunnel.state, webhookUrl: tunnel.state.url ? `${tunnel.state.url}/webhook` : null }));
  r.post('/api/tunnel/start', async () => { await tunnel.start(); return { ...tunnel.state }; });
  r.post('/api/tunnel/stop', async () => { await tunnel.stop(); return { ...tunnel.state }; });

  // ---------- assets ----------
  r.post('/api/assets', async ({ req, url }) => {
    const kind = url.searchParams.get('kind') === 'image' ? 'image' : 'video';
    let name;
    try { name = path.basename(decodeURIComponent(String(req.headers['x-filename'] || 'upload'))); } catch { throw new UserError('Invalid file name.'); }
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_UPLOAD_BYTES) throw new HttpError(413, 'File is too large (4 GB maximum)');
    const target = assets.uploadTarget(name);
    const okExt = kind === 'video' ? ctx.media.VIDEO_EXT : ctx.media.IMAGE_EXT;
    if (!okExt.has(path.extname(name).toLowerCase())) throw new UserError(`Unsupported ${kind} type "${path.extname(name) || 'none'}". Allowed: ${[...okExt].join(', ')}`);
    let n = 0;
    const out = fs.createWriteStream(target, { flags: 'wx', mode: 0o600 });
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (c) => { n += c.length; if (n > MAX_UPLOAD_BYTES) { req.destroy(); reject(new HttpError(413, 'File is too large')); } });
        req.on('error', reject); req.on('aborted', () => reject(new HttpError(499, 'Upload aborted')));
        out.on('error', reject); out.on('finish', resolve);
        req.pipe(out);
      });
      const a = await assets.ingest(target, name, kind);
      return withValidation(a);
    } catch (e) {
      out.destroy(); fs.rmSync(target, { force: true });
      if (e instanceof HttpError || e instanceof UserError) throw e;
      log('error', 'ingest failed', e);
      throw new UserError(kind === 'video' ? 'This file could not be read as a video.' : 'This file could not be read as an image.');
    }
  });
  function withValidation(a) {
    const v = assetView(a);
    if (a.kind === 'video') v.validation = ctx.media.validateReel(v.probe, ctx.media.mp4Layout(a.path));
    return v;
  }
  const asset = (id) => assets.get(id) || (() => { throw new HttpError(404, 'Asset not found'); })();
  r.get('/api/assets/:id', ({ params }) => withValidation(asset(params.id)));
  r.get('/api/assets/:id/video', ({ req, res, params }) => { const a = asset(params.id); sendFile(req, res, a.path, a.path.endsWith('.mov') ? 'video/quicktime' : 'video/mp4'); });
  r.get('/api/assets/:id/thumb', ({ req, res, params }) => { const a = asset(params.id); if (!a.thumb) throw new HttpError(404, 'No thumbnail'); sendFile(req, res, a.thumb, 'image/jpeg'); });
  r.post('/api/assets/:id/convert', async ({ req, params }) => {
    const a = asset(params.id);
    const { mode } = await readJson(req);
    const info = JSON.parse(a.probe);
    const validation = ctx.media.validateReel(info, ctx.media.mp4Layout(a.path));
    const m = mode || (validation.needs === 'none' ? 'transcode' : validation.needs);
    const job = newJob(`Convert ${a.name}`);
    const out = path.join(ctx.dirs.converted, `${crypto.randomUUID()}.mp4`);
    ctx.media.convert({ input: a.path, output: out, mode: m, info, settings: settings.all() }, (f) => { job.progress = f; })
      .then(async ({ encoder }) => {
        const na = await assets.ingest(out, `${path.parse(a.name).name}.converted.mp4`, 'video');
        job.result = { asset: withValidation(na), encoder, mode: m }; job.status = 'done';
      })
      .catch((e) => { job.status = 'failed'; job.error = redact(e.message); fs.rmSync(out, { force: true }); });
    return { jobId: job.id };
  });

  // ---------- posts ----------
  const FILTERS = {
    all: '1=1', instagram: '0', trial: "kind='trial'", reel: "kind='reel'", scheduled: "status='scheduled'", published: "status='published'", failed: "status='failed'", draft: "status='draft'",
    active: "status NOT IN ('draft','published','failed','canceled','scheduled')",
    work: "status NOT IN ('published','canceled','scheduled')",
  };
  r.get('/api/posts', ({ url }) => {
    const fk = url.searchParams.get('filter') || 'all';
    const f = Object.hasOwn(FILTERS, fk) ? FILTERS[fk] : null;
    if (!f) throw new HttpError(400, 'Unknown filter');
    const q = url.searchParams.get('q');
    const rows = db.prepare(`SELECT * FROM posts WHERE ${f} ${q ? 'AND caption LIKE ?' : ''} ORDER BY COALESCE(published_at, scheduled_at, created_at) DESC LIMIT 1000`).all(...(q ? [`%${q}%`] : []));
    const posts = rows.map((p) => postView(p));
    if (['all', 'published', 'instagram'].includes(fk)) {
      const imported = db.prepare(`SELECT * FROM ig_media WHERE ${NOT_OURS} ${q ? 'AND caption LIKE ?' : ''} ORDER BY posted_at DESC LIMIT 1000`).all(...(q ? [`%${q}%`] : [])).map(igView);
      posts.push(...imported);
      posts.sort((a, b) => (b.publishedAt || b.scheduledAt || b.createdAt || 0) - (a.publishedAt || a.scheduledAt || a.createdAt || 0));
    }
    if (fk === 'instagram') return { posts: posts.filter((p) => p.source === 'instagram'), timezone: tz(), syncedAt: settings.get('ig_synced_at') };
    return { posts: posts.slice(0, 1000), timezone: tz(), syncedAt: settings.get('ig_synced_at') };
  });
  r.post('/api/instagram/sync', async () => {
    const res = await ctx.syncInstagram({ full: true });
    return { ...(res || { count: 0, complete: false, busy: true }), gone: db.prepare('SELECT COUNT(*) c FROM ig_gone').get().c, syncedAt: settings.get('ig_synced_at'), total: db.prepare('SELECT COUNT(*) c FROM ig_media').get().c };
  });
  r.post('/api/posts', async ({ req }) => ({ post: postView(publisher.createDraft(await readJson(req))) }));
  r.get('/api/posts/:id', ({ params }) => ({ post: postView(must(params.id), true) }));
  r.patch('/api/posts/:id', async ({ req, params }) => {
    const body = await readJson(req);
    if (body.scheduledLocal) body.scheduled_at = fromLocalInput(body.scheduledLocal, tz());
    const f = {};
    for (const [k, to] of [['caption', 'caption'], ['kind', 'kind'], ['graduation', 'graduation'], ['shareToFeed', 'share_to_feed'], ['assetId', 'asset_id'], ['coverAssetId', 'cover_asset_id'], ['scheduled_at', 'scheduled_at']]) if (k in body) f[to] = body[k];
    const before = must(params.id);
    const p = publisher.edit(params.id, f);
    let report = null;
    if (before.status === 'scheduled' && 'scheduled_at' in f) report = (await scheduleChecked(p.id, f.scheduled_at, body.confirm)).preflight; // moving a schedule keeps it scheduled
    return { post: postView(publisher.get(params.id)), preflight: report };
  });
  r.delete('/api/posts/:id', ({ params }) => {
    if (experiments.ofPost(params.id)) throw new UserError('This post is a variation of an experiment. Delete the experiment instead.');
    publisher.remove(params.id);
    return { ok: true };
  });
  /** Preflight first (it refuses what can never work and reports what might not), then the real schedule. */
  async function scheduleChecked(id, at, confirm, ttl = 0) {
    must(id);
    const report = await preflight.run(id, { phase: 'schedule', at, ttl });
    if (!report.ok) throw new UserError(preflight.summarize(report), report.blocking[0].kind || 'preflight');
    return { post: publisher.schedule(id, at, { confirm }), preflight: report };
  }
  r.get('/api/preflight', async ({ url }) => {
    const id = url.searchParams.get('post');
    if (id) must(id);
    const local = url.searchParams.get('local');
    let at = null;
    if (local) try { at = fromLocalInput(local, tz()); } catch (e) { throw new UserError(e.message); }
    // The Overview polls this; without a post, reuse a recent answer so it does not ask Meta every few seconds. A post's own check (Run checks) is fresh.
    return preflight.run(id || null, { phase: 'schedule', at, ttl: id ? 0 : 300e3 });
  });
  const action = (name, fn) => r.post(`/api/posts/:id/${name}`, async ({ req, params }) => ({ post: postView(await fn(params.id, await readJson(req))) }));
  action('publish', (id, b) => publisher.publishNow(id, { confirm: b.confirm }));
  r.post('/api/posts/:id/schedule', async ({ req, params }) => {
    const b = await readJson(req);
    const out = await scheduleChecked(params.id, b.at ?? fromLocalInput(b.local, tz()), b.confirm);
    return { post: postView(out.post), preflight: out.preflight };
  });
  action('verify', (id) => publisher.verifyUpload(id));
  action('cancel', (id) => publisher.cancel(id));
  action('draft', (id) => publisher.toDraft(id));
  action('duplicate', (id) => publisher.duplicate(id));
  action('retry', (id) => publisher.retry(id));
  action('mark-published', async (id, b) => { await publisher.markPublished(id, b.mediaId); return publisher.get(id); });

  r.post('/api/posts/bulk', async ({ req }) => {
    const { ids, patch } = await readJson(req);
    if (!Array.isArray(ids) || ids.length > 500) throw new HttpError(400, 'Give a list of post ids');
    const f = {};
    for (const [k, to] of [['caption', 'caption'], ['kind', 'kind'], ['graduation', 'graduation'], ['shareToFeed', 'share_to_feed'], ['coverAssetId', 'cover_asset_id']]) if (patch && k in patch) f[to] = patch[k];
    const results = ids.map((id) => { try { publisher.edit(id, f); return { id, ok: true }; } catch (e) { return { id, ok: false, error: e.message }; } });
    return { results };
  });
  r.post('/api/posts/bulk-schedule', async ({ req }) => {
    const { ids, startDate, times, intervalMin, confirm, startNow } = await readJson(req);
    if (!Array.isArray(ids) || !ids.length) throw new UserError('Select at least one post.');
    const gap = (intervalMin || settings.get('bulk_delay_min')) * 60000;
    const slots = startNow ? ids.map((_, i) => now() + 90000 + i * gap) : distribute({ count: ids.length, startDate, times: times?.length ? times : ['09:00'], intervalMin: intervalMin || undefined, tz: tz(), now: now() });
    const total = settings.get('ig_user_id') ? (await quota(false)).general?.total : null;
    const warnings = [];
    if (total) for (let i = 0; i < slots.length; i++) if (slots.filter((s) => s >= slots[i] && s < slots[i] + 86400e3).length > total) { warnings.push(`More than ${total} posts fall in one 24-hour window; Instagram's API limit would be exceeded.`); break; }
    const results = [];
    for (let i = 0; i < ids.length; i++) {
      try { const { preflight: rep } = await scheduleChecked(ids[i], slots[i], confirm, 60e3); results.push({ id: ids[i], ok: true, at: slots[i], local: toLocalInput(slots[i], tz()), warnings: rep.warnings.map((w) => `${w.label}: ${w.detail}`) }); }
      catch (e) { if (e.code === 'CONFIRMATION_REQUIRED') throw e; results.push({ id: ids[i], ok: false, error: e.message }); }
    }
    return { results, warnings };
  });

  // ---------- experiments (A/B) ----------
  const exView = (e) => ({ ...e, scheduledLocal: e.scheduledAt ? toLocalInput(e.scheduledAt, tz()) : null, variants: e.variants.map((v) => ({ ...v, post: postView(publisher.get(v.postId)) })) });
  const compare = Object.fromEntries(Object.entries(COMPARE).map(([k, c]) => [k, c.label]));
  r.get('/api/experiments', () => ({ experiments: experiments.list().map(exView), timezone: tz(), compare }));
  r.post('/api/experiments', async ({ req }) => ({ experiment: exView(experiments.create(await readJson(req))) }));
  r.get('/api/experiments/:id', ({ params }) => ({ experiment: exView(experiments.get(params.id)), timezone: tz(), compare }));
  r.patch('/api/experiments/:id', async ({ req, params }) => ({ experiment: exView(experiments.edit(params.id, await readJson(req))) }));
  r.delete('/api/experiments/:id', ({ params }) => { experiments.remove(params.id); return { ok: true }; });
  r.post('/api/experiments/:id/cancel', ({ params }) => ({ experiment: exView(experiments.cancel(params.id)) }));
  r.post('/api/experiments/:id/schedule', async ({ req, params }) => {
    const b = await readJson(req);
    const at = b.at ?? fromLocalInput(b.local, tz());
    const ex = experiments.get(params.id);
    const checks = [];
    for (const [i, v] of ex.variants.entries()) {
      if (!['draft', 'scheduled', 'failed', 'canceled'].includes(v.status)) continue;
      const rep = await preflight.run(v.postId, { phase: 'schedule', at: at + i * ex.staggerMin * 60e3, ttl: 60e3 });
      if (!rep.ok) throw new UserError(`Variation ${v.label}: ${preflight.summarize(rep)}`, rep.blocking[0].kind || 'preflight');
      checks.push({ label: v.label, warnings: rep.warnings.map((w) => `${w.label}: ${w.detail}`) });
    }
    const done = experiments.schedule(params.id, at, { confirm: b.confirm });
    return { experiment: exView(done), preflight: checks };
  });
  /** Take any checkpoint numbers that are due right now instead of waiting for the next background pass. */
  r.post('/api/experiments/:id/refresh', async ({ params }) => {
    experiments.row(params.id);
    const meta = getMeta();
    if (!meta) throw new UserError('Connect an Instagram account first.');
    const { taken } = await experiments.collect(meta, { experimentId: params.id, force: true });
    return { taken, experiment: exView(experiments.get(params.id)) };
  });

  // ---------- analytics ----------
  /** Reels on the account: published from here, plus the ones that already existed. Newest first. */
  const reelRows = (limit) => [
    ...db.prepare("SELECT * FROM posts WHERE status='published' AND media_id IS NOT NULL AND media_id NOT IN (SELECT media_id FROM ig_gone) ORDER BY published_at DESC LIMIT ?").all(limit).map((p) => postView(p)),
    ...db.prepare(`SELECT * FROM ig_media WHERE product_type='REELS' AND ${NOT_OURS} ORDER BY posted_at DESC LIMIT ?`).all(limit).map(igView),
  ].sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)).slice(0, limit);
  // The refresh runs here on the server, one Reel at a time, so it carries on when the page is closed or another page is open.
  const job = ctx.state.insights = { running: false, total: 0, done: 0, startedAt: null, finishedAt: null, permissionDenied: false, error: null };
  const HALT_TEXT = { auth: 'The access token is invalid or expired. Replace it in Settings.', rate_limit: 'Instagram is rate limiting requests. Wait a while and refresh again.' };
  async function refreshAll(meta) {
    const rows = reelRows(settings.get('analytics_limit_enabled') ? settings.get('analytics_limit') : 1000);
    Object.assign(job, { running: true, total: rows.length, done: 0, startedAt: now(), finishedAt: null, permissionDenied: false, error: null });
    await ctx.snapshotFollowers({ minGapMs: 30 * 60e3 }).catch((e) => log('error', 'follower count failed', e)); // a manual refresh also takes a follower reading
    try {
      for (const p of rows) {
        const res = await refreshInsights({ db, meta, mediaId: p.mediaId, now });
        job.done++;
        if (res.permissionDenied) job.permissionDenied = true;
        if (res.haltKind) { job.error = HALT_TEXT[res.haltKind] || null; break; } // every other Reel would fail the same way
      }
    } catch (e) { job.error = explain(e); log('error', 'analytics refresh failed', e); }
    job.running = false; job.finishedAt = now();
  }
  /** What the auto-reply campaigns aimed at this Reel did. A campaign for "every post" is not counted, it is not tied to one Reel. */
  const campaignStats = (mediaId) => {
    const cs = db.prepare('SELECT id, keywords FROM campaigns WHERE media_id=?').all(mediaId);
    if (!cs.length) return null;
    const q = db.prepare(`SELECT COUNT(*) comments, SUM(reply_status='sent') replies, SUM(dm_status='sent') dms, SUM(reply_status='failed' OR dm_status='failed') failed FROM reply_log WHERE campaign_id IN (${cs.map(() => '?').join(',')})`).get(...cs.map((c) => c.id));
    return { keywords: [...new Set(cs.flatMap((c) => JSON.parse(c.keywords)))], comments: q.comments, replies: q.replies || 0, dms: q.dms || 0, failed: q.failed || 0 };
  };
  /** Account-wide follower change around a Reel's posting. It is a correlation: nothing says which post the new followers came from. */
  const followerReadings = () => db.prepare('SELECT ts, followers FROM follower_log ORDER BY ts').all();
  const followerEffect = (snaps, at) => {
    const HOUR = 3600e3;
    let before = null;
    for (const s of snaps) if (s.ts <= at) before = s; // the last reading at or before posting, only if it is recent enough to mean something
    if (!before || at - before.ts > 8 * HOUR) return null;
    const gain = (hours) => {
      const t = at + hours * HOUR;
      if (t > now()) return null;
      let best = null;
      for (const s of snaps) if (Math.abs(s.ts - t) <= 8 * HOUR && (!best || Math.abs(s.ts - t) < Math.abs(best.ts - t))) best = s;
      return best && best.ts > before.ts ? best.followers - before.followers : null;
    };
    return { before: before.followers, gain24h: gain(24), gain7d: gain(168) };
  };
  r.get('/api/analytics', () => {
    const snaps = followerReadings();
    const reels = reelRows(500).map((p) => {
      const insights = readInsights(db, p.mediaId);
      return { ...p, insights, campaign: campaignStats(p.mediaId), followers: p.publishedAt ? followerEffect(snaps, p.publishedAt) : null, fetchedAt: Math.max(0, ...Object.values(insights).map((i) => i.at || 0)) || null };
    });
    return {
      metrics: METRICS.map(([key, label]) => ({ key, label })),
      followerNow: snaps.length ? { count: snaps.at(-1).followers, at: snaps.at(-1).ts, since: snaps[0].ts, readings: snaps.length } : null,
      reels, lastRefreshAt: db.prepare('SELECT MAX(fetched_at) m FROM insights').get().m || null,
      refresh: { ...job }, limit: settings.get('analytics_limit_enabled') ? settings.get('analytics_limit') : null,
      help: job.permissionDenied ? PERMISSION_HELP : null, timezone: tz(),
      trialNote: "Meta's insights documentation does not mention Trial Reels. Whatever Meta returns for a Trial Reel is shown as-is; metrics Meta refuses are shown as unavailable, never as zero.",
    };
  });
  /** No body: refresh every Reel (or the newest N, per setting) in the background. `mediaId`: just that Reel, now. */
  r.post('/api/analytics/refresh', async ({ req }) => {
    const { mediaId } = await readJson(req);
    const meta = getMeta();
    if (!meta) throw new UserError('Connect an Instagram account first.');
    if (mediaId) {
      if (!reelRows(1000).some((p) => p.mediaId === mediaId)) throw new HttpError(404, 'Reel not found');
      const res = await refreshInsights({ db, meta, mediaId, now });
      return { ...res, help: res.permissionDenied ? PERMISSION_HELP : null };
    }
    if (job.running) return { started: false, running: true };
    refreshAll(meta); // not awaited: the page polls /api/analytics for progress
    return { started: true };
  });

  // ---------- auto-reply (optional module) ----------
  const webhookUrl = () => (tunnel.state.url ? `${tunnel.state.url}/webhook` : null);
  /** Meta keeps sending comments to the address it was given. A quick tunnel gets a new one every launch, so a changed address means Meta is out of date. */
  const webhookStale = () => autoreply.enabled() && !!webhookUrl() && settings.get('webhook_url_confirmed') !== webhookUrl();
  const replyView = () => ({
    enabled: autoreply.enabled(), ready: autoreply.ready(), hasToken: !!(secrets.get('reply_token') || secrets.get('publish_token')), hasOwnToken: !!secrets.get('reply_token'), hasAppSecret: !!secrets.get('app_secret'),
    usingConnected: !secrets.get('reply_token') && !!secrets.get('publish_token'), connected: { username: settings.get('ig_username'), igUserId: settings.get('ig_user_id') },
    igUserId: settings.get('autoreply_ig_user_id') || settings.get('ig_user_id'), version: settings.get('autoreply_api_version'), maxPerHour: settings.get('autoreply_max_per_hour'),
    verifyToken: autoreply.verifyToken(), webhookUrl: webhookUrl(), tunnelProvider: settings.get('tunnel_provider'),
    webhookStale: webhookStale(), webhookConfirmed: !!settings.get('webhook_url_confirmed'),
  });
  r.get('/api/autoreply', () => replyView());
  r.put('/api/autoreply', async ({ req }) => {
    const b = await readJson(req);
    if ('enabled' in b) settings.set('autoreply_enabled', !!b.enabled);
    if ('maxPerHour' in b) { if (!SETTING_RULES.autoreply_max_per_hour(b.maxPerHour)) throw new UserError('Max per hour must be 1-500'); settings.set('autoreply_max_per_hour', b.maxPerHour); }
    if (b.igUserId != null) { const id = String(b.igUserId).trim(); settings.set('autoreply_ig_user_id', id === settings.get('ig_user_id') ? '' : id); } // blank = follow the connected account
    if (b.useConnected) { secrets.delete('reply_token'); settings.reset('autoreply_ig_user_id'); settings.reset('autoreply_api_version'); }
    if (b.version) { if (!SETTING_RULES.api_version(b.version)) throw new UserError('Use a version like v27.0'); settings.set('autoreply_api_version', b.version); }
    if (b.replyToken) secrets.set('reply_token', b.replyToken.trim());
    if (b.appSecret) secrets.set('app_secret', b.appSecret.trim());
    if (b.clearCredentials) { secrets.delete('reply_token'); secrets.delete('app_secret'); }
    return replyView();
  });
  r.post('/api/autoreply/test', async () => {
    try { const a = await ctx.getReplyMeta().account(settings.get('autoreply_ig_user_id') || settings.get('ig_user_id')); return { ok: true, username: a.username }; }
    catch (e) { return { ok: false, error: e instanceof MetaError ? explain(e) : redact(e.message) }; }
  });
  r.post('/api/autoreply/webhook-confirmed', () => { // "I have entered this callback URL in Meta"
    if (!webhookUrl()) throw new UserError('There is no callback URL yet. Start the tunnel first.');
    settings.set('webhook_url_confirmed', webhookUrl());
    return replyView();
  });
  r.get('/api/autoreply/campaigns', () => ({ campaigns: autoreply.list().map((c) => ({ ...c, status: autoreply.status(c) })) }));
  r.post('/api/autoreply/campaigns', async ({ req }) => { try { return { campaign: autoreply.save(await readJson(req)) }; } catch (e) { throw new UserError(e.message); } });
  r.delete('/api/autoreply/campaigns/:id', ({ params }) => { autoreply.remove(params.id); return { ok: true }; });
  r.get('/api/autoreply/templates', () => ({ templates: autoreply.templates() }));
  r.post('/api/autoreply/templates', async ({ req }) => { try { return { template: autoreply.saveTemplate(await readJson(req)) }; } catch (e) { throw new UserError(e.message); } });
  r.delete('/api/autoreply/templates/:id', ({ params }) => { autoreply.removeTemplate(params.id); return { ok: true }; });
  r.get('/api/autoreply/log', () => ({ log: autoreply.logRows(100) }));

  // Campaign attached while composing a post: created disabled-until-published by linking post_id.
  r.put('/api/posts/:id/campaign', async ({ req, params }) => {
    must(params.id);
    const b = await readJson(req);
    const existing = db.prepare('SELECT id FROM campaigns WHERE post_id=?').get(params.id);
    if (b.remove) { if (existing) autoreply.remove(existing.id); return { campaign: null }; }
    try { return { campaign: autoreply.save({ ...b, id: existing?.id, postId: params.id, mediaId: must(params.id).media_id || null }) }; } catch (e) { throw new UserError(e.message); }
  });
  r.get('/api/posts/:id/campaign', ({ params }) => {
    const row = db.prepare('SELECT id FROM campaigns WHERE post_id=?').get(params.id);
    return { campaign: row ? autoreply.list().find((c) => c.id === row.id) : null };
  });

  // ---------- account profiles ----------
  // Each profile is a separate data folder; switching restarts the app on that folder (see server/index.js).
  const profileList = () => {
    const cur = ctx.profiles.activeId(), user = settings.get('ig_username');
    // Profiles made before names were tracked (or renamed on Instagram) catch up here.
    if (user && ctx.profiles.list().profiles.find((p) => p.id === cur)?.name !== `@${user}`) ctx.profiles.rename(cur, `@${user}`);
    return { ...ctx.profiles.list(), current: cur };
  };
  const assertIdle = () => {
    if (db.prepare("SELECT 1 FROM posts WHERE status IN ('validating','converting','preparing_upload','uploading','processing','ready_to_publish','publishing') LIMIT 1").get()) throw new UserError('A Reel is being published right now. Switch accounts when it has finished.');
  };
  const switchTo = (id) => {
    ctx.profiles.setActive(id);
    setTimeout(() => ctx.onSwitchProfile?.(id), 150); // after this response has been sent
  };
  r.get('/api/profiles', () => profileList());
  r.post('/api/profiles', async ({ req }) => {
    const b = await readJson(req);
    assertIdle();
    const id = ctx.profiles.add(b.name);
    switchTo(id);
    return { id, restarting: true };
  });
  r.post('/api/profiles/switch', async ({ req }) => {
    const { id } = await readJson(req);
    if (!ctx.profiles.list().profiles.some((p) => p.id === id)) throw new UserError('Unknown account.');
    if (id === ctx.profiles.activeId()) return { id, restarting: false };
    assertIdle();
    switchTo(id);
    return { id, restarting: true };
  });

  // helpers for the UI
  r.get('/api/meta', () => ({ timezones: Intl.supportedValuesOf('timeZone') }));
}
