// Library of user uploads (videos, cover images) and the files derived from them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as defaultMedia from './media.js';

export const MAX_UPLOAD_BYTES = 4 * 1024 ** 3;

export function createAssets({ db, dirs, media = defaultMedia }) {
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const get = (id) => db.prepare('SELECT * FROM assets WHERE id=?').get(id);

  /** Register an already-written file. Probes videos (rejects non-video content) and makes a thumbnail. */
  async function ingest(file, name, kind) {
    const ext = path.extname(name).toLowerCase();
    const okExt = kind === 'video' ? media.VIDEO_EXT : media.IMAGE_EXT;
    if (!okExt.has(ext)) throw new Error(`Unsupported ${kind} type "${ext || 'none'}". Allowed: ${[...okExt].join(', ')}`);
    const id = crypto.randomUUID();
    let probe = null, thumb = null;
    if (kind === 'video') {
      probe = await media.probe(file); // throws if the content is not really a video
      const t = path.join(dirs.thumbs, `${id}.jpg`);
      if (await media.makeThumb(file, t, Math.min(1, probe.duration / 2))) thumb = t;
    } else {
      const t = path.join(dirs.thumbs, `${id}.jpg`);
      try { await media.toJpeg(file, t); thumb = t; } catch { throw new Error('That file is not a readable image'); }
    }
    db.prepare('INSERT INTO assets(id,kind,name,path,size,probe,thumb,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, kind, name, file, fs.statSync(file).size, probe ? JSON.stringify(probe) : null, thumb, Date.now());
    return get(id);
  }

  /** Destination for an upload being streamed in; the final name is server-chosen (no client path ever used). */
  const uploadTarget = (name) => path.join(dirs.library, `${crypto.randomUUID()}${path.extname(name).toLowerCase()}`);

  return { get, ingest, uploadTarget, dirs };
}

export function view(a) {
  if (!a) return null;
  return { id: a.id, kind: a.kind, name: a.name, size: a.size, probe: a.probe ? JSON.parse(a.probe) : null, hasThumb: !!a.thumb, createdAt: a.created_at };
}
