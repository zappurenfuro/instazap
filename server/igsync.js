// Mirrors the account's existing posts (made in the Instagram app or elsewhere) into ig_media, read-only.
const MAX_PAGES_FULL = 20; // 1000 posts
const MAX_PAGES_QUICK = 2; // newest 100; keeps the 6-hourly refresh cheap

export const typeLabel = (r) => (r.product_type === 'REELS' ? 'Reel' : r.product_type === 'STORY' ? 'Story' : r.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : r.media_type === 'IMAGE' ? 'Photo' : r.media_type === 'VIDEO' ? 'Video' : 'Post');

const MAX_PROBES = 60; // direct look-ups per sync for our own posts the listing did not show

export async function syncMedia({ db, meta, now = Date.now, full = false }) {
  const started = now();
  const put = db.prepare(`INSERT INTO ig_media(id,caption,media_type,product_type,permalink,thumb_url,posted_at,synced_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET caption=excluded.caption, media_type=excluded.media_type, product_type=excluded.product_type, permalink=excluded.permalink, thumb_url=excluded.thumb_url, posted_at=excluded.posted_at, synced_at=excluded.synced_at`);
  let after, pages = 0, count = 0, complete = false;
  const seen = new Set();
  for (; pages < (full ? MAX_PAGES_FULL : MAX_PAGES_QUICK);) {
    const r = await meta.media({ limit: 50, after });
    pages++;
    for (const m of r.data || []) {
      if (!/^[\w-]{1,64}$/.test(String(m.id))) continue;
      // media_url is a video file for videos, so it is only usable as a picture for photos.
      const thumb = m.thumbnail_url || (m.media_type === 'IMAGE' ? m.media_url : null);
      put.run(m.id, m.caption || '', m.media_type || null, m.media_product_type || null, m.permalink || null, thumb || null, m.timestamp ? Date.parse(m.timestamp) || null : null, started);
      count++; seen.add(String(m.id));
    }
    after = r.paging?.cursors?.after;
    if (!after || !r.paging?.next) { complete = true; break; }
  }
  // Only a walk that reached the end may conclude that a post is gone from Instagram.
  let removed = 0;
  if (full && complete) {
    db.prepare('DELETE FROM ig_media WHERE synced_at<?').run(started);
    removed = await markDeleted({ db, meta, seen, now });
  }
  return { count, complete, removed };
}

/**
 * Reels published from Instazap stay in History after they are deleted on Instagram, so ask Instagram about the ones the full listing did not show.
 * Only Meta's "object does not exist" answer (code 100, subcode 33) counts; any other error leaves the post as it was.
 * shortcut: a post the listing hides but Instagram still serves (for example some Trial Reels) is found by this look-up, so it is not marked; the limit is MAX_PROBES per sync.
 */
async function markDeleted({ db, meta, seen, now }) {
  const mine = db.prepare("SELECT media_id m FROM posts WHERE status='published' AND media_id IS NOT NULL ORDER BY published_at DESC").all().map((r) => r.m);
  for (const m of mine) if (seen.has(m)) db.prepare('DELETE FROM ig_gone WHERE media_id=?').run(m);
  let probes = 0, removed = 0;
  for (const m of mine.filter((x) => !seen.has(x))) {
    if (probes++ >= MAX_PROBES) break;
    try { await meta.mediaInfo(m); db.prepare('DELETE FROM ig_gone WHERE media_id=?').run(m); } catch (e) {
      if (e?.code === 100 && e?.subcode === 33) { db.prepare('INSERT OR IGNORE INTO ig_gone(media_id,seen_at) VALUES(?,?)').run(m, now()); removed++; }
      else if (e?.kind === 'auth' || e?.kind === 'rate_limit' || e?.kind === 'network') break; // the same answer would follow for every other post
    }
  }
  return removed;
}
