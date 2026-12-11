// Command-line front end for automation (scripts, schedulers, Claude Code). It writes drafts, schedules and campaigns
// straight into the data folder; the running app does the publishing. No dashboard login key is involved.
//   node server/cli.js post --video clip.mp4 --caption "text" --now        publish as soon as the app picks it up
//   node server/cli.js post --video clip.mp4 --caption-file c.txt --at 2026-12-20T18:00 --regular
//   node server/cli.js post ... --keywords BLENDER --like "Blender Master"   also attach a campaign copied from another
//   node server/cli.js campaign --keywords BLENDER --like "Blender Master" --post <id>
//   node server/cli.js status <id>
// Without --now/--at, `post` only saves a draft. Running with --now/--at is the live-publish confirmation.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAssets } from './assets.js';
import { createAutoReply } from './autoreply.js';
import { createSettings, openDb } from './db.js';
import { createProfiles, defaultDataDir } from './profiles.js';
import { createPublisher } from './publisher.js';
import { createSecretStore } from './secrets.js';
import { fromLocalInput, isValidTimezone } from './tz.js';

const OPTIONS = {
  video: { type: 'string' }, cover: { type: 'string' }, caption: { type: 'string' }, 'caption-file': { type: 'string' },
  trial: { type: 'boolean' }, regular: { type: 'boolean' }, graduation: { type: 'string' }, feed: { type: 'boolean' },
  now: { type: 'boolean' }, at: { type: 'string' }, wait: { type: 'boolean' },
  keywords: { type: 'string' }, reply: { type: 'string', multiple: true }, dm: { type: 'string' }, like: { type: 'string' }, name: { type: 'string' },
  post: { type: 'string' }, media: { type: 'string' }, exact: { type: 'boolean' },
};
const fail = (m) => { throw Object.assign(new Error(m), { cli: true }); };

function open(dataDir) {
  const db = openDb(path.join(dataDir, 'instazap.db'));
  const settings = createSettings(db);
  const dirs = { library: path.join(dataDir, 'library'), converted: path.join(dataDir, 'converted'), covers: path.join(dataDir, 'covers'), thumbs: path.join(dataDir, 'thumbs') };
  const assets = createAssets({ db, dirs });
  // getMeta/tunnel are never used here: nothing in this file publishes, it only records intent for the running app.
  const publisher = createPublisher({ db, settings, getMeta: () => null, tunnel: null, assets, dirs });
  const autoreply = createAutoReply({ db, settings, secrets: createSecretStore(dataDir), getReplyMeta: () => fail('not available here') });
  return { db, settings, assets, publisher, autoreply };
}

async function addFile(app, file, kind) {
  if (!file || !fs.existsSync(file)) fail(`File not found: ${file}`);
  const target = app.assets.uploadTarget(path.basename(file));
  fs.copyFileSync(file, target);
  try { return await app.assets.ingest(target, path.basename(file), kind); } catch (e) { fs.rmSync(target, { force: true }); fail(`${path.basename(file)}: ${e.message}`); }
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

export async function run(argv, { dataDir, say = console.log, port = Number(process.env.INSTAZAP_PORT || 4787), pollMs = 3000, waitMs = 30 * 60000 } = {}) {
  const [cmd, ...rest] = argv;
  const { values: v, positionals } = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true });
  if (!['post', 'campaign', 'status'].includes(cmd)) fail('Usage: cli.js post|campaign|status ... (see the header of server/cli.js)');
  const app = open(dataDir);
  try {
    if (cmd === 'status') {
      const p = app.publisher.get(positionals[0] || fail('Give a post id'));
      if (!p) fail('Post not found');
      say(`${p.id} ${p.status}${p.step ? ` (${p.step})` : ''}${p.media_id ? ` media ${p.media_id}` : ''}${p.permalink ? ` ${p.permalink}` : ''}${p.error ? ` error: ${JSON.parse(p.error).message}` : ''}`);
      return p.status;
    }
    if (cmd === 'campaign') {
      if (!v.post && !v.media) fail('Give --post <id> or --media <instagram media id>');
      const post = v.post && (app.publisher.get(v.post) || fail('Post not found'));
      saveCampaign(app, v, { postId: post?.id || null, mediaId: post?.media_id || v.media || null }, say);
      return 'ok';
    }

    if (!app.settings.get('ig_user_id')) fail('No Instagram account is connected. Connect one in the app (Settings) first.');
    if (v.now && v.at) fail('Use either --now or --at');
    if (v.trial && v.regular) fail('Use either --trial or --regular');
    const caption = v['caption-file'] ? fs.readFileSync(v['caption-file'], 'utf8').replace(/^﻿/, '').trimEnd() : v.caption;
    if (caption == null) fail('--caption or --caption-file is required');
    const video = await addFile(app, v.video, 'video');
    const cover = v.cover ? await addFile(app, v.cover, 'image') : null;
    const draft = app.publisher.createDraft({
      asset_id: video.id, cover_asset_id: cover?.id, caption,
      ...(v.trial ? { kind: 'trial' } : v.regular ? { kind: 'reel' } : {}),
      ...(v.graduation ? { graduation: v.graduation.toUpperCase() } : {}), ...(v.feed ? { share_to_feed: true } : {}),
    });
    say(`Draft ${draft.id} created (${draft.kind === 'trial' ? `Trial Reel, ${draft.graduation} graduation` : 'regular Reel'})`);
    if (v.keywords) saveCampaign(app, v, { postId: draft.id, mediaId: null }, say);

    let at = null;
    if (v.now) at = Date.now() + 45000; // the scheduler refuses anything closer than 30 s
    else if (v.at) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v.at)) fail('--at must look like 2026-12-20T18:00 (in the app time zone)');
      const tzName = app.settings.get('timezone');
      if (!isValidTimezone(tzName)) fail('The app time zone setting is invalid');
      at = fromLocalInput(v.at, tzName);
    }
    if (at == null) { say('Saved as a draft only. Add --now or --at to publish.'); return draft.id; }
    app.publisher.schedule(draft.id, at, { confirm: 'PUBLISH' }); // running this command with --now/--at is the live-publish confirmation
    say(`Scheduled for ${new Date(at).toISOString()}${v.at ? ` (${v.at} app time)` : ''}.`);
    if (!(await appRunning(port))) say('Instazap is not running. The post goes out when you start it (late posts follow your missed-schedule setting).');
    if (v.wait) {
      let last = '';
      for (const end = Date.now() + waitMs; Date.now() < end;) {
        const p = app.publisher.get(draft.id);
        if (p.status !== last) { say(`  ${p.status}${p.step ? ` (${p.step})` : ''}`); last = p.status; }
        if (['published', 'failed', 'canceled'].includes(p.status)) { say(p.status === 'published' ? `Published: ${p.permalink || p.media_id}` : `Not published: ${p.error ? JSON.parse(p.error).message : p.status}`); return p.status; }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      say('Still running; check with: status ' + draft.id);
    }
    return draft.id;
  } finally { app.db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = defaultDataDir();
  const profiles = createProfiles(rootDir);
  run(process.argv.slice(2), { dataDir: profiles.dirOf(profiles.activeId()) })
    .then((r) => { if (['failed', 'canceled'].includes(r)) process.exitCode = 1; })
    .catch((e) => { console.error(e.cli || e.kind ? `Error: ${e.message}` : e.stack); process.exitCode = 1; });
}
