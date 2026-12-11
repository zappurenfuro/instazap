import { api, confirmDialog, modal, copyText, empty, fail, field, get, h, icon, loading, post, sec, toast, toggle } from '../lib.js';

export default async function autoReply(ctx) {
  const root = ctx.root;
  let cfg, camps = [], posts = [], showSeparate = false;
  async function load() { [cfg, { campaigns: camps }, { posts }] = await Promise.all([get('/api/autoreply'), get('/api/autoreply/campaigns'), get('/api/posts?filter=all')]); draw(); }
  const put = async (b, msg = 'Saved') => { try { cfg = await api('PUT', '/api/autoreply', b); toast(msg); draw(); ctx.refreshSummary(); } catch (e) { fail(e); } };
  const tok = h('input.input.mono', { type: 'password', autocomplete: 'off', placeholder: 'Access token for replies' });
  const sec_ = h('input.input.mono', { type: 'password', autocomplete: 'off', placeholder: 'App secret (verifies webhook signatures)' });

  function editor(c = {}) {
    const f = { name: c.name || '', keywords: (c.keywords || []).join(', '), match: c.match || 'contains', replies: (c.replies || []).join('\n'), dm: c.dm || '', postId: c.postId || '', mediaId: c.mediaId || '' };
    const bind = (k) => (e) => { f[k] = e.target.value; };
    const body = h('div.stack', {}, field('Name', h('input.input', { value: f.name, oninput: bind('name'), placeholder: 'Blender file giveaway' })),
      field('Trigger keywords', h('input.input', { value: f.keywords, oninput: bind('keywords'), placeholder: 'BLENDER, blender file' }), 'Comma separated. Matches whole words, ignoring case.'),
      field('Public reply (one variation per line)', h('textarea.input', { rows: 3, value: f.replies, oninput: bind('replies') }), 'Use {username} for the commenter. Leave empty to only send a DM.'),
      field('Direct message', h('textarea.input', { rows: 3, value: f.dm, oninput: bind('dm') }), 'Sent as a private reply to the comment (one per comment, within 7 days).'),
      field('Applies to', h('select.input', { onchange: (e) => { f.postId = e.target.value.startsWith('p:') ? e.target.value.slice(2) : ''; f.mediaId = e.target.value.startsWith('m:') ? e.target.value.slice(2) : ''; } },
        h('option', { value: '' }, 'Every post on the account'), posts.filter((p) => p.status !== 'canceled').map((p) => {
          const ig = p.source === 'instagram'; // posts that already existed on Instagram are targeted by their media id
          return h('option', { value: ig ? `m:${p.mediaId}` : `p:${p.id}`, selected: ig ? f.mediaId === p.mediaId : f.postId === p.id }, `${ig ? p.typeLabel : p.status === 'published' ? 'Published' : 'Draft'} · ${(p.caption || p.asset?.name || 'Untitled').slice(0, 50)}`);
        }))));
    return { f, body };
  }
  function openEditor(c) {
    const { f, body } = editor(c);
    (() => modal({ title: c ? 'Edit campaign' : 'New campaign', wide: true, body, actions: [{ label: 'Cancel' }, { label: 'Save campaign', cls: 'primary', keep: true, onClick: async (close) => { try { await post('/api/autoreply/campaigns', { id: c?.id, name: f.name, keywords: f.keywords.split(',').map((s) => s.trim()).filter(Boolean), match: f.match, replies: f.replies.split('\n'), dm: f.dm, postId: f.postId || null, mediaId: f.mediaId || null, enabled: c ? c.enabled : true }); close(); load(); } catch (e) { fail(e); return false; } } }] }))();
  }
  function draw() {
    tok.placeholder = cfg.hasToken ? 'Saved. Paste a new token to replace it' : 'Instagram access token for replies';
    root.replaceChildren(h('div.seclist', {},
      sec('Module', 'Optional. While off, Instazap does not answer webhooks, so your other host keeps receiving them.',
        toggle('Enable auto-reply and auto-DM', cfg.enabled ? 'Comments on your Reels are checked against your campaigns' : 'Off', cfg.enabled, (v) => put({ enabled: v }, v ? 'Auto-reply enabled' : 'Auto-reply disabled')),
        cfg.enabled && !cfg.ready ? h('div.callout.warn', {}, icon('alert'), cfg.hasAppSecret ? 'Connect an Instagram account in Settings to finish setup.' : 'Add your Meta app secret below to finish setup. The account and token come from Settings.') : null),
      sec('Credentials', cfg.usingConnected ? 'Uses the account connected in Settings, so there is nothing to paste twice.' : 'A separate token is saved here, so changing one never breaks the other.',
        cfg.usingConnected && !showSeparate
          ? h('div.row', {}, h('span.dot.on'), h('div.grow', {}, h('div', {}, `Using @${cfg.connected.username}`), h('div.mono.sm.muted', {}, `${cfg.igUserId} · token from Settings`)), h('button.btn', { onclick: () => { showSeparate = true; draw(); } }, 'Use a separate token'))
          : [!cfg.hasToken ? h('div.callout.warn', {}, icon('alert'), 'No Instagram account is connected. Connect one in Settings, or paste a token for replies here.') : null,
            field('Reply access token', tok, 'Needs instagram_manage_comments (and instagram_manage_messages for DMs).'),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 120px', gap: '12px' } }, field('Instagram account ID', h('input.input.mono', { id: 'ar-id', value: cfg.igUserId, placeholder: 'Account that receives comments' })), field('API version', h('input.input.mono', { id: 'ar-ver', value: cfg.version }))),
            cfg.connected.username ? h('div', {}, h('button.btn', { onclick: () => { showSeparate = false; put({ useConnected: true }, 'Using the connected account'); } }, `Use @${cfg.connected.username} from Settings instead`)) : null],
        field('App secret', sec_, cfg.hasAppSecret ? 'Saved. Paste a new one to replace it.' : 'From your Meta app (App settings > Basic, or the Instagram login section if it shows its own). Only used to check that webhooks really come from Meta.'),
        h('div.row', {}, h('button.btn.primary', { onclick: () => put({ replyToken: tok.value || undefined, appSecret: sec_.value || undefined, ...(document.getElementById('ar-id') ? { igUserId: document.getElementById('ar-id').value, version: document.getElementById('ar-ver').value } : {}) }, 'Saved').then(() => { tok.value = ''; sec_.value = ''; }) }, 'Save'),
          h('button.btn', { onclick: async () => { const r = await post('/api/autoreply/test'); toast(r.ok ? `Token works for @${r.username}` : r.error, r.ok ? 'ok' : 'err'); } }, 'Test'),
          cfg.hasOwnToken || cfg.hasAppSecret ? h('button.btn.danger', { onclick: async () => { if (await confirmDialog({ title: 'Delete reply credentials?', message: 'The separate reply token and the app secret are removed from this PC. The account connected in Settings is not touched.', confirm: 'Delete', danger: true })) put({ clearCredentials: true }, 'Credentials removed'); } }, 'Remove saved credentials') : null)),
      sec('Webhook', 'Point your Meta app at this callback only when you want Instazap to handle comments.',
        field('Verify token', h('div.with-btn', {}, h('input.input.mono', { readonly: true, value: cfg.verifyToken }), h('button.btn', { onclick: () => copyText(cfg.verifyToken) }, icon('copy'), 'Copy'))),
        field('Callback URL', cfg.webhookUrl ? h('div.with-btn', {}, h('input.input.mono', { readonly: true, value: cfg.webhookUrl }), h('button.btn', { onclick: () => copyText(cfg.webhookUrl) }, icon('copy'), 'Copy')) : h('div.t2', {}, 'Start the public tunnel in Settings to get a URL.')),
        h('div.callout.warn', {}, icon('alert'), h('span.t2', {}, 'Cloudflare quick tunnels get a new URL every launch, so Meta would need updating each time. For a stable callback use your own https domain or an ngrok static domain (Settings > Public tunnel). A Meta app has one callback URL per object, so switching back to your other host means changing it again in the Meta dashboard. Instazap never edits your Meta subscriptions.'))),
      h('div.callout', {}, icon('info'), h('span.t2', {}, cfg.trialNotice)),
      sec('Campaigns', null, h('div.row', { style: { justifyContent: 'flex-end' } }, h('button.btn.primary', { disabled: !cfg.enabled, onclick: () => openEditor() }, icon('plus'), 'New campaign')), camps.length ? h('div.panel', {}, h('table.t', {}, h('thead', {}, h('tr', {}, ['Campaign', 'Keywords', 'Status', ''].map((x) => h('th', {}, x)))), h('tbody', {}, camps.map((c) => h('tr', {},
        h('td', {}, h('div', {}, c.name), h('div.sm.muted', {}, c.postId ? 'Linked to a Reel' : c.mediaId ? `Media ${c.mediaId}` : 'Every post')), h('td.mono.sm', {}, c.keywords.join(', ')),
        h('td', { 'data-tip': c.status.text }, h('span.row', { style: { gap: '8px' } }, h('span.dot' + (c.status.state === 'active' ? '.on' : c.status.state === 'unverified' || c.status.state === 'pending' ? '.warn' : '')), h('span.sm', {}, { active: 'Active', unverified: 'Armed, unverified', pending: 'Waiting for publish', paused: 'Paused', module_off: 'Module off' }[c.status.state]))),
        h('td.r', {}, h('div.row', { style: { justifyContent: 'flex-end' } }, toggle('', null, c.enabled, async (v) => { await post('/api/autoreply/campaigns', { ...c, replies: c.replies, enabled: v }); load(); }), h('button.btn.ghost.xs', { onclick: () => openEditor(c) }, 'Edit'), h('button.btn.ghost.xs.icon', { 'aria-label': 'Delete campaign', onclick: async () => { if (await confirmDialog({ title: 'Delete campaign?', message: 'It stops answering comments immediately.', confirm: 'Delete', danger: true })) { await api('DELETE', `/api/autoreply/campaigns/${c.id}`); load(); } } }, icon('trash')))))))))
        : empty('reply', 'No campaigns', 'Create one here, or attach it while composing a Reel in the Publisher.'))));
  }
  root.replaceChildren(loading());
  await load();
}
