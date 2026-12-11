// Mirrors the account's existing posts (made in the Instagram app or elsewhere) into ig_media, read-only.
const MAX_PAGES_FULL = 20; // 1000 posts
const MAX_PAGES_QUICK = 2; // newest 100; keeps the 6-hourly refresh cheap

export const typeLabel = (r) => (r.product_type === 'REELS' ? 'Reel' : r.product_type === 'STORY' ? 'Story' : r.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : r.media_type === 'IMAGE' ? 'Photo' : r.media_type === 'VIDEO' ? 'Video' : 'Post');

export async function syncMedia({ db, meta, now = Date.now, full = false }) {
  const started = now();
  const put = db.prepare(`INSERT INTO ig_media(id,caption,media_type,product_type,permalink,thumb_url,posted_at,synced_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET caption=excluded.caption, media_type=excluded.media_type, product_type=excluded.product_type, permalink=excluded.permalink, thumb_url=excluded.thumb_url, posted_at=excluded.posted_at, synced_at=excluded.synced_at`);
  let after, pages = 0, count = 0, complete = false;
  for (; pages < (full ? MAX_PAGES_FULL : MAX_PAGES_QUICK);) {
    const r = await meta.media({ limit: 50, after });
    pages++;
    for (const m of r.data || []) {
      if (!/^[\w-]{1,64}$/.test(String(m.id))) continue;
      // media_url is a video file for videos, so it is only usable as a picture for photos.
      const thumb = m.thumbnail_url || (m.media_type === 'IMAGE' ? m.media_url : null);
      put.run(m.id, m.caption || '', m.media_type || null, m.media_product_type || null, m.permalink || null, thumb || null, m.timestamp ? Date.parse(m.timestamp) || null : null, started);
      count++;
    }
    after = r.paging?.cursors?.after;
    if (!after || !r.paging?.next) { complete = true; break; }
  }
  // Only a walk that reached the end may conclude that a post is gone from Instagram.
  if (full && complete) db.prepare('DELETE FROM ig_media WHERE synced_at<?').run(started);
  return { count, complete };
}
