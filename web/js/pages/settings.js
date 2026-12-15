import { confirmDialog, fail, field, get, h, icon, post, api, sec, segmented, select, sleep, toast, toggle, tzFmt, loading } from '../lib.js';

export default async function settings(ctx) {
  const root = ctx.root;
  let conn, cfg, tools, tunnel, tz = [], testResult = null, replacing = false, busy = null;
  const put = async (patch, quiet) => { try { const r = await api('PUT', '/api/settings', patch); cfg = r.settings; if (!quiet) toast('Saved'); if ('theme' in patch) document.documentElement.dataset.theme = patch.theme; if ('timezone' in patch) ctx.refreshSummary(); } catch (e) { fail(e); await load(); } };
  async function load() {
    [conn, { settings: cfg }, tools, tunnel] = await Promise.all([get('/api/connection'), get('/api/settings'), get('/api/tools'), get('/api/tunnel')]);
    if (!tz.length) tz = (await get('/api/meta')).timezones;
    draw();
  }

  // ----- connection -----
  const tokenIn = h('input.input.mono', { type: 'password', placeholder: 'Paste access token', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Access token' });
  const verIn = h('input.input.mono', { value: 'v27.0', 'aria-label': 'API version' });
  const hostIn = select([['', 'Detect from token'], ['graph.facebook.com', 'graph.facebook.com (Facebook / Unified Login)'], ['graph.instagram.com', 'graph.instagram.com (Instagram Login)']], '', () => {});
  const idIn = h('input.input.mono', { placeholder: 'Optional. Discovered automatically when possible', 'aria-label': 'Instagram user ID', autocomplete: 'off' });
  const eye = h('button.btn.icon', { type: 'button', 'aria-label': 'Show token', 'data-tip': 'Show or hide token', onclick: () => { const s = tokenIn.type === 'password'; tokenIn.type = s ? 'text' : 'password'; eye.setAttribute('aria-label', s ? 'Hide token' : 'Show token'); eye.replaceChildren(icon(s ? 'eyeoff' : 'eye')); } }, icon('eye'));

  const body = () => ({ token: tokenIn.value.trim() || undefined, version: verIn.value.trim() || undefined, host: hostIn.value || undefined, igUserId: idIn.value.trim() || undefined });
  async function runTest() {
    busy = 'test'; draw();
    try { testResult = await post('/api/connection/test', body()); if (testResult.needsSelection) toast('This token can access several accounts. Choose one below.'); }
    catch (e) { testResult = null; fail(e); }
    busy = null; draw();
  }
  async function save() {
    busy = 'save'; draw();
    try {
      conn = await post('/api/connection/save', { ...body(), igUserId: idIn.value.trim() || testResult?.selected?.id || undefined });
      tokenIn.value = ''; testResult = null; replacing = false; toast(`Connected as @${conn.username}`); ctx.refreshSummary();
      cfg = (await get('/api/settings')).settings;
    } catch (e) { fail(e); }
    busy = null; draw();
  }
  const steps = () => testResult && h('div.stack-sm', {},
    h('ul.steps', {}, testResult.steps.map((s) => h('li', {}, h('span' + (s.ok ? '.pos' : '.neg'), {}, icon(s.ok ? 'check' : 'x')), h('div', {}, h('b', { style: { fontWeight: 500 } }, s.name), h('div.t2', {}, s.detail))))),
    testResult.accounts?.length > 1 || testResult.needsSelection ? h('div.stack-sm', {}, h('div.lab', {}, 'Choose the account to publish to'), testResult.accounts.map((a) => h('label.row', { style: { padding: '8px', border: '1px solid var(--line)', borderRadius: '8px', cursor: 'pointer' } }, h('input.check', { type: 'radio', name: 'acct', checked: testResult.selected?.id === a.id, onchange: () => { idIn.value = a.id; runTest(); } }), a.picture ? h('img', { src: a.picture, alt: '', width: 24, height: 24, style: { borderRadius: '50%' }, referrerpolicy: 'no-referrer' }) : null, h('b', { style: { fontWeight: 500 } }, `@${a.username}`), h('span.mono.muted', {}, a.id)))) : null,
    testResult.permissions ? h('div.stack-sm', {}, h('div.lab', {}, 'Permissions'), testResult.permissions.map((p) => h('div.row.sp', {}, h('span.mono', {}, p.name), h('span.row', {}, h('span.muted.sm', {}, p.purpose + (p.optional ? ' (optional)' : '')), h('span.badge' + (p.state === 'granted' ? '.pos' : p.state === 'missing' ? (p.optional ? '' : '.neg') : ''), {}, p.state))))) : null,
    testResult.info && !testResult.info.valid ? h('div.callout.bad', {}, icon('alert'), 'Meta says this token is not valid. Generate a new one.') : null);

  const connectedCard = () => h('div.stack', {},
    h('div.row', { style: { gap: '12px' } }, conn.picture ? h('img', { src: conn.picture, alt: '', width: 40, height: 40, style: { borderRadius: '50%' }, onerror: (e) => e.target.remove(), referrerpolicy: 'no-referrer' }) : h('div.thumb', { style: { borderRadius: '50%', width: '40px', height: '40px' } }),
      h('div.grow', {}, h('div', { style: { fontSize: '16px', fontWeight: 500 } }, `@${conn.username}`), h('div.mono.muted.sm', {}, `${conn.igUserId} · Graph ${conn.version} · ${conn.host}`)), h('span.badge.pos', {}, h('span.dot.on'), 'Connected')),
    conn.tokenInfo ? h('div.sm.t2', {}, [conn.tokenInfo.type, conn.tokenInfo.expiresAt ? `expires ${new Date(conn.tokenInfo.expiresAt * 1000).toISOString().slice(0, 10)}` : 'does not expire', `checked ${tzFmt(conn.tokenInfo.checkedAt, cfg.timezone)}`].filter(Boolean).join(' · ')) : null,
    h('div.sm.muted', {}, `Token stored with ${conn.storage}. It is never sent to this page.`),
    h('div.row.wrap', {},
      h('button.btn', { disabled: busy, onclick: async () => { busy = 'test'; draw(); try { testResult = await post('/api/connection/test', {}); } catch (e) { fail(e); } busy = null; draw(); } }, busy === 'test' ? h('span.spin') : icon('refresh'), 'Test connection'),
      h('button.btn', { onclick: () => { replacing = !replacing; draw(); } }, 'Replace token'),
      h('button.btn.danger', { onclick: async () => { if (await confirmDialog({ title: 'Disconnect Instagram?', message: 'The stored token is deleted from this PC. Drafts and history stay. Scheduled posts will fail until you reconnect.', confirm: 'Disconnect', danger: true })) { await post('/api/connection/disconnect'); testResult = null; toast('Disconnected'); ctx.refreshSummary(); load(); } } }, 'Disconnect')),
    replacing ? form() : null, steps());
  const form = () => h('div.stack', {},
    h('div.callout', {}, icon('info'), h('div', {}, 'Use an Instagram or system-user access token with ', h('span.mono', {}, 'instagram_basic'), ' and ', h('span.mono', {}, 'instagram_content_publish'), '. Add ', h('span.mono', {}, 'instagram_manage_insights'), ' for Analytics, and ', h('span.mono', {}, 'instagram_manage_comments'), ' (plus ', h('span.mono', {}, 'instagram_manage_messages'), ' for DMs) if you will use Auto-Reply, which uses this account automatically. New to Meta apps? See ', h('a', { href: '#/help' }, 'Help'), '.')),
    field('Access token', h('div.with-btn', {}, tokenIn, eye)),
    h('div', { style: { display: 'grid', gridTemplateColumns: '120px 1fr', gap: '12px' } }, field('API version', verIn), field('API host', hostIn)),
    field('Instagram user ID', idIn, 'Leave empty to discover the accounts this token can reach.'),
    h('div.row', {}, h('button.btn', { disabled: busy, onclick: runTest }, busy === 'test' ? h('span.spin') : icon('bolt'), 'Test connection'),
      h('button.btn.primary', { disabled: busy || (testResult && !testResult.ok), onclick: save }, busy === 'save' ? h('span.spin') : null, 'Save configuration')),
    steps());

  // ----- tools & tunnel -----
  async function install(name) {
    try {
      const { jobId } = await post('/api/tools/install', { name });
      const logEl = h('pre.code', {}, 'Starting winget…'); const box = document.getElementById('install-log'); box?.replaceChildren(logEl);
      for (;;) { await sleep(1000); const j = await get(`/api/jobs/${jobId}`); logEl.textContent = j.log.slice(-8).join('\n') || 'Working…'; if (j.status !== 'running') { toast(j.status === 'done' ? `${name} installed` : `Install failed: ${j.error}`, j.status === 'done' ? 'ok' : 'err'); break; } }
      load();
    } catch (e) { fail(e); }
  }
  const tunnelState = () => h('div.row', {}, h('span.dot' + (tunnel.status === 'running' ? '.on' : tunnel.status === 'error' ? '.bad' : tunnel.status === 'starting' ? '.warn' : '')),
    h('div.grow', {}, h('div', {}, tunnel.status === 'running' ? `Running via ${tunnel.provider}` : tunnel.status === 'starting' ? 'Starting…' : tunnel.status === 'error' ? 'Error' : 'Stopped'), tunnel.url ? h('div.mono.sm.muted.trunc', {}, tunnel.url) : null, tunnel.note ? h('div.sm.t2', {}, tunnel.note) : null, tunnel.error ? h('div.sm.neg', {}, tunnel.error) : null),
    tunnel.status === 'running' || tunnel.note ? h('button.btn', { onclick: async () => { tunnel = await post('/api/tunnel/stop'); draw(); } }, 'Stop') : h('button.btn', { disabled: tunnel.status === 'starting', onclick: async () => { tunnel = { ...tunnel, status: 'starting' }; draw(); tunnel = await post('/api/tunnel/start'); draw(); } }, 'Start'));

  function draw() {
    if (!conn) return;
    root.replaceChildren(h('div.seclist', {},
      sec('Instagram connection', 'Used for publishing, analytics and Auto-Reply. Auto-Reply can use its own token instead.', conn.connected ? connectedCard() : form()),
      sec('Publishing defaults', 'Applied to new drafts. You can change each Reel individually.',
        toggle('Trial Reel by default', 'Shown first to non-followers', cfg.default_trial, (v) => put({ default_trial: v })),
        field('Default graduation', segmented([['MANUAL', 'Manual', 'Stay a trial until you share it from the Instagram app'], ['SS_PERFORMANCE', 'Automatic', 'Meta shares it with everyone if it performs well']], cfg.default_graduation, (v) => put({ default_graduation: v }))),
        toggle('Regular Reels also appear in the Feed', 'Not available for Trial Reels', cfg.default_share_to_feed, (v) => put({ default_share_to_feed: v }))),
      sec('Schedule', 'The app must be running at the scheduled time for a post to publish.',
        field('Timezone', h('div', {}, h('input.input', { list: 'tzlist', value: cfg.timezone, onchange: (e) => put({ timezone: e.target.value }) }), h('datalist', { id: 'tzlist' }, tz.map((z) => h('option', { value: z }))))),
        field('If a post was missed while the app was closed', select([['publish_late', 'Publish it late'], ['fail', 'Mark it failed so I can decide']], cfg.missed_policy, (v) => put({ missed_policy: v }))),
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' } },
          field('Late grace (minutes)', h('input.input', { type: 'number', min: 0, max: 1440, value: cfg.missed_grace_min, onchange: (e) => put({ missed_grace_min: +e.target.value }) }), 'Later than this counts as missed.'),
          field('Default bulk interval (minutes)', h('input.input', { type: 'number', min: 1, max: 1440, value: cfg.bulk_delay_min, onchange: (e) => put({ bulk_delay_min: +e.target.value }) })))),
      sec('Analytics', 'Refresh from Instagram works through the Reels one at a time in the background, even while you are on another page.',
        toggle('Only refresh the newest Reels', cfg.analytics_limit_enabled ? 'Older Reels keep the numbers they already have' : 'Off: every Reel is refreshed', cfg.analytics_limit_enabled, async (v) => { await put({ analytics_limit_enabled: v }, true); draw(); }),
        cfg.analytics_limit_enabled ? field('Number of newest Reels', h('input.input', { type: 'number', min: 1, max: 1000, value: cfg.analytics_limit, onchange: (e) => put({ analytics_limit: +e.target.value }) })) : null),
      sec('Video processing', 'FFmpeg inspects every upload. Incompatible videos can be converted automatically.',
        h('div.row', {}, h('span.dot' + (tools.ffmpeg && tools.ffprobe ? '.on' : '.bad')), h('div.grow', {}, tools.ffmpeg && tools.ffprobe ? 'FFmpeg and FFprobe found' : 'FFmpeg is missing'), !tools.ffmpeg && tools.platform === 'win32' ? h('button.btn', { onclick: () => install('ffmpeg') }, 'Install with winget') : null),
        h('div#install-log'),
        toggle('Convert incompatible videos automatically', 'Compliant videos are never re-encoded', cfg.auto_convert, (v) => put({ auto_convert: v })),
        h('div.grid3', {},
          field('Max width', select([[720, '720'], [1080, '1080'], [1440, '1440'], [1920, '1920']].map(([v, l]) => [String(v), l]), String(cfg.convert_max_width), (v) => put({ convert_max_width: +v }))),
          field('Quality', select([['high', 'High'], ['balanced', 'Balanced'], ['small', 'Small file']], cfg.convert_quality, (v) => put({ convert_quality: v }))),
          field('Encoder', select([['auto', 'Auto'], ['nvenc', 'NVIDIA NVENC'], ['cpu', 'CPU (x264)']], cfg.convert_hwaccel, (v) => put({ convert_hwaccel: v })), tools.nvenc ? 'NVENC available' : 'NVENC not available; CPU is used'))),
      sec('Public tunnel', 'Instagram downloads each video from a temporary link. Only that link is exposed; the dashboard and your files never are.',
        field('Provider', select([['cloudflared', 'Cloudflare quick tunnel (free, no account)'], ['ngrok', 'ngrok (uses your installed ngrok)'], ['manual', 'My own https URL']], cfg.tunnel_provider, async (v) => { await put({ tunnel_provider: v }); draw(); })),
        cfg.tunnel_provider === 'manual' ? h('div.stack', {}, field('Public base URL', h('input.input.mono', { value: cfg.public_base_url, placeholder: 'https://media.example.com', onchange: (e) => put({ public_base_url: e.target.value.trim() }) }), 'Must forward to this PC, port 4788.'),
          field('Cloudflare tunnel to run (optional)', h('input.input.mono', { value: cfg.cloudflare_tunnel_name, placeholder: 'instazap', onchange: (e) => put({ cloudflare_tunnel_name: e.target.value.trim() }) }), 'The name of a tunnel you made with cloudflared. Instazap starts it and points it at its media server. Leave empty if something else forwards the address.')) : null,
        cfg.tunnel_provider === 'cloudflared' && !tools.cloudflared ? h('div.row', {}, h('span.dot.bad'), h('div.grow', {}, 'cloudflared is not installed'), tools.platform === 'win32' ? h('button.btn', { onclick: () => install('cloudflared') }, 'Install with winget') : null) : null,
        cfg.tunnel_provider === 'ngrok' && !tools.ngrok ? h('div.callout.warn', {}, icon('alert'), 'ngrok was not found. Install it and add your authtoken, or choose another provider. A free ngrok account allows one agent session.') : null,
        tunnelState(),
        toggle('Start the tunnel when the app starts', 'Otherwise it starts on the first publish', cfg.autostart_tunnel, (v) => put({ autostart_tunnel: v }))),
      sec('Appearance', null, field('Theme', segmented([['dark', 'Dark'], ['light', 'Light']], cfg.theme, (v) => put({ theme: v }))))));
  }
  root.replaceChildren(loading());
  await load();
  ctx.poll(async () => { try { tunnel = await get('/api/tunnel'); if (!document.activeElement?.closest('input,select,textarea')) draw(); } catch { /* ignore */ } }, 5000);
}
