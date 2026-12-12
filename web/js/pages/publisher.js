import { preflightList, api, bytes, confirmDialog, contextMenu, dur, empty, fail, field, get, h, icon, isActive, kindBadge, loading, modal, post, segmented, sleep, statusBadge, thumbEl, toast, toggle, toLocalInput, tzFmt, upload, withLiveConfirm } from '../lib.js';

export default async function publisher(ctx) {
  const root = ctx.root;
  let posts = [], sel = null, checked = new Set(), tz = 'Asia/Jakarta', conn = null, reply = null, detail = null;
  const uploads = new Map(); // name -> {progress, phase, error}
  const campaign = new Map(); // postId -> {keywords, replies, dm}
  const saveTimers = new Map();
  let scheduleLocal = null;

  const cur = () => posts.find((p) => p.id === sel) || null;
  const editable = (p) => p && ['draft', 'failed', 'canceled', 'scheduled'].includes(p.status);

  async function refresh(keepEditor = false) {
    const [list, c] = await Promise.all([get('/api/posts?filter=work'), conn ? null : get('/api/connection')]);
    posts = list.posts; tz = list.timezone; if (c) conn = c;
    const wanted = ctx.params.get('post');
    if (wanted && !posts.some((p) => p.id === wanted)) { try { posts.unshift((await get(`/api/posts/${wanted}`)).post); } catch { /* gone */ } }
    if (!sel || !posts.some((p) => p.id === sel)) sel = wanted && posts.some((p) => p.id === wanted) ? wanted : posts[0]?.id || null;
    if (cur() && ['published', 'failed'].includes(cur().status) || isActive(cur()?.status)) detail = (await get(`/api/posts/${sel}`)).post; else detail = null;
    if (!keepEditor) draw(); else drawLive();
  }

  // ---------- saving ----------
  async function patch(p, fields, { redraw = true } = {}) {
    try {
      const r = await api('PATCH', `/api/posts/${p.id}`, fields);
      const i = posts.findIndex((x) => x.id === p.id); const keepCaption = p.caption;
      posts[i] = r.post; if ('caption' in fields) posts[i].caption = keepCaption;
      if (redraw) draw();
    } catch (e) { fail(e); }
  }
  function queueSave(p, fields) {
    clearTimeout(saveTimers.get(p.id));
    saveTimers.set(p.id, setTimeout(() => patch(p, fields, { redraw: false }), 500));
  }
  async function flush(p) { clearTimeout(saveTimers.get(p.id)); await patch(p, { caption: p.caption, kind: p.kind, graduation: p.graduation, shareToFeed: p.shareToFeed }, { redraw: false }); await saveCampaign(p); }
  async function saveCampaign(p) {
    const c = campaign.get(p.id);
    if (!reply?.enabled || !c) return;
    const keywords = c.keywords.split(',').map((k) => k.trim()).filter(Boolean);
    if (!keywords.length) { if (c.saved) await api('PUT', `/api/posts/${p.id}/campaign`, { remove: true }); c.saved = false; return; }
    await api('PUT', `/api/posts/${p.id}/campaign`, { name: keywords[0], keywords, match: 'contains', replies: c.replies.split('\n').map((s) => s.trim()).filter(Boolean), dm: c.dm, enabled: true });
    c.saved = true;
  }

  // ---------- upload ----------
  async function addFiles(files, kind = 'video') {
    for (const f of files) {
      if (kind === 'video' && !/\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(f.name)) { toast(`${f.name}: not a supported video file`, 'err'); continue; }
      const u = { progress: 0, phase: 'Uploading' }; uploads.set(f.name, u); drawLive();
      try {
        const asset = await upload(f, kind, (v) => { u.progress = v; u.phase = v >= 1 ? 'Inspecting' : 'Uploading'; drawLive(); });
        if (kind === 'image') { uploads.delete(f.name); drawLive(); return asset; }
        const { post: p } = await post('/api/posts', { asset_id: asset.id, caption: '' });
        sel = p.id; await refresh();
        if (asset.validation && !asset.validation.ok) toast(asset.validation.blocking?.length ? `${f.name}: ${asset.validation.blocking[0].message}` : `${f.name} needs ${asset.validation.needs === 'remux' ? 'repackaging' : 're-encoding'}; it will be converted automatically.`, asset.validation.blocking?.length ? 'err' : 'ok');
      } catch (e) { fail(e); }
      uploads.delete(f.name); drawLive();
    }
  }
  const pick = (accept, multiple, cb) => { const i = h('input', { type: 'file', accept, multiple, onchange: () => cb([...i.files]) }); i.click(); };

  // ---------- actions ----------
  async function confirmPublish(p) {
    if (await confirmDialog({ title: p.kind === 'trial' ? 'Publish this Trial Reel now?' : 'Publish this Reel now?', message: `It goes to @${conn?.username || 'your account'} immediately through the official API.`, confirm: 'Publish' })) act(p, 'publish');
  }
  async function act(p, name, body = {}) {
    await flush(p);
    try {
      const r = await withLiveConfirm((confirm) => post(`/api/posts/${p.id}/${name}`, { ...body, confirm }), name === 'publish' ? 'Instazap will publish this Reel now.' : 'Instazap will publish this Reel at the scheduled time.');
      if (!r) return;
      toast({ publish: 'Publishing started', schedule: `Scheduled for ${r.post.scheduledLocal?.replace('T', ' ')} (${tz})`, verify: 'Verification started. Nothing will be published.' }[name] || 'Done');
      await refresh(); ctx.refreshSummary();
      const warn = r.preflight?.warnings || [];
      if (name === 'schedule' && warn.length) modal({ title: 'Scheduled, with things to check', body: h('div.stack-sm', {}, warn.map((w) => h('div.callout.warn', {}, icon('alert'), h('div', {}, h('b', {}, w.label), h('p.t2', {}, w.detail))))), actions: [{ label: 'Got it', cls: 'primary' }] });
    } catch (e) { fail(e); }
  }
  async function runChecks(p, local) {
    await flush(p);
    try {
      const r = await get(`/api/preflight?post=${encodeURIComponent(p.id)}${local ? `&local=${encodeURIComponent(local)}` : ''}`);
      modal({ title: r.ok ? (r.warnings.length ? 'Ready, with things to watch' : 'Ready to publish') : 'Not ready yet', body: h('div.stack', {}, preflightList(r), r.retryAt ? h('div.sm.muted', {}, `A temporary limit. Instazap tries again by itself at ${tzFmt(r.retryAt, tz, { dateStyle: 'medium', timeStyle: 'short' })}.`) : null, h('div.sm.muted', {}, 'These checks run again right before the post goes out. Nothing is published by running them.')), actions: [{ label: 'Close', cls: 'primary' }] });
    } catch (e) { fail(e); }
  }
  const verify = (p) => confirmDialog({ title: 'Verify with Meta?', message: 'This uploads the video to Instagram through a temporary link and creates a container with your current settings, then stops. It does not publish. It shows whether Trial Reels, your tunnel and the video are accepted.', confirm: 'Run verification' }).then((ok) => ok && act(p, 'verify'));

  // ---------- views ----------
  const dz = h('div.drop', { tabindex: 0, role: 'button', 'aria-label': 'Add videos', onclick: () => pick('video/*,.mkv,.mov', true, addFiles), onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick('video/*,.mkv,.mov', true, addFiles)),
    ondragover: (e) => { e.preventDefault(); dz.classList.add('over'); }, ondragleave: () => dz.classList.remove('over'), ondrop: (e) => { e.preventDefault(); dz.classList.remove('over'); addFiles([...e.dataTransfer.files]); } });
  const queueBox = h('div'), editorBox = h('div'), previewBox = h('div.preview'), bulkBox = h('div');

  function drawLive() {
    dz.replaceChildren(icon('upload'), h('b', { style: { fontWeight: 500, color: 'var(--text)' } }, 'Drop videos here or click to browse'),
      h('span.sm', {}, 'MP4, MOV, M4V, MKV, WebM or AVI. Several at once is fine. Files stay on this PC.'),
      ...[...uploads].map(([n, u]) => h('div.row', { style: { width: '100%', maxWidth: '420px' } }, h('span.trunc.sm', { style: { width: '160px', textAlign: 'left' } }, n), h('div.bar.grow', {}, h('i', { style: { width: `${Math.round(u.progress * 100)}%` } })), h('span.sm.muted', {}, u.phase))));
    drawQueue(); drawPreview();
    if (cur() && !isActive(cur().status) && !editorBox.contains(document.activeElement)) drawEditor(); else if (cur() && isActive(cur().status)) drawEditor();
  }
  function draw() { root.replaceChildren(h('div.pub', {}, h('div.stack', {}, dz, queueBox, bulkBox, editorBox), previewBox)); drawLive(); drawEditor(); drawBulk(); }

  function drawQueue() {
    if (!posts.length) { queueBox.replaceChildren(); return; }
    queueBox.replaceChildren(h('div.panel', {}, h('div.ph', {}, h('h2', {}, `Working set · ${posts.length}`), h('label.row.sm.t2', {}, h('input.check', { type: 'checkbox', checked: checked.size === posts.filter(editable).length && checked.size > 0, onchange: (e) => { checked = new Set(e.target.checked ? posts.filter(editable).map((p) => p.id) : []); drawQueue(); drawBulk(); } }), 'Select all')),
      h('div', { style: { padding: '8px' } }, posts.map((p) => {
        const r = h('div.qitem', { 'aria-current': String(p.id === sel), onclick: (e) => { if (e.target.closest('input')) return; sel = p.id; detail = null; refresh(); } },
          h('input.check', { type: 'checkbox', checked: checked.has(p.id), disabled: !editable(p), 'aria-label': 'Select', onchange: (e) => { e.target.checked ? checked.add(p.id) : checked.delete(p.id); drawBulk(); } }), thumbEl(p),
          h('div.grow', {}, h('div.trunc', {}, p.caption || p.asset?.name || 'Untitled'), h('div.row.sm.wrap', { style: { gap: '8px' } }, statusBadge(p.status), kindBadge(p), p.experiment ? h('span.badge', { 'data-tip': 'Part of an A/B experiment' }, icon('flask'), p.experiment.label) : null, p.asset ? h('span.timecode', {}, dur(p.asset.probe?.duration)) : null)),
          p.progress != null && isActive(p.status) ? h('span.timecode', {}, `${Math.round(p.progress * 100)}%`) : null);
        contextMenu(r, () => [{ label: 'Duplicate', icon: 'copy', run: async () => { await post(`/api/posts/${p.id}/duplicate`); refresh(); } }, p.status === 'failed' ? { label: 'Retry safely', icon: 'refresh', run: async () => { await post(`/api/posts/${p.id}/retry`); refresh(); } } : null, '-', { label: 'Delete', icon: 'trash', danger: true, disabled: !editable(p) || p.status === 'scheduled', run: () => del(p) }].filter(Boolean));
        return r;
      }))));
  }
  async function del(p) { if (await confirmDialog({ title: 'Delete this post?', message: 'The post is removed. The video file stays in your library folder.', confirm: 'Delete', danger: true })) { try { await api('DELETE', `/api/posts/${p.id}`); checked.delete(p.id); await refresh(); } catch (e) { fail(e); } } }

  function drawPreview() {
    const p = cur();
    const src = p?.asset ? `/api/assets/${p.asset.id}/video` : null;
    previewBox.replaceChildren(
      h('div.phone', {}, src ? [h('video', { src, poster: p.thumbAssetId ? `/api/assets/${p.thumbAssetId}/thumb` : p.asset.hasThumb ? `/api/assets/${p.asset.id}/thumb` : null, controls: true, loop: true, playsinline: true, preload: 'metadata', muted: true }), h('div.tag', {}, p.kind === 'trial' ? 'Trial reel' : 'Reel'), h('div.shade', { style: { pointerEvents: 'none' } }, h('b', {}, `@${conn?.username || 'account'}`), h('p', {}, p.caption || 'Your caption appears here'))] : h('div.none', {}, 'Add a video to preview the Reel')),
      p ? h('div.sm.muted', { style: { textAlign: 'center', maxWidth: '288px' } }, p.kind === 'trial' ? 'Trial Reels are shown first to people who do not follow you. Preview is approximate.' : 'Preview is approximate.') : null);
  }

  async function bulkApply(patch) {
    const { results } = await api('POST', '/api/posts/bulk', { ids: [...checked], patch });
    const bad = results.filter((r) => !r.ok);
    if (bad.length) toast(`${bad.length} of ${results.length} could not be changed: ${bad[0].error}`, 'err'); else toast('Applied');
    refresh();
  }
  function drawBulk() {
    const ids = [...checked].filter((id) => posts.some((p) => p.id === id));
    if (ids.length < 2) { bulkBox.replaceChildren(); return; }
    const first = posts.find((p) => p.id === ids[0]);
    const startDate = toLocalInput(Date.now() + 864e5, tz).slice(0, 10);
    bulkBox.replaceChildren(h('div.panel', {}, h('div.ph', {}, h('h2', {}, `${ids.length} selected`), h('button.btn.ghost.xs', { onclick: () => { checked.clear(); drawQueue(); drawBulk(); } }, 'Clear')),
      h('div.pb.stack', {},
        h('div.row.wrap', {}, h('span.t2', {}, 'Apply to all:'),
          segmented([['trial', 'Trial Reel'], ['reel', 'Regular']], first.kind, async (v) => { bulkApply({ kind: v }); }),
          segmented([['MANUAL', 'Manual graduation'], ['SS_PERFORMANCE', 'Automatic']], first.graduation, async (v) => { bulkApply({ graduation: v }); })),
        h('div.row.wrap', {}, h('button.btn', { onclick: () => bulkSchedule(ids, startDate) }, icon('calendar'), 'Distribute across days…'), h('button.btn', { onclick: () => bulkSequential(ids) }, icon('clock'), 'Publish one by one with a delay…')))));
  }
  function bulkSchedule(ids, startDate) {
    const d = h('input.input', { type: 'date', value: startDate }), t = h('input.input.mono', { value: '09:00, 18:00' }), iv = h('input.input', { type: 'number', min: 1, placeholder: 'Optional' });
    modal({ title: `Schedule ${ids.length} Reels`, body: [h('p', {}, `Reels are spread across days at these times (${tz}). Or use a fixed interval instead.`), field('First day', d), field('Times of day', t, 'Comma separated, 24-hour. The first Reel takes the first slot.'), field('Or: minutes between posts', iv, 'Overrides the daily times.')],
      actions: [{ label: 'Cancel' }, { label: 'Schedule', cls: 'primary', keep: true, onClick: async (close) => {
        try {
          const r = await withLiveConfirm((confirm) => post('/api/posts/bulk-schedule', { ids, startDate: d.value, times: t.value.split(',').map((s) => s.trim()).filter(Boolean), intervalMin: iv.value ? +iv.value : undefined, confirm }), `Instazap will publish ${ids.length} Reels at the scheduled times.`);
          if (!r) return false; close(); summary(r); checked.clear(); refresh(); ctx.refreshSummary();
        } catch (e) { fail(e); return false; }
      } }] });
  }
  async function bulkSequential(ids) {
    const gap = (await get('/api/settings')).settings.bulk_delay_min;
    const iv = h('input.input', { type: 'number', min: 1, value: gap });
    modal({ title: 'Publish one by one', body: [h('p', {}, 'The first Reel goes out in about a minute, the rest follow with this delay between them.'), field('Minutes between posts', iv)],
      actions: [{ label: 'Cancel' }, { label: 'Start', cls: 'primary', keep: true, onClick: async (close) => {
        try { const r = await withLiveConfirm((confirm) => post('/api/posts/bulk-schedule', { ids, startNow: true, intervalMin: +iv.value, confirm }), `Instazap will publish ${ids.length} Reels in sequence.`); if (!r) return false; close(); summary(r); checked.clear(); refresh(); ctx.refreshSummary(); } catch (e) { fail(e); return false; }
      } }] });
  }
  const summary = (r) => modal({ title: 'Scheduling result', body: [...(r.warnings || []).map((w) => h('div.callout.warn', {}, icon('alert'), w)), ...r.results.map((x) => h('div.row.sp', {}, h('span.mono.sm', {}, x.id.slice(0, 8)), x.ok ? h('span.pos', {}, x.local.replace('T', ' ')) : h('span.neg', {}, x.error)))], actions: [{ label: 'Done', cls: 'primary' }] });

  function drawEditor() {
    const p = cur();
    if (!p) { editorBox.replaceChildren(!posts.length ? empty('film', 'No videos yet', 'Drop a video above to start. Each video becomes its own Reel with its own caption, cover and schedule.') : null); return; }
    const ro = !editable(p);
    const probe = p.asset?.probe;
    const cp = campaign.get(p.id) || (campaign.set(p.id, { keywords: '', replies: '', dm: '', saved: false }), campaign.get(p.id));
    if (!cp.loaded && reply?.enabled) { cp.loaded = true; get(`/api/posts/${p.id}/campaign`).then(({ campaign: c }) => { if (c) { Object.assign(cp, { keywords: c.keywords.join(', '), replies: c.replies.join('\n'), dm: c.dm, saved: true }); if (cur()?.id === p.id) drawEditor(); } }); }
    const cap = h('textarea.input', { rows: 5, value: p.caption, disabled: ro, placeholder: 'Write a caption. #hashtags and @mentions work.', 'aria-label': 'Caption', oninput: (e) => { p.caption = e.target.value; count.textContent = `${p.caption.length} / 2200`; drawPreview(); queueSave(p, { caption: p.caption }); } });
    const count = h('span.sm.muted.mono', {}, `${p.caption.length} / 2200`);
    scheduleLocal ||= toLocalInput(Date.now() + 36e5, tz);
    const when = h('input.input.mono', { type: 'datetime-local', value: p.scheduledLocal || scheduleLocal, disabled: ro && p.status !== 'scheduled', onchange: (e) => { scheduleLocal = e.target.value; } });
    const issues = p.asset?.validation?.issues || [];
    editorBox.replaceChildren(h('div.panel', {},
      h('div.ph', {}, h('div.row', {}, h('h2', {}, p.asset?.name || 'Reel'), statusBadge(p.status)), h('div.row.sm.muted.mono', {}, probe ? `${probe.video.width}×${probe.video.height} · ${probe.video.fps.toFixed(0)} fps · ${probe.video.codec}/${probe.audio?.codec || 'no audio'} · ${dur(probe.duration)} · ${bytes(probe.size)}` : '')),
      h('div.pb.stack', {},
        p.error ? h('div.callout.bad', {}, icon('alert'), h('div', {}, h('b', {}, 'This did not publish'), h('p.t2', {}, p.error.message), p.kind === 'trial' ? h('p.sm.muted', {}, 'Instazap does not fall back to a regular Reel when a Trial Reel fails.') : null, p.status === 'failed' ? h('div.row', { style: { marginTop: '8px' } }, h('button.btn.xs', { onclick: async () => { await post(`/api/posts/${p.id}/retry`); toast('Retrying safely'); refresh(); } }, 'Retry safely'), p.error.kind === 'ambiguous' ? h('button.btn.xs', { onclick: () => markPublished(p) }, 'It is on Instagram') : null) : null)) : null,
        p.experiment ? h('div.callout', {}, icon('flask'), h('div.grow', {}, h('b', {}, `Variation ${p.experiment.label} of an experiment`), h('p.t2', {}, 'Caption, cover and time are shared with the other variations. Change them from the experiment.')), h('a.btn', { href: `#/experiments?id=${p.experiment.id}` }, 'Open')) : null,
        p.status === 'scheduled' && p.waitingUntil ? h('div.callout.warn', {}, icon('clock'), h('div', {}, h('b', {}, 'Waiting for a limit to clear'), h('p.t2', {}, p.step || '', ` Instazap tries again by itself at ${tzFmt(p.waitingUntil, tz, { dateStyle: 'medium', timeStyle: 'short' })}.`))) : null,
        isActive(p.status) || detail?.events?.length && ['failed', 'published'].includes(p.status) ? progressBlock(p) : null,
        h('div.row.sp.wrap', {}, h('div.lab', {}, 'Type'), segmented([['trial', 'Trial Reel', 'Shown to non-followers first'], ['reel', 'Regular Reel', 'Published to everyone']], p.kind, (v) => { p.kind = v; patch(p, { kind: v }); }, ro)),
        p.kind === 'trial'
          ? toggle('Graduate automatically', p.graduation === 'SS_PERFORMANCE' ? 'Meta shares it with everyone if it performs well (SS_PERFORMANCE)' : 'Off: stays a trial until you share it from the Instagram app (MANUAL)', p.graduation === 'SS_PERFORMANCE', (v) => { p.graduation = v ? 'SS_PERFORMANCE' : 'MANUAL'; patch(p, { graduation: p.graduation }); }, ro)
          : toggle('Also show in the Feed', 'share_to_feed is not available for Trial Reels', p.shareToFeed, (v) => { p.shareToFeed = v; patch(p, { shareToFeed: v }); }, ro),
        field('Caption', h('div.stack-sm', {}, cap, h('div.row.sp', {}, h('span.sm.muted', {}, 'Up to 30 hashtags and 20 mentions'), count))),
        h('div.row', {}, p.coverAssetId ? h('div.thumb.lg', { style: { backgroundImage: `url(/api/assets/${p.coverAssetId}/thumb)` } }) : h('div.thumb.lg', { style: { display: 'grid', placeItems: 'center' } }, icon('image')), h('div.grow', {}, h('div', {}, 'Cover image'), h('div.sm.muted', {}, p.coverAssetId ? 'Custom cover (JPEG, converted automatically)' : 'Automatic: the first frame')),
          h('button.btn', { disabled: ro, onclick: () => pick('image/*', false, async ([f]) => { const a = await addFiles([f], 'image'); if (a) patch(p, { coverAssetId: a.id }); }) }, 'Choose image'), p.coverAssetId ? h('button.btn.ghost', { disabled: ro, onclick: () => patch(p, { coverAssetId: null }) }, 'Remove') : null),
        issues.length ? h('div.stack-sm', {}, h('div.lab', {}, 'Instagram requirements'), issues.map((i) => h('div.issue', {}, h('span' + (i.severity === 'error' ? '.neg' : '.acc'), {}, icon(i.severity === 'error' ? 'x' : 'alert')), h('span.t2', {}, i.message, i.fix ? h('span.muted', {}, i.fix === 'remux' ? ' · repackage, no quality loss' : ' · re-encode') : null))),
          p.asset.validation.needs !== 'none' && !p.asset.validation.blocking?.length ? h('div.row', {}, h('button.btn', { disabled: ro, onclick: () => convertNow(p) }, icon('film'), p.asset.validation.needs === 'remux' ? 'Repackage now' : 'Convert now'), h('span.sm.muted', {}, 'Or leave it: Instazap converts automatically before publishing.')) : null) : null,
        h('div.row', { id: 'convert-progress' }),
        reply?.enabled ? h('details', {}, h('summary', { style: { cursor: 'pointer', color: 'var(--text2)' } }, `Auto-reply campaign${cp.keywords ? ` · ${cp.keywords}` : ''}`),
          h('div.stack', { style: { paddingTop: '12px' } },
            field('Trigger keywords', h('input.input', { value: cp.keywords, placeholder: 'BLENDER, blender', disabled: ro, oninput: (e) => { cp.keywords = e.target.value; } }), 'Comma separated. Empty means no campaign. The campaign goes live only after this Reel is published.'),
            field('Public reply (one variation per line)', h('textarea.input', { rows: 2, value: cp.replies, disabled: ro, placeholder: 'Sent you the link, check your DMs', oninput: (e) => { cp.replies = e.target.value; } })),
            field('Direct message', h('textarea.input', { rows: 3, value: cp.dm, disabled: ro, placeholder: 'Here is the file: …', oninput: (e) => { cp.dm = e.target.value; } }), 'Sent as a private reply to the comment. Instagram allows one per comment, within 7 days.'))) : null,
        !ro || p.status === 'scheduled' ? field(`Schedule (${tz})`, when, 'The app must stay running at this time for the post to go out.') : null),
      !ro || p.status === 'scheduled' ? h('div.sticky-actions', {},
        h('button.btn', { onclick: async () => { await flush(p); toast('Draft saved'); refresh(); } }, 'Save draft', h('kbd', {}, 'Ctrl S')),
        h('button.btn.ghost', { onclick: () => verify(p), 'data-tip': 'Uploads and processes at Meta, then stops. Nothing is published.' }, icon('shield'), 'Verify with Meta'),
        h('button.btn.ghost', { onclick: () => runChecks(p, when.value), 'data-tip': 'Checks your account, quota, tunnel, video, disk space and scheduler. Nothing is published.' }, icon('check'), 'Run checks'),
        h('span.grow'),
        h('button.btn', { disabled: !p.asset, onclick: () => act(p, 'schedule', { local: when.value }) }, icon('calendar'), p.status === 'scheduled' ? 'Update schedule' : 'Schedule'),
        h('button.btn.primary', { disabled: !p.asset || !conn?.connected, 'data-tip': conn?.connected ? null : 'Connect Instagram in Settings first', onclick: () => confirmPublish(p) }, icon('send'), p.kind === 'trial' ? 'Publish Trial Reel' : 'Publish Reel', h('kbd', {}, 'Ctrl ↵'))) : null));
  }
  function progressBlock(p) {
    const d = detail?.id === p.id ? detail : null;
    return h('div.stack-sm', {}, isActive(p.status) ? h('div.row', {}, h('span.spin'), h('span', {}, p.step || 'Working'), p.progress != null ? h('span.timecode', {}, `${Math.round(p.progress * 100)}%`) : null) : null,
      p.progress != null ? h('div.bar', {}, h('i', { style: { width: `${Math.round(p.progress * 100)}%` } })) : null,
      d ? h('ul.tl', {}, d.events.slice(-8).map((e) => h('li', {}, h('span.timecode', {}, tzFmt(e.ts, tz, { timeStyle: 'medium' })), h('span.t2', {}, e.message)))) : null);
  }
  async function convertNow(p) {
    try {
      const { jobId } = await post(`/api/assets/${p.asset.id}/convert`, {});
      const box = document.getElementById('convert-progress'); const bar = h('div.bar.grow', {}, h('i')); box?.replaceChildren(h('span.spin'), h('span.sm', {}, 'Converting'), bar);
      for (;;) {
        await sleep(700); const j = await get(`/api/jobs/${jobId}`); bar.firstChild.style.width = `${Math.round(j.progress * 100)}%`;
        if (j.status === 'done') { await patch(p, { assetId: j.result.asset.id }); toast(`Converted with ${j.result.encoder === 'copy' ? 'no re-encode' : j.result.encoder}`); await refresh(); return; }
        if (j.status === 'failed') throw new Error(j.error);
      }
    } catch (e) { fail(e); drawEditor(); }
  }
  function markPublished(p) {
    const id = h('input.input.mono', { placeholder: 'Instagram media id', inputmode: 'numeric' });
    modal({ title: 'Mark as published', body: [h('p', {}, 'Only do this if you can see the Reel on Instagram. Instazap checks the id with Meta first.'), field('Media id', id)], actions: [{ label: 'Cancel' }, { label: 'Verify and record', cls: 'primary', keep: true, onClick: async (close) => { try { await post(`/api/posts/${p.id}/mark-published`, { mediaId: id.value.trim() }); close(); refresh(); } catch (e) { fail(e); return false; } } }] });
  }

  // ---------- keyboard ----------
  const keys = (e) => {
    const typing = e.target.closest('input,textarea,select');
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); const p = cur(); if (p && editable(p)) flush(p).then(() => toast('Draft saved')); }
    else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { const p = cur(); if (p && editable(p) && p.asset) confirmPublish(p); }
    else if (e.key === 'n' && !typing && !e.ctrlKey) { e.preventDefault(); pick('video/*,.mkv,.mov', true, addFiles); }
  };
  document.addEventListener('keydown', keys); ctx.onCleanup(() => document.removeEventListener('keydown', keys));

  root.replaceChildren(loading());
  reply = await get('/api/autoreply').catch(() => null);
  await refresh();
  ctx.poll(async () => { if (posts.some((p) => isActive(p.status)) || uploads.size === 0 && cur() && isActive(cur().status)) { try { await refresh(true); } catch { /* transient */ } } }, 2000);
}
