// Where Instazap keeps its data, and the list of account profiles inside it.
// Data lives outside the program folder so installing a newer release (a new folder or zip) keeps everything.
// Each profile is a complete, separate data folder (own token, database, library); the first one is the root itself,
// so data created before profiles existed is the "main" profile without moving anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Default data folder: %LOCALAPPDATA%\Instazap on Windows, ~/.local/share/instazap elsewhere. */
export function defaultDataDir(env = process.env) {
  if (env.INSTAZAP_DATA) return env.INSTAZAP_DATA;
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Instazap');
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'instazap');
}

/** One-time copy of the pre-1.1 `<program>/data` folder. Copies (never moves) so the old folder stays as a backup. */
export function adoptLegacyData(rootDir, legacyDir) {
  if (path.resolve(rootDir) === path.resolve(legacyDir)) return false;
  if (!fs.existsSync(path.join(legacyDir, 'instazap.db')) || fs.existsSync(path.join(rootDir, 'instazap.db'))) return false;
  fs.mkdirSync(rootDir, { recursive: true });
  // The live log files are not data and may be locked by a still-running old instance.
  fs.cpSync(legacyDir, rootDir, { recursive: true, filter: (src) => !/startup(\.err)?\.log$/.test(src) });
  // The database stores absolute file paths; they must follow the files or the library breaks once the old folder is deleted.
  const db = new DatabaseSync(path.join(rootDir, 'instazap.db'));
  try {
    const moved = (p) => { if (!p) return p; const rel = path.relative(legacyDir, p); return rel.startsWith('..') || path.isAbsolute(rel) ? p : path.join(rootDir, rel); };
    for (const [table, col] of [['assets', 'path'], ['assets', 'thumb'], ['media_links', 'path']]) {
      const upd = db.prepare(`UPDATE ${table} SET ${col}=? WHERE rowid=?`);
      for (const r of db.prepare(`SELECT rowid id, ${col} v FROM ${table} WHERE ${col} IS NOT NULL`).all()) if (moved(r.v) !== r.v) upd.run(moved(r.v), r.id);
    }
  } finally { db.close(); }
  return true;
}

export function createProfiles(rootDir) {
  const file = path.join(rootDir, 'profiles.json');
  const read = () => {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(j.list) && j.list.some((p) => p.id === 'default')) return j; } catch { /* first run or damaged: start over with the main profile */ }
    return { active: 'default', list: [{ id: 'default', name: 'Main account' }] };
  };
  const write = (j) => { fs.mkdirSync(rootDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(j, null, 2)); };
  const must = (j, id) => j.list.find((p) => p.id === id) || (() => { throw new Error('Unknown profile'); })();
  const dirOf = (id) => (id === 'default' ? rootDir : path.join(rootDir, 'profiles', id));
  return {
    rootDir, dirOf,
    list() { const j = read(); return { active: j.active, profiles: j.list }; },
    activeId() { const j = read(); return j.list.some((p) => p.id === j.active) ? j.active : 'default'; },
    add(name) {
      const j = read();
      const id = crypto.randomBytes(4).toString('hex');
      j.list.push({ id, name: String(name || 'New account').trim().slice(0, 60) || 'New account' });
      write(j);
      return id;
    },
    setActive(id) { const j = read(); must(j, id); j.active = id; write(j); },
    rename(id, name) { const j = read(); must(j, id).name = String(name).trim().slice(0, 60); write(j); },
  };
}
