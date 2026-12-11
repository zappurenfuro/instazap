// OPTIONAL comment auto-reply + auto-DM module. Off by default. While it is off, /webhook returns 404 on the
// public server and no Meta subscription is touched, so another host can keep receiving your webhooks.
// It uses the account connected in Settings by default; a separate reply token can be saved to keep it independent.
// The app secret and verify token are its own.
import crypto from 'node:crypto';
import { MetaError, explain, withRetry } from './meta.js';
import { log, redact } from './redact.js';

const eq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function matchKeyword(text, keywords, mode = 'contains') {
  const t = (text || '').toLowerCase().trim();
  return keywords.some((k) => {
    const kw = k.trim().toLowerCase();
    if (!kw) return false;
    if (mode === 'exact') return t === kw;
    return new RegExp(`(^|[^\\p{L}\\p{N}])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(t);
  });
}

export function verifySignature(raw, header, appSecret) {
  if (!appSecret || !header?.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(raw).digest('hex');
  return eq(header.slice(7), expected);
}

const rowToCampaign = (r) => r && ({ id: r.id, name: r.name, keywords: JSON.parse(r.keywords), match: r.match_mode, replies: JSON.parse(r.reply_texts), dm: r.dm_text, enabled: !!r.enabled, postId: r.post_id, mediaId: r.media_id, createdAt: r.created_at });

export function createAutoReply({ db, settings, secrets, getReplyMeta, now = Date.now }) {
  const verifyToken = () => {
    if (!secrets.has('verify_token')) secrets.set('verify_token', crypto.randomBytes(18).toString('hex'));
    return secrets.get('verify_token');
  };
  const enabled = () => !!settings.get('autoreply_enabled');
  const accountId = () => settings.get('autoreply_ig_user_id') || settings.get('ig_user_id');
  const ready = () => enabled() && !!(secrets.get('reply_token') || secrets.get('publish_token')) && !!secrets.get('app_secret') && !!accountId();

  // ----- campaigns -----
  const list = () => db.prepare('SELECT * FROM campaigns ORDER BY created_at DESC').all().map(rowToCampaign);
  function save(c) {
    const keywords = (c.keywords || []).map((k) => k.trim()).filter(Boolean);
    if (!keywords.length) throw new Error('A campaign needs at least one trigger keyword.');
    if (!(c.replies || []).some((r) => r.trim()) && !(c.dm || '').trim()) throw new Error('Add a public reply, a DM, or both.');
    if ((c.dm || '').length > 1000) throw new Error('DM text is limited to 1000 characters.');
    const id = c.id || crypto.randomUUID();
    db.prepare(`INSERT INTO campaigns(id,name,keywords,match_mode,reply_texts,dm_text,enabled,post_id,media_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, keywords=excluded.keywords, match_mode=excluded.match_mode, reply_texts=excluded.reply_texts,
      dm_text=excluded.dm_text, enabled=excluded.enabled, post_id=excluded.post_id, media_id=excluded.media_id`)
      .run(id, c.name?.trim() || keywords[0], JSON.stringify(keywords), c.match === 'exact' ? 'exact' : 'contains', JSON.stringify((c.replies || []).map((r) => r.trim()).filter(Boolean)), (c.dm || '').trim(), c.enabled === false ? 0 : 1, c.postId || null, c.mediaId || null, now());
    return rowToCampaign(db.prepare('SELECT * FROM campaigns WHERE id=?').get(id));
  }
  const remove = (id) => db.prepare('DELETE FROM campaigns WHERE id=?').run(id);

  // ----- templates: a campaign's wording without the post it belongs to, so the same giveaway is typed once -----
  const rowToTemplate = (r) => ({ id: r.id, name: r.name, keywords: JSON.parse(r.keywords), match: r.match_mode, replies: JSON.parse(r.reply_texts), dm: r.dm_text });
  const templates = () => db.prepare('SELECT * FROM campaign_templates ORDER BY name COLLATE NOCASE').all().map(rowToTemplate);
  function saveTemplate(t) {
    const keywords = (t.keywords || []).map((k) => k.trim()).filter(Boolean);
    const replies = (t.replies || []).map((r) => r.trim()).filter(Boolean);
    const name = (t.name || '').trim() || keywords[0];
    if (!name) throw new Error('Give the template a name or at least one keyword.');
    if ((t.dm || '').length > 1000) throw new Error('DM text is limited to 1000 characters.');
    const dup = db.prepare('SELECT id FROM campaign_templates WHERE name=? COLLATE NOCASE').get(name); // saving under an existing name updates it
    const id = t.id || dup?.id || crypto.randomUUID();
    db.prepare(`INSERT INTO campaign_templates(id,name,keywords,match_mode,reply_texts,dm_text,created_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, keywords=excluded.keywords, match_mode=excluded.match_mode, reply_texts=excluded.reply_texts, dm_text=excluded.dm_text`)
      .run(id, name, JSON.stringify(keywords), t.match === 'exact' ? 'exact' : 'contains', JSON.stringify(replies), (t.dm || '').trim(), now());
    return rowToTemplate(db.prepare('SELECT * FROM campaign_templates WHERE id=?').get(id));
  }
  const removeTemplate = (id) => db.prepare('DELETE FROM campaign_templates WHERE id=?').run(id);
  /** A campaign created alongside a post becomes live once Instagram returns the media id. */
  const linkPublished = (post) => db.prepare('UPDATE campaigns SET media_id=? WHERE post_id=? AND media_id IS NULL').run(post.media_id, post.id);
  const status = (c) => {
    if (!enabled()) return { state: 'module_off', text: 'Auto-reply module is off' };
    if (!c.enabled) return { state: 'paused', text: 'Paused' };
    if (c.postId && !c.mediaId) return { state: 'pending', text: 'Waiting for the Reel to be published' };
    return { state: 'active', text: 'Active' };
  };

  // ----- webhook -----
  function webhook() {
    if (!enabled()) return null;
    return (req, res, raw, url) => {
      if (req.method === 'GET') {
        const q = url.searchParams;
        if (q.get('hub.mode') === 'subscribe' && ready_verify(q.get('hub.verify_token'))) { res.writeHead(200, { 'Content-Type': 'text/plain' }).end(q.get('hub.challenge') || ''); return; }
        res.writeHead(403).end(); return;
      }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      if (!verifySignature(raw, req.headers['x-hub-signature-256'], secrets.get('app_secret'))) {
        if (now() - lastReject > 60000) { lastReject = now(); log('error', 'webhook: rejected a request with a bad or missing signature (logged once a minute)'); }
        res.writeHead(401).end(); return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('EVENT_RECEIVED');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return; }
      processPayload(body).catch((e) => log('error', 'webhook processing failed', e));
    };
  }
  let lastReject = 0;
  const ready_verify = (t) => !!t && eq(t, verifyToken());

  async function processPayload(body) {
    if (body?.object !== 'instagram') return;
    const own = accountId();
    for (const entry of body.entry || []) for (const ch of entry.changes || []) {
      if (own && entry.id && String(entry.id) !== String(own)) continue; // another account subscribed to the same app
      if (ch.field === 'comments') await handleComment(ch.value || {}).catch((e) => log('error', 'comment handling failed', e));
    }
  }

  async function handleComment(v) {
    if (!ready()) return;
    const commentId = v.id || v.comment_id;
    const mediaId = v.media?.id;
    if (!/^[\w-]{1,64}$/.test(String(commentId)) || (mediaId && !/^[\w-]{1,64}$/.test(String(mediaId))) || v.parent_id) return; // only top-level comments: replying to replies would loop
    if (v.from?.id && v.from.id === accountId()) return; // never answer ourselves
    const campaign = list().find((c) => c.enabled && c.mediaId === mediaId && matchKeyword(v.text, c.keywords, c.match))
      || list().find((c) => c.enabled && !c.postId && !c.mediaId && matchKeyword(v.text, c.keywords, c.match));
    if (!campaign) return;
    const ins = db.prepare('INSERT OR IGNORE INTO reply_log(ts,campaign_id,comment_id,commenter,comment_text) VALUES(?,?,?,?,?)')
      .run(now(), campaign.id, commentId, v.from?.username || v.from?.id || '', (v.text || '').slice(0, 300));
    if (ins.changes === 0) return; // Meta redelivers: handle each comment once
    const setLog = (patch) => {
      const keys = Object.keys(patch);
      db.prepare(`UPDATE reply_log SET ${keys.map((k) => `${k}=?`).join(',')} WHERE comment_id=?`).run(...keys.map((k) => patch[k]), commentId);
    };
    const sent = db.prepare("SELECT COUNT(*) c FROM reply_log WHERE ts>? AND (reply_status='sent' OR dm_status='sent')").get(now() - 3600e3).c;
    if (sent >= settings.get('autoreply_max_per_hour')) { setLog({ reply_status: 'skipped', dm_status: 'skipped', error: 'Hourly safety limit reached' }); return; }

    const meta = getReplyMeta();
    const errors = [];
    const fill = (t) => t.replace(/\{username\}/g, v.from?.username || 'there');
    if (campaign.replies.length) {
      try { await withRetry(() => meta.replyToComment(commentId, fill(campaign.replies[Math.floor(Math.random() * campaign.replies.length)]))); setLog({ reply_status: 'sent' }); }
      catch (e) { setLog({ reply_status: 'failed' }); errors.push(`reply: ${explain(e)}`); }
    }
    if (campaign.dm) {
      try { await withRetry(() => meta.privateReply(commentId, fill(campaign.dm))); setLog({ dm_status: 'sent' }); }
      catch (e) { setLog({ dm_status: 'failed' }); errors.push(`dm: ${e instanceof MetaError ? explain(e) : redact(e.message)}`); }
    }
    if (errors.length) setLog({ error: errors.join(' | ') });
  }

  const logRows = (limit = 100) => db.prepare('SELECT * FROM reply_log ORDER BY id DESC LIMIT ?').all(limit);
  return { list, save, remove, templates, saveTemplate, removeTemplate, linkPublished, status, webhook, verifyToken, processPayload, logRows, enabled, ready };
}
