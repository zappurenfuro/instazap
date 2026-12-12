// Command-line front end for automation (scripts, schedulers, Claude Code). It writes drafts, schedules and campaigns
// straight into the data folder; the running app does the publishing. No dashboard login key is involved.
//
//   post        node server/cli.js post --video clip.mp4 --caption "text" --now | --at 2026-12-20T18:00 [--regular] [--trial --graduation ss_performance]
//               ... [--cover c.png] [--keywords BLENDER --like "Blender Master"]   (without --now/--at only a draft is saved)
//   list        node server/cli.js list [--status scheduled|draft|published|failed|active|canceled|all] [--limit 50]
//   show        node server/cli.js show <id>
//   edit        node server/cli.js edit <id> [--caption "x" | --caption-file f] [--cover c.png | --no-cover] [--video v.mp4] [--trial|--regular] [--graduation manual] [--feed|--no-feed] [--at T | --shift +30m | --now]
//   reschedule  node server/cli.js reschedule <id> --at T | --shift +90m | --now
//   cancel      node server/cli.js cancel <id> [<id> ...]
//   duplicate   node server/cli.js duplicate <id> [edit flags] [--at T | --now]
//   bulk        node server/cli.js bulk edit|reschedule|cancel|duplicate (--ids a,b,c | --status scheduled [--from T --to T]) [edit flags] [--shift +1h | --at T --every 30m] [--dry-run]
//   experiment  node server/cli.js experiment create --name N --variant a.mp4 --variant b.mp4 --caption "x" [--at T | --now] [--stagger 0] [--primary views]
//               node server/cli.js experiment list | show <id> | schedule <id> --at T | cancel <id> | delete <id> | edit <id> [--name --caption --primary ...]
//   preflight   node server/cli.js preflight [<id>] [--at T]
//   campaign    node server/cli.js campaign --keywords BLENDER --like "Blender Master" --post <id>
//   status      node server/cli.js status <id>
//
// Add --json to any command for one machine-readable JSON document on stdout ({"ok":true,...} or {"ok":false,"error":{...}}).
// Ids may be shortened to any unique prefix of 6 or more characters. Times are in the app time zone (Settings).
// Running a command with --now/--at is the live-publish confirmation, so nothing has to be typed.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAssets } from './assets.js';
import { createAutoReply } from './autoreply.js';
import { createSettings, openDb } from './db.js';
import { COMPARE, createExperiments } from './experiments.js';
import { createPreflight } from './preflight.js';
import { createProfiles, defaultDataDir } from './profiles.js';
import { createPublisher } from './publisher.js';
import { createSecretStore } from './secrets.js';
import { fromLocalInput, isValidTimezone, toLocalInput } from './tz.js';

const OPTIONS = {
  video: { type: 'string' }, cover: { type: 'string' }, 'no-cover': { type: 'boolean' }, caption: { type: 'string' }, 'caption-file': { type: 'string' },
  trial: { type: 'boolean' }, regular: { type: 'boolean' }, graduation: { type: 'string' }, feed: { type: 'boolean' }, 'no-feed': { type: 'boolean' },
  now: { type: 'boolean' }, at: { type: 'string' }, shift: { type: 'string' }, every: { type: 'string' }, wait: { type: 'boolean' },
  keywords: { type: 'string' }, reply: { type: 'string', multiple: true }, dm: { type: 'string' }, like: { type: 'string' }, name: { type: 'string' },
  post: { type: 'string' }, media: { type: 'string' }, exact: { type: 'boolean' },
  status: { type: 'string' }, limit: { type: 'string' }, ids: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, 'dry-run': { type: 'boolean' },
  variant: { type: 'string', multiple: true }, 'variant-caption': { type: 'string', multiple: true }, stagger: { type: 'string' }, primary: { type: 'string' },
};
const fail = (m) => { throw Object.assign(new Error(m), { cli: true }); };
const MULT = { m: 60e3, h: 3600e3, d: 86400e3 };
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const short = (id) => id.slice(0, 8);

function open(dataDir) {
  const db = openDb(path.join(dataDir, 'instazap.db'));
  const settings = createSettings(db);
  const dirs = { library: path.join(dataDir, 'library'), converted: path.join(dataDir, 'converted'), covers: path.join(dataDir, 'covers'), thumbs: path.join(dataDir, 'thumbs') };
  const assets = createAssets({ db, dirs });
  // getMeta/tunnel are never used here: nothing in this file publishes, it only records intent for the running app. The checks that need the token run there.
  const preflight = createPreflight({ db, settings, getMeta: () => null, tunnel: null, assets, dirs });
  const publisher = createPublisher({ db, settings, getMeta: () => null, tunnel: null, assets, dirs, preflight });
  const experiments = createExperiments({ db, settings, publisher, assets });
  const autoreply = createAutoReply({ db, settings, secrets: createSecretStore(dataDir), getReplyMeta: () => fail('not available here') });
  return { db, settings, assets, publisher, preflight, experiments, autoreply };
}

async function addFile(app, file, kind) {
  if (!file || !fs.existsSync(file)) fail(`File not found: ${file}`);
  const target = app.assets.uploadTarget(path.basename(file));
  fs.copyFileSync(file, target);
  try { return await app.assets.ingest(target, path.basename(file), kind); } catch (e) { fs.rmSync(target, { force: true }); fail(`${path.basename(file)}: ${e.message}`); }
}

/** Resolve a full id or a unique prefix (6+ characters) in `table`. */
function resolve(app, table, id) {
  if (!id) fail('Give an id');
  const rows = app.db.prepare(`SELECT id FROM ${table} WHERE id=? OR (length(?)>=6 AND id LIKE ? || '%')`).all(id, id, id);
  if (!rows.length) fail(`${table === 'posts' ? 'Post' : 'Experiment'} not found: ${id}`);
  if (rows.length > 1) fail(`"${id}" matches ${rows.length} items; use more characters`);
  return rows[0].id;
}

/** Copy the replies/DM of a saved template or an existing campaign (by name or id) and give it new keywords and a target. */
function saveCampaign(app, v, target, say) {
  const pool = [...app.autoreply.templates(), ...app.autoreply.list()]; // templates first: they are what you saved on purpose
  const like = v.like && pool.find((c) => c.id === v.like || c.name.toLowerCase() === v.like.toLowerCase());
  if (v.like && !like) fail(`No template or campaign named "${v.like}". Existing: ${[...new Set(pool.map((c) => c.name))].join(', ') || 'none'}`);
  const keywords = (v.keywords || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!keywords.length) fail('--keywords is required for a campaign');
  const c = app.autoreply.save({
    name: v.name || keywords[0], keywords, match: v.exact ? 'exact' : like?.match || 'contains',
    replies: v.reply?.length ? v.reply : like?.replies || [], dm: v.dm ?? like?.dm ?? '', enabled: true, ...target,
  });
  say(`Campaign "${c.name}" (${c.keywords.join(', ')}) saved and enabled, id ${c.id}`);
  if (!app.settings.get('autoreply_enabled')) say('Note: the Auto-Reply module is switched off in the app, so this campaign does nothing until you turn it on.');
  return c;
}

const appRunning = (port) => new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1', timeout: 800 }).once('connect', () => { s.destroy(); resolve(true); }).once('error', () => resolve(false)).once('timeout', () => { s.destroy(); resolve(false); });
});

// ---------- times ----------
const tzOf = (app) => { const z = app.settings.get('timezone'); if (!isValidTimezone(z)) fail('The app time zone setting is invalid'); return z; };
const parseSpan = (s, flag, signed) => {
  const m = (signed ? /^([+-])(\d+)([mhd])$/ : /^()(\d+)([mhd])$/).exec(s || '');
  if (!m) fail(`${flag} looks like ${signed ? '+90m, -2h or +1d' : '30m, 2h or 1d'}`);
  return (m[1] === '-' ? -1 : 1) * Number(m[2]) * MULT[m[3]];
};
function localTime(app, s) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) fail('--at must look like 2026-12-20T18:00 (in the app time zone)');
  return fromLocalInput(s, tzOf(app));
}
/** The moment asked for by --now / --at / --shift (relative to `current`), or null when none was given. */
function whenOf(app, v, current = null) {
  if ([v.now, v.at, v.shift].filter(Boolean).length > 1) fail('Use only one of --now, --at, --shift');
  if (v.now) return Date.now() + 45000; // the scheduler refuses anything closer than 30 s
  if (v.at) return localTime(app, v.at);
  if (v.shift) { if (!current) fail('--shift needs a post that already has a time'); return current + parseSpan(v.shift, '--shift', true); }
  return null;
}

// ---------- views ----------
function view(app, p) {
  const asset = (id) => (id ? app.assets.get(id)?.name || null : null);
  let error = null;
  try { error = p.error ? JSON.parse(p.error).message : null; } catch { error = p.error; }
  return {
    id: p.id, status: p.status, kind: p.kind, graduation: p.kind === 'trial' ? p.graduation : null, shareToFeed: !!p.share_to_feed, caption: p.caption,
    scheduledAt: iso(p.scheduled_at), scheduledLocal: p.scheduled_at ? toLocalInput(p.scheduled_at, tzOf(app)) : null, publishedAt: iso(p.published_at), publishedLocal: p.published_at ? toLocalInput(p.published_at, tzOf(app)) : null,
    mediaId: p.media_id, permalink: p.permalink, video: asset(p.asset_id), cover: asset(p.cover_asset_id), step: p.step, error,
    waitingUntil: p.status === 'scheduled' && p.next_check_at ? iso(p.next_check_at) : null, experiment: app.experiments.ofPost(p.id),
  };
}
const line = (app, p) => {
  const v = view(app, p);
  return `${short(v.id)}  ${v.status.padEnd(9)} ${(v.kind === 'trial' ? 'trial' : 'reel').padEnd(5)} ${((v.scheduledLocal || v.publishedLocal)?.replace('T', ' ') || '-').padEnd(16)} ${(v.caption || v.video || '').replace(/\s+/g, ' ').slice(0, 48)}${v.experiment ? `  [${v.experiment.name} ${v.experiment.label}]` : ''}`;
};
const reportLines = (r) => r.items.map((i) => `  ${{ pass: 'ok  ', warn: 'WARN', fail: 'FAIL', skip: '  - ' }[i.status]} ${i.label}: ${i.detail}`);
const pf = (r) => ({ ok: r.ok, warnings: r.warnings.map((w) => `${w.label}: ${w.detail}`), blocking: r.blocking.map((b) => `${b.label}: ${b.detail}`), items: r.items });

/** Schedule after a preflight. Warnings are printed; a blocking problem leaves the post as it was and says why. */
async function scheduleOne(app, id, at, say) {
  const report = await app.preflight.run(id, { phase: 'schedule', at, remote: false });
  if (!report.ok) fail(`Not scheduled (${short(id)} is unchanged): ${app.preflight.summarize(report)}`);
  for (const w of report.warnings) say(`Warning, ${w.label}: ${w.detail}`);
  app.publisher.schedule(id, at, { confirm: 'PUBLISH' }); // running this command with a time is the live-publish confirmation
  return report;
}

function captionOf(v) {
  if (v['caption-file']) return fs.readFileSync(v['caption-file'], 'utf8').replace(/^﻿/, '').trimEnd();
  return v.caption;
}
/** The post fields an edit flag set asks for. Files are added to the library here. */
async function fieldsOf(app, v) {
  if (v.trial && v.regular) fail('Use either --trial or --regular');
  if (v.feed && v['no-feed']) fail('Use either --feed or --no-feed');
  if (v.cover && v['no-cover']) fail('Use either --cover or --no-cover');
  const f = {};
  const caption = captionOf(v);
  if (caption != null) f.caption = caption;
  if (v.trial) f.kind = 'trial'; else if (v.regular) f.kind = 'reel';
  if (v.graduation) f.graduation = v.graduation.toUpperCase();
  if (v.feed) f.share_to_feed = true; else if (v['no-feed']) f.share_to_feed = false;
  if (v.cover) f.cover_asset_id = (await addFile(app, v.cover, 'image')).id; else if (v['no-cover']) f.cover_asset_id = null;
  if (v.video) f.asset_id = (await addFile(app, v.video, 'video')).id;
  return f;
}

// ---------- commands ----------
const COMMANDS = {
  async status({ app, args, say, out }) {
    const p = app.publisher.get(resolve(app, 'posts', args[0]));
    say(`${p.id} ${p.status}${p.step ? ` (${p.step})` : ''}${p.media_id ? ` media ${p.media_id}` : ''}${p.permalink ? ` ${p.permalink}` : ''}${p.error ? ` error: ${view(app, p).error}` : ''}`);
    out.post = view(app, p);
    return p.status;
  },

  async campaign({ app, v, say, out }) {
    if (!v.post && !v.media) fail('Give --post <id> or --media <instagram media id>');
    const post = v.post && (app.publisher.get(resolve(app, 'posts', v.post)) || fail('Post not found'));
    out.campaign = saveCampaign(app, v, { postId: post?.id || null, mediaId: post?.media_id || v.media || null }, say);
    return 'ok';
  },

  async post({ app, v, say, out, port, pollMs, waitMs }) {
    if (!app.settings.get('ig_user_id')) fail('No Instagram account is connected. Connect one in the app (Settings) first.');
    if (v.now && v.at) fail('Use either --now or --at');
    if (v.trial && v.regular) fail('Use either --trial or --regular');
    const caption = captionOf(v);
    if (caption == null) fail('--caption or --caption-file is required');
    const video = await addFile(app, v.video, 'video');
    const cover = v.cover ? await addFile(app, v.cover, 'image') : null;
    const draft = app.publisher.createDraft({
      asset_id: video.id, cover_asset_id: cover?.id, caption,
      ...(v.trial ? { kind: 'trial' } : v.regular ? { kind: 'reel' } : {}),
      ...(v.graduation ? { graduation: v.graduation.toUpperCase() } : {}), ...(v.feed ? { share_to_feed: true } : {}),
    });
    say(`Draft ${draft.id} created (${draft.kind === 'trial' ? `Trial Reel, ${draft.graduation} graduation` : 'regular Reel'})`);
    out.post = view(app, draft);
    if (v.keywords) out.campaign = saveCampaign(app, v, { postId: draft.id, mediaId: null }, say);

    const at = whenOf(app, v);
    if (at == null) { say('Saved as a draft only. Add --now or --at to publish.'); return draft.id; }
    out.preflight = pf(await scheduleOne(app, draft.id, at, say));
    out.post = view(app, app.publisher.get(draft.id));
    say(`Scheduled for ${new Date(at).toISOString()}${v.at ? ` (${v.at} app time)` : ''}.`);
    if (!(await appRunning(port))) say('Instazap is not running. The post goes out when you start it (late posts follow your missed-schedule setting).');
    if (v.wait) {
      let last = '';
      for (const end = Date.now() + waitMs; Date.now() < end;) {
        const p = app.publisher.get(draft.id);
        if (p.status !== last) { say(`  ${p.status}${p.step ? ` (${p.step})` : ''}`); last = p.status; }
        if (['published', 'failed', 'canceled'].includes(p.status)) { say(p.status === 'published' ? `Published: ${p.permalink || p.media_id}` : `Not published: ${view(app, p).error || p.status}`); out.post = view(app, p); return p.status; }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      say('Still running; check with: status ' + draft.id);
    }
    return draft.id;
  },

  async list({ app, v, say, out }) {
    const FILTER = { all: '1=1', scheduled: "status='scheduled'", draft: "status='draft'", published: "status='published'", failed: "status='failed'", canceled: "status='canceled'", active: "status NOT IN ('draft','published','failed','canceled','scheduled')" };
    const which = v.status || 'scheduled';
    if (!FILTER[which]) fail(`--status is one of ${Object.keys(FILTER).join(', ')}`);
    const limit = Math.min(Math.max(parseInt(v.limit || '50', 10) || 50, 1), 1000);
    const order = which === 'scheduled' ? 'scheduled_at ASC' : 'COALESCE(published_at, scheduled_at, created_at) DESC';
    const rows = app.db.prepare(`SELECT * FROM posts WHERE ${FILTER[which]} ORDER BY ${order} LIMIT ?`).all(limit);
    rows.forEach((p) => say(line(app, p)));
    if (!rows.length) say(`No ${which === 'all' ? '' : `${which} `}posts.`);
    out.posts = rows.map((p) => view(app, p));
    return 'ok';
  },

  async show({ app, args, say, out }) {
    const p = app.publisher.get(resolve(app, 'posts', args[0]));
    const pv = view(app, p);
    say(line(app, p));
    for (const k of ['caption', 'mediaId', 'permalink', 'error', 'waitingUntil', 'cover']) if (pv[k]) say(`  ${k}: ${pv[k]}`);
    const events = app.db.prepare('SELECT ts,status,message FROM post_events WHERE post_id=? ORDER BY id DESC LIMIT 8').all(p.id).reverse();
    events.forEach((e) => say(`  ${iso(e.ts)}  ${e.message}`));
    out.post = pv; out.events = events.map((e) => ({ at: iso(e.ts), status: e.status, message: e.message }));
    return p.status;
  },

  async edit({ app, v, args, say, out }) {
    const id = resolve(app, 'posts', args[0]);
    const before = app.publisher.get(id);
    const f = await fieldsOf(app, v);
    const at = whenOf(app, v, before.scheduled_at);
    if (!Object.keys(f).length && at == null) fail('Nothing to change. Give --caption, --cover, --trial/--regular, --graduation, --at ... (see the header of server/cli.js)');
    if (Object.keys(f).length) app.publisher.edit(id, f);
    if (at != null) out.preflight = pf(await scheduleOne(app, id, at, say));
    out.post = view(app, app.publisher.get(id));
    say(`Updated ${short(id)}${at != null ? `, scheduled for ${out.post.scheduledLocal} (app time)` : ''}.`);
    return 'ok';
  },

  async reschedule(c) {
    if (!c.v.at && !c.v.shift && !c.v.now) fail('Give --at, --shift or --now');
    return COMMANDS.edit(c);
  },

  async cancel({ app, args, say, out }) {
    if (!args.length) fail('Give one or more post ids');
    out.results = args.map((a) => {
      try { const id = resolve(app, 'posts', a); app.publisher.cancel(id); say(`Canceled ${short(id)}`); return { id, ok: true }; } catch (e) { say(`Not canceled ${a}: ${e.message}`); return { id: a, ok: false, error: e.message }; }
    });
    return out.results.every((r) => r.ok) ? 'ok' : 'failed';
  },

  async duplicate({ app, v, args, say, out }) {
    const src = resolve(app, 'posts', args[0]);
    const f = await fieldsOf(app, v);
    const at = whenOf(app, v, app.publisher.get(src).scheduled_at);
    const copy = app.publisher.duplicate(src);
    if (Object.keys(f).length) app.publisher.edit(copy.id, f);
    say(`Draft ${copy.id} created from ${short(src)}`);
    if (at != null) out.preflight = pf(await scheduleOne(app, copy.id, at, say));
    out.post = view(app, app.publisher.get(copy.id));
    return copy.id;
  },

  async bulk({ app, v, args, say, out }) {
    const [action] = args;
    if (!['edit', 'reschedule', 'cancel', 'duplicate'].includes(action)) fail('bulk edit|reschedule|cancel|duplicate (see the header of server/cli.js)');
    let rows;
    if (v.ids) rows = v.ids.split(',').map((s) => s.trim()).filter(Boolean).map((i) => app.publisher.get(resolve(app, 'posts', i)));
    else {
      const st = v.status || 'scheduled';
      if (!['scheduled', 'draft', 'failed', 'canceled'].includes(st)) fail('--status for bulk is scheduled, draft, failed or canceled');
      const from = v.from ? localTime(app, v.from) : -Infinity, to = v.to ? localTime(app, v.to) : Infinity;
      rows = app.db.prepare('SELECT * FROM posts WHERE status=? ORDER BY COALESCE(scheduled_at, created_at) ASC').all(st).filter((p) => (p.scheduled_at ?? p.created_at) >= from && (p.scheduled_at ?? p.created_at) <= to);
    }
    rows.sort((a, b) => (a.scheduled_at ?? 0) - (b.scheduled_at ?? 0));
    if (!rows.length) { say('No posts matched.'); out.results = []; return 'ok'; }
    const f = await fieldsOf(app, v);
    if (v.at && v.shift) fail('Use either --at or --shift');
    if (v.every && !(v.at || v.now)) fail('--every needs --at or --now as the first time');
    const every = v.every ? parseSpan(v.every, '--every', false) : 0;
    const first = v.now ? Date.now() + 45000 : v.at ? localTime(app, v.at) : null;
    const timeFor = (p, i) => (first != null ? first + i * every : v.shift ? (p.scheduled_at ? p.scheduled_at + parseSpan(v.shift, '--shift', true) : fail(`${short(p.id)} has no time to shift`)) : null);
    if (action === 'edit' && !Object.keys(f).length && first == null && !v.shift) fail('Nothing to change. Give edit flags and/or --shift or --at.');
    if (action === 'reschedule' && first == null && !v.shift) fail('Give --at (with optional --every), --now or --shift');
    if (v['dry-run']) { rows.forEach((p, i) => say(`${line(app, p)}  ->  ${action}${timeFor(p, i) ? ` ${toLocalInput(timeFor(p, i), tzOf(app))}` : ''}`)); out.dryRun = true; out.results = rows.map((p, i) => ({ id: p.id, action, at: iso(timeFor(p, i)) })); return 'ok'; }
    out.results = [];
    for (const [i, p] of rows.entries()) {
      try {
        if (action === 'cancel') { app.publisher.cancel(p.id); out.results.push({ id: p.id, ok: true }); say(`Canceled ${short(p.id)}`); continue; }
        let id = p.id;
        if (action === 'duplicate') id = app.publisher.duplicate(p.id).id;
        if (Object.keys(f).length) app.publisher.edit(id, f);
        const at = timeFor(p, i);
        let report = null;
        if (at != null) report = await scheduleOne(app, id, at, say);
        out.results.push({ id, ok: true, from: action === 'duplicate' ? p.id : undefined, at: iso(at), preflight: report && pf(report) });
        say(`${action === 'duplicate' ? `Duplicated ${short(p.id)} as ` : 'Updated '}${short(id)}${at != null ? `, ${toLocalInput(at, tzOf(app))}` : ''}`);
      } catch (e) { out.results.push({ id: p.id, ok: false, error: e.message }); say(`Failed ${short(p.id)}: ${e.message}`); }
    }
    return out.results.every((r) => r.ok) ? 'ok' : 'failed';
  },

  async preflight({ app, v, args, say, out }) {
    const id = args[0] ? resolve(app, 'posts', args[0]) : null;
    const at = v.at ? localTime(app, v.at) : null;
    const report = await app.preflight.run(id, { phase: 'schedule', at, remote: false });
    say(`Preflight${id ? ` for ${short(id)}` : ''} (the token-based checks, quota and tunnel, run inside the app):`);
    reportLines(report).forEach(say);
    say(report.ok ? (report.warnings.length ? `Ready, with ${report.warnings.length} warning${report.warnings.length > 1 ? 's' : ''}.` : 'Ready.') : 'Blocked.');
    out.preflight = pf(report);
    return report.ok ? 'ok' : 'failed';
  },

  async experiment({ app, v, args, say, out, port }) {
    const [action, ref] = args;
    const ex = app.experiments;
    const exId = () => resolve(app, 'experiments', ref);
    const showEx = (e) => {
      say(`${short(e.id)}  ${e.status.padEnd(9)} ${e.kind === 'trial' ? `trial/${e.graduation}` : 'reel'}  "${e.name}"  ${e.variants.length} variations  compare on ${COMPARE[e.primaryMetric].label.toLowerCase()}`);
      return e;
    };
    const detail = (e) => {
      showEx(e);
      const P = COMPARE[e.primaryMetric];
      for (const x of e.variants) {
        const cells = e.checkpoints.map((h) => { const s = x.snaps[h]; return `${h}h ${s ? (s.missed ? 'missed' : P.get(s.metrics) == null ? 'n/a' : P.fmt(P.get(s.metrics))) : '-'}`; });
        say(`  ${x.label}  ${short(x.postId)}  ${x.status.padEnd(9)} ${(x.publishedAt ? toLocalInput(x.publishedAt, tzOf(app)).replace('T', ' ') : x.scheduledAt ? `at ${toLocalInput(x.scheduledAt, tzOf(app)).replace('T', ' ')}` : 'not scheduled').padEnd(19)} ${cells.join('   ')}`);
      }
      say(`Result: ${e.analysis.summary}`);
      e.analysis.reasons.forEach((r) => say(`  - ${r}`));
      e.analysis.notes.forEach((r) => say(`  note: ${r}`));
      if (e.variants.some((x) => x.status === 'published') && !Object.keys(e.variants[0].snaps).length) say('  (The numbers are collected by the running app. Keep Instazap open after publishing.)');
    };
    const toJson = (e) => ({ ...e, scheduledAt: iso(e.scheduledAt), createdAt: iso(e.createdAt), canceledAt: iso(e.canceledAt), variants: e.variants.map((x) => ({ ...x, scheduledAt: iso(x.scheduledAt), publishedAt: iso(x.publishedAt) })) });
    const scheduleEx = async (id, at) => {
      const e = ex.get(id);
      const checks = [];
      for (const [i, x] of e.variants.entries()) {
        const rep = await app.preflight.run(x.postId, { phase: 'schedule', at: at + i * e.staggerMin * 60e3, remote: false });
        if (!rep.ok) fail(`Variation ${x.label} blocks the schedule: ${app.preflight.summarize(rep)}`);
        rep.warnings.forEach((w) => say(`Warning, variation ${x.label}, ${w.label}: ${w.detail}`));
        checks.push({ label: x.label, ...pf(rep) });
      }
      ex.schedule(id, at, { confirm: 'PUBLISH' });
      out.preflight = checks;
      say(`Scheduled ${e.variants.length} variations from ${toLocalInput(at, tzOf(app))} (app time).`);
      return ex.get(id);
    };

    if (action === 'list') {
      const all = ex.list();
      all.forEach(showEx); if (!all.length) say('No experiments.');
      out.experiments = all.map(toJson);
      return 'ok';
    }
    if (action === 'show' || action === 'compare') { const e = ex.get(exId()); detail(e); out.experiment = toJson(e); return 'ok'; }
    if (action === 'create') {
      if (!app.settings.get('ig_user_id')) fail('No Instagram account is connected. Connect one in the app (Settings) first.');
      if (!v.name) fail('--name is required');
      if (!v.variant || v.variant.length < 2) fail('Give at least two videos with --variant');
      if (v.trial && v.regular) fail('Use either --trial or --regular');
      const at = whenOf(app, v);
      const assetIds = [];
      for (const f of v.variant) assetIds.push((await addFile(app, f, 'video')).id);
      const e = ex.create({
        name: v.name, assetIds, caption: captionOf(v) ?? '', captions: v['variant-caption'], coverAssetId: v.cover ? (await addFile(app, v.cover, 'image')).id : null,
        kind: v.trial ? 'trial' : v.regular ? 'reel' : undefined, graduation: v.graduation?.toUpperCase(), staggerMin: v.stagger != null ? Number(v.stagger) : 0, primaryMetric: v.primary, shareToFeed: !!v.feed,
      });
      say(`Experiment ${e.id} created with ${e.variants.length} variations (${e.kind === 'trial' ? `Trial Reels, ${e.graduation}` : 'regular Reels'}).`);
      if (at != null) { await scheduleEx(e.id, at); if (!(await appRunning(port))) say('Instazap is not running. The posts go out when you start it.'); } else say('Saved as drafts. Add --at or --now, or run: experiment schedule <id> --at ...');
      out.experiment = toJson(ex.get(e.id));
      return e.id;
    }
    if (action === 'schedule') {
      const at = whenOf(app, v);
      if (at == null) fail('Give --at or --now');
      out.experiment = toJson(await scheduleEx(exId(), at));
      return 'ok';
    }
    if (action === 'cancel') { const e = ex.cancel(exId()); say(`Canceled experiment ${short(e.id)}; variations already publishing carry on.`); out.experiment = toJson(e); return 'ok'; }
    if (action === 'delete') { const id = exId(); ex.remove(id); say(`Deleted experiment ${short(id)} and its unpublished drafts.`); out.deleted = id; return 'ok'; }
    if (action === 'edit') {
      const f = {};
      if (v.name) f.name = v.name;
      const cap = captionOf(v); if (cap != null) f.caption = cap;
      if (v.cover) f.coverAssetId = (await addFile(app, v.cover, 'image')).id; else if (v['no-cover']) f.coverAssetId = null;
      if (v.trial) f.kind = 'trial'; else if (v.regular) f.kind = 'reel';
      if (v.graduation) f.graduation = v.graduation.toUpperCase();
      if (v.stagger != null) f.staggerMin = Number(v.stagger);
      if (v.primary) f.primaryMetric = v.primary;
      if (!Object.keys(f).length) fail('Nothing to change. Give --name, --caption, --cover, --trial/--regular, --graduation, --stagger or --primary');
      const e = ex.edit(exId(), f);
      detail(e); out.experiment = toJson(e);
      return 'ok';
    }
    return fail('experiment create|list|show|schedule|cancel|delete|edit');
  },
};

export async function run(argv, { dataDir, say: print = console.log, port = Number(process.env.INSTAZAP_PORT || 4787), pollMs = 3000, waitMs = 30 * 60000 } = {}) {
  const json = argv.includes('--json');
  const [cmd, ...rest] = argv.filter((a) => a !== '--json');
  const { values: v, positionals: args } = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true });
  if (!Object.hasOwn(COMMANDS, cmd)) fail(`Usage: cli.js ${Object.keys(COMMANDS).join('|')} ... (see the header of server/cli.js)`);
  const messages = [], out = {};
  const say = json ? (l) => messages.push(l) : print;
  const app = open(dataDir);
  try {
    const result = await COMMANDS[cmd]({ app, v, args, say, out, port, pollMs, waitMs });
    if (json) print(JSON.stringify({ ok: !['failed', 'canceled'].includes(result), command: cmd, result, ...out, messages }));
    return result;
  } finally { app.db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const json = process.argv.includes('--json');
  const rootDir = defaultDataDir();
  const profiles = createProfiles(rootDir);
  run(process.argv.slice(2), { dataDir: profiles.dirOf(profiles.activeId()) })
    .then((r) => { if (['failed', 'canceled'].includes(r)) process.exitCode = 1; })
    .catch((e) => {
      if (json) console.log(JSON.stringify({ ok: false, error: { message: e.message, kind: e.cli ? 'usage' : e.kind || 'internal' } }));
      else console.error(e.cli || e.kind ? `Error: ${e.message}` : e.stack);
      process.exitCode = 1;
    });
}
