import { confirmDialog, empty, fail, field, get, h, icon, loading, modal, post, segmented, select, thumbEl, toast, toggle, toLocalInput, tzFmt, upload, statusBadge as postBadge, withLiveConfirm, api, dur } from '../lib.js';

const STATUS = { draft: ['Draft', ''], scheduled: ['Scheduled', ''], running: ['Running', ''], measuring: ['Measuring', ''], complete: ['Complete', '.pos'], attention: ['Needs attention', '.neg'], canceled: ['Canceled', ''] };
const badge = (s) => h('span.badge' + STATUS[s][1], {}, STATUS[s][0]);
const typeBadge = (e) => h('span.badge' + (e.kind === 'trial' ? '.trial' : ''), {}, e.kind === 'trial' ? 'Trial' : 'Regular');
const safeLink = (u) => (/^https:\/\/(www\.)?instagram\.com\//.test(u || '') ? u : null);
const editable = (p) => ['draft', 'scheduled', 'failed', 'canceled'].includes(p.status);
const SHORT = { dateStyle: 'medium', timeStyle: 'short' };

/** What the preflight found while scheduling, per variation. Shown only when there is something to read. */
function warnings(preflight) {
  const lines = (preflight || []).flatMap((c) => c.warnings.map((w) => `Variation ${c.label}: ${w}`));
  if (!lines.length) return;
  modal({ title: 'Scheduled, with things to check', body: h('div.stack-sm', {}, lines.map((l) => h('div.callout.warn', {}, icon('alert'), h('div', {}, l)))), actions: [{ label: 'Got it', cls: 'primary' }] });
}

export default async function experiments(ctx) {
  const id = ctx.params.get('id');
  return id ? detail(ctx, id) : list(ctx);
}

// ---------- list ----------
async function list(ctx) {
  const root = ctx.root;
  let data = await get('/api/experiments');
  const open = (id) => { location.hash = `#/experiments?id=${id}`; };
  ctx.actions(h('button.btn.primary', { onclick: () => create(data, open) }, icon('plus'), 'New experiment'));
  function draw() {
    const tz = data.timezone;
    root.replaceChildren(data.experiments.length ? h('div.panel', {}, h('table.t', {},
      h('thead', {}, h('tr', {}, ['Experiment', 'Type', 'Status', 'Result', 'When'].map((c) => h('th', {}, c)))),
      h('tbody', {}, data.experiments.map((e) => {
        const first = e.variants.find((v) => v.publishedAt)?.publishedAt || e.scheduledAt;
        return h('tr', { tabindex: 0, style: { cursor: 'pointer' }, onclick: () => open(e.id), onkeydown: (ev) => ev.key === 'Enter' && open(e.id) },
          h('td', {}, h('b', { style: { fontWeight: 500 } }, e.name), h('div.sm.muted', {}, `${e.variants.length} variations`)),
          h('td', {}, typeBadge(e)), h('td', {}, badge(e.status)),
          h('td.t2', {}, e.analysis.state === 'ready' ? e.analysis.summary : e.analysis.summary || '-'),
          h('td.muted', {}, first ? tzFmt(first, tz, SHORT) : '-'));
      })))) : empty('flask', 'No experiments yet', 'Post two or more versions of a Reel at the same time with the same caption and cover, then see which one Instagram shows to more people.', h('button.btn.primary', { onclick: () => create(data, open) }, icon('plus'), 'New experiment')));
  }
  draw();
  ctx.poll(async () => { data = await get('/api/experiments'); draw(); }, 15000);
}

// ---------- create ----------
function create(data, done) {
  const st = { kind: 'trial', graduation: 'MANUAL', feed: false, videos: [], cover: null, busy: 0 };
  const name = h('input.input', { placeholder: 'Hook test', maxlength: 80, 'aria-label': 'Name' });
  const caption = h('textarea.input', { rows: 4, placeholder: 'Caption shared by every variation. #hashtags and @mentions work.', 'aria-label': 'Caption' });
  const when = h('input.input.mono', { type: 'datetime-local', value: '', 'aria-label': 'Start' });
  const gap = h('input.input', { type: 'number', min: 0, max: 1440, value: 0, 'aria-label': 'Minutes between variations' });
  const metric = select(Object.entries(data.compare), 'views', () => {});
  const typeBox = h('div.stack-sm'), videoBox = h('div.stack-sm'), coverBox = h('div.row');
  const pick = (accept, multiple, cb) => { const i = h('input', { type: 'file', accept, multiple, onchange: () => cb([...i.files]) }); i.click(); };

  const drawType = () => typeBox.replaceChildren(
    segmented([['trial', 'Trial Reels', 'Shown to non-followers first'], ['reel', 'Regular Reels', 'Published to everyone']], st.kind, (v) => { st.kind = v; drawType(); }),
    st.kind === 'trial' ? toggle('Graduate automatically', 'Meta shares a Trial Reel with everyone if it performs well', st.graduation === 'SS_PERFORMANCE', (v) => { st.graduation = v ? 'SS_PERFORMANCE' : 'MANUAL'; }) : toggle('Also show in the Feed', 'share_to_feed is not available for Trial Reels', st.feed, (v) => { st.feed = v; }));
  const drawVideos = () => videoBox.replaceChildren(
    ...st.videos.map((v, i) => h('div.row', { style: { alignItems: 'flex-start' } }, thumbEl({ thumbAssetId: v.asset.hasThumb ? v.asset.id : null }),
      h('div.grow.stack-sm', {}, h('div.row.sp', {}, h('b', { style: { fontWeight: 500 } }, `Variation ${String.fromCharCode(65 + i)}`), h('span.sm.muted.trunc', {}, `${v.asset.name} · ${dur(v.asset.probe?.duration)}`)),
        h('input.input', { placeholder: 'Own caption (optional, otherwise the shared one)', value: v.own, 'aria-label': `Caption for variation ${String.fromCharCode(65 + i)}`, oninput: (e) => { v.own = e.target.value; } })),
      h('button.btn.ghost.xs.icon', { 'aria-label': `Remove variation ${String.fromCharCode(65 + i)}`, onclick: () => { st.videos.splice(i, 1); drawVideos(); } }, icon('x')))),
    st.busy ? h('div.row', {}, h('span.spin'), h('span.sm.muted', {}, 'Uploading')) : null,
    h('div.row', {}, h('button.btn', { disabled: st.videos.length >= 6, onclick: () => pick('video/*,.mkv,.mov', true, add) }, icon('plus'), 'Add videos'), h('span.sm.muted', {}, `${st.videos.length} of 2 to 6 added`)));
  async function add(files) {
    for (const f of files) {
      if (st.videos.length >= 6) { toast('An experiment compares at most 6 videos.', 'err'); break; }
      st.busy++; drawVideos();
      try { st.videos.push({ asset: await upload(f, 'video'), own: '' }); } catch (e) { fail(e); }
      st.busy--; drawVideos();
    }
  }
  const drawCover = () => coverBox.replaceChildren(st.cover ? h('div.thumb.lg', { style: { backgroundImage: `url(/api/assets/${st.cover.id}/thumb)` } }) : h('div.thumb.lg', { style: { display: 'grid', placeItems: 'center' } }, icon('image')),
    h('div.grow.sm.muted', {}, st.cover ? 'Custom cover for every variation' : 'Automatic: the first frame of each video'),
    h('button.btn', { onclick: () => pick('image/*', false, async ([f]) => { try { st.cover = await upload(f, 'image'); drawCover(); } catch (e) { fail(e); } }) }, 'Choose image'),
    st.cover ? h('button.btn.ghost', { onclick: () => { st.cover = null; drawCover(); } }, 'Remove') : null);
  drawType(); drawVideos(); drawCover();

  modal({
    title: 'New experiment', wide: true,
    body: h('div.stack', {},
      field('Name', name), typeBox,
      field('Videos', videoBox, 'Each video is one variation. They share the caption, cover and start time below.'),
      field('Caption', caption), field('Cover', coverBox),
      h('div.grid3', {}, field(`Start (${data.timezone})`, when, 'Leave empty to save as drafts.'), field('Minutes between variations', gap, '0 starts them together.'), field('Compare on', metric, 'Instagram numbers are read at 1, 6, 24 and 48 hours.'))),
    actions: [{ label: 'Cancel' }, { label: 'Create', cls: 'primary', keep: true, onClick: async (close) => {
      if (st.busy) { toast('Wait for the uploads to finish.', 'err'); return false; }
      try {
        const { experiment: ex } = await post('/api/experiments', { name: name.value, assetIds: st.videos.map((v) => v.asset.id), captions: st.videos.map((v) => v.own), caption: caption.value, kind: st.kind, graduation: st.graduation, shareToFeed: st.feed, coverAssetId: st.cover?.id || null, staggerMin: Number(gap.value) || 0, primaryMetric: metric.value });
        close();
        if (when.value) {
          try { const r = await withLiveConfirm((confirm) => post(`/api/experiments/${ex.id}/schedule`, { local: when.value, confirm }), 'Instazap will publish these Reels at the scheduled time.'); if (r) { toast('Experiment scheduled'); warnings(r.preflight); } } catch (e) { fail(e); }
        }
        done(ex.id);
      } catch (e) { fail(e); return false; }
    } }],
  });
}

// ---------- detail ----------
async function detail(ctx, id) {
  const root = ctx.root;
  let data;
  const load = async () => { data = await get(`/api/experiments/${id}`); draw(); };
  const act = async (fn, okText) => { try { await fn(); if (okText) toast(okText); await load(); } catch (e) { fail(e); } };

  function schedule(e) {
    const when = h('input.input.mono', { type: 'datetime-local', value: toLocalInput(Date.now() + 36e5, data.timezone) });
    modal({ title: e.status === 'draft' ? 'Schedule experiment' : 'Reschedule experiment', body: [h('p', {}, `All ${e.variants.filter((v) => editable(v.post)).length} unpublished variations start at this time${e.staggerMin ? `, ${e.staggerMin} minutes apart` : ''}. The app must be running then.`), field(`Start (${data.timezone})`, when)],
      actions: [{ label: 'Cancel' }, { label: 'Schedule', cls: 'primary', keep: true, onClick: async (close) => {
        try { const r = await withLiveConfirm((confirm) => post(`/api/experiments/${id}/schedule`, { local: when.value, confirm }), 'Instazap will publish these Reels at the scheduled time.'); if (!r) return false; close(); toast('Experiment scheduled'); warnings(r.preflight); await load(); } catch (er) { fail(er); return false; }
      } }] });
  }
  function edit(e) {
    const st = { kind: e.kind, graduation: e.graduation };
    const name = h('input.input', { value: e.name, maxlength: 80 }), caption = h('textarea.input', { rows: 4, value: e.caption });
    const typeBox = h('div.stack-sm');
    const drawType = () => typeBox.replaceChildren(segmented([['trial', 'Trial Reels'], ['reel', 'Regular Reels']], st.kind, (v) => { st.kind = v; drawType(); }), st.kind === 'trial' ? toggle('Graduate automatically', 'SS_PERFORMANCE', st.graduation === 'SS_PERFORMANCE', (v) => { st.graduation = v ? 'SS_PERFORMANCE' : 'MANUAL'; }) : null);
    drawType();
    modal({ title: 'Shared settings', body: h('div.stack', {}, field('Name', name), typeBox, field('Caption', caption, 'Variations with their own caption keep it.')),
      actions: [{ label: 'Cancel' }, { label: 'Save', cls: 'primary', keep: true, onClick: async (close) => { try { await api('PATCH', `/api/experiments/${id}`, { name: name.value, caption: caption.value, kind: st.kind, graduation: st.graduation }); close(); await load(); } catch (er) { fail(er); return false; } } }] });
  }

  function draw() {
    const e = data.experiment, a = e.analysis, tz = data.timezone;
    const started = e.variants.some((v) => !editable(v.post));
    const anyScheduled = e.variants.some((v) => v.post.status === 'scheduled');
    ctx.actions(
      e.variants.some((v) => v.post.status === 'published') ? h('button.btn', { onclick: () => act(async () => { const r = await post(`/api/experiments/${id}/refresh`, {}); toast(r.taken ? `Took ${r.taken} new reading${r.taken > 1 ? 's' : ''}` : 'Nothing is due yet'); }) }, icon('refresh'), 'Fetch numbers') : null,
      e.status !== 'canceled' && e.variants.some((v) => editable(v.post)) ? h('button.btn', { onclick: () => schedule(e) }, icon('calendar'), anyScheduled ? 'Reschedule' : 'Schedule') : null,
      !started && e.status !== 'canceled' ? h('button.btn', { onclick: () => edit(e) }, 'Edit') : null,
      anyScheduled ? h('button.btn', { onclick: async () => { if (await confirmDialog({ title: 'Cancel this experiment?', message: 'Scheduled variations will not be published. Anything already published stays on Instagram and keeps being measured.', confirm: 'Cancel experiment', cancel: 'Keep', danger: true })) act(() => post(`/api/experiments/${id}/cancel`), 'Canceled'); } }, 'Cancel experiment') : null,
      !e.variants.some((v) => ['published', 'validating', 'converting', 'preparing_upload', 'uploading', 'processing', 'ready_to_publish', 'publishing'].includes(v.post.status)) ? h('button.btn.ghost', { onclick: async () => { if (await confirmDialog({ title: 'Delete this experiment?', message: 'The experiment and its unpublished drafts are removed. Your video files stay in the library folder.', confirm: 'Delete', danger: true })) { try { await api('DELETE', `/api/experiments/${id}`); location.hash = '#/experiments'; } catch (er) { fail(er); } } } }, icon('trash'), 'Delete') : null);

    const leader = a.state === 'ready' && a.confidence !== 'tie' ? a.leader : null;
    root.replaceChildren(h('div.stack', {},
      h('div.row', {}, h('a.btn.ghost.xs', { href: '#/experiments' }, icon('left'), 'All experiments')),
      h('div.panel', {}, h('div.ph', {}, h('div.row', {}, h('h2', {}, e.name), badge(e.status), typeBadge(e)), h('div.row.sm.muted', {}, e.kind === 'trial' ? `Graduation: ${e.graduation === 'SS_PERFORMANCE' ? 'automatic' : 'manual'}` : 'Regular Reels', e.staggerMin ? ` · ${e.staggerMin} min apart` : '')),
        h('div.pb.row', { style: { alignItems: 'flex-start' } }, e.coverAssetId ? h('div.thumb.lg', { style: { backgroundImage: `url(/api/assets/${e.coverAssetId}/thumb)` } }) : null,
          h('div.grow.stack-sm', {}, h('div.t2', { style: { whiteSpace: 'pre-wrap' } }, e.caption || 'No shared caption'), h('div.sm.muted', {}, e.scheduledAt ? `Starts ${tzFmt(e.scheduledAt, tz, SHORT)}` : 'Not scheduled yet')))),
      e.note ? h('div.callout.warn', {}, icon('alert'), h('div', {}, e.note)) : null,
      result(e, a),
      h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'Variations'), h('div.row', {}, h('span.sm.muted', { style: { whiteSpace: 'nowrap' } }, 'Compare on'), select(Object.entries(data.compare), e.primaryMetric, (v) => act(() => api('PATCH', `/api/experiments/${id}`, { primaryMetric: v }))))),
        h('table.t', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Variation'), h('th', {}, 'Posted'), e.checkpoints.map((c) => h('th', {}, `${c} h`)))),
          h('tbody', {}, e.variants.map((v) => h('tr', { class: leader === v.label ? 'sel' : '' },
            h('td', {}, h('div.row', {}, thumbEl(v.post), h('div', {}, h('div.row', {}, h('b', { style: { fontWeight: 500 } }, `Variation ${v.label}`), leader === v.label ? h('span.badge.pos', {}, a.confidence === 'clear' ? 'Best' : 'Slightly ahead') : null), h('div.row', { style: { gap: '8px' } }, postBadge(v.post.status), v.ownCaption ? h('span.sm.muted', {}, 'own caption') : null, safeLink(v.permalink) ? h('a.sm', { href: v.permalink, target: '_blank', rel: 'noopener noreferrer' }, 'Open') : null)))),
            h('td.muted', {}, v.publishedAt ? tzFmt(v.publishedAt, tz, SHORT) : v.scheduledAt ? `Scheduled ${tzFmt(v.scheduledAt, tz, SHORT)}` : '-'),
            e.checkpoints.map((c) => cell(v.series[c], leader === v.label && a.checkpoint === c, tz))))))),
      a.table ? h('div.panel', {}, h('div.ph', {}, h('h2', {}, `All numbers at ${a.checkpoint} h`), h('span.sm.muted', {}, 'Only what Instagram returned; a dash means it returned nothing')),
        h('table.t', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Metric'), a.table.map((r) => h('th', {}, `Variation ${r.label}`)))),
          h('tbody', {}, Object.entries(data.compare).map(([k, label]) => h('tr', {}, h('td', {}, label), a.table.map((r) => h('td.mono', {}, r.display[k] ?? '-'))))))) : null));
  }
  function cell(s, win, tz) {
    if (s.state === 'ok') return h('td.mono' + (win ? '.pos' : ''), { style: win ? { fontWeight: 500 } : {} }, s.text);
    if (s.state === 'missed') return h('td.muted', { 'data-tip': 'Instazap was not running at this age, so there is no fair number for it.' }, 'missed');
    if (s.state === 'na') return h('td.muted', { 'data-tip': 'Instagram returned nothing for this metric.' }, 'n/a');
    return h('td.muted', {}, s.dueAt ? `due ${tzFmt(s.dueAt, tz, { dateStyle: 'short', timeStyle: 'short' })}` : '-');
  }
  function result(e, a) {
    if (a.state !== 'ready') return h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'Result')), h('div.pb.stack-sm', {}, h('div.t2', {}, a.summary), a.notes?.length ? a.notes.map((n) => h('div.sm.muted', {}, n)) : null,
      e.status === 'scheduled' || e.status === 'draft' ? null : h('div.sm.muted', {}, 'Numbers are read automatically while Instazap is open, at 1, 6, 24 and 48 hours after each Reel goes out.')));
    const tie = a.confidence === 'tie';
    return h('div.panel', {}, h('div.ph', {}, h('h2', {}, 'Result'), h('span.sm.muted', {}, `${data.compare[e.primaryMetric]} · at ${a.checkpoint} h`)),
      h('div.pb.stack', {}, h('div.row', {}, h('b', { style: { fontSize: '18px', fontWeight: 500 } }, tie ? 'Too close to call' : `Variation ${a.leader} is ${a.confidence === 'clear' ? 'ahead' : 'slightly ahead'}`), tie ? null : h('span.badge' + (a.confidence === 'clear' ? '.pos' : ''), {}, a.confidence === 'clear' ? 'Clear lead' : 'Small lead')),
        h('ul', { style: { margin: 0, paddingLeft: '18px', color: 'var(--text2)', display: 'grid', gap: '4px' } }, a.reasons.map((r) => h('li', {}, r))),
        a.notes.map((n) => h('div.callout.warn', {}, icon('info'), h('div', {}, n)))));
  }

  root.replaceChildren(loading());
  await load();
  ctx.poll(() => load().catch(() => {}), 15000);
}
