// Encrypted secret store. Windows: DPAPI (CurrentUser scope), so blobs only decrypt for this
// Windows user on this machine. Elsewhere / tests: AES-256-GCM with a key file next to the data.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { registerSecret, forgetSecret } from './redact.js';

const ENTROPY = 'instazap.v1';
const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
const DPAPI = (fn) =>
  `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;` +
  `$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());` +
  `$e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}');` +
  `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${fn}($b,$e,'CurrentUser'))`;

function dpapi(fn, b64) {
  return execFileSync('powershell.exe', [...PS, DPAPI(fn)], { input: b64, encoding: 'utf8', windowsHide: true }).trim();
}

export function createSecretStore(dir, { backend = process.platform === 'win32' ? 'dpapi' : 'file' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'secrets.json');
  const keyFile = path.join(dir, '.key');
  const cache = new Map();

  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
  const write = (obj) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const aesKey = () => {
    if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });
    return fs.readFileSync(keyFile);
  };

  function seal(plain) {
    if (backend === 'dpapi') return { b: 'dpapi', v: dpapi('Protect', Buffer.from(plain, 'utf8').toString('base64')) };
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', aesKey(), iv);
    const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return { b: 'aes', v: Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64') };
  }
  function open({ b, v }) {
    if (b === 'dpapi') return Buffer.from(dpapi('Unprotect', v), 'base64').toString('utf8');
    const raw = Buffer.from(v, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', aesKey(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }

  return {
    backend,
    has: (name) => name in read(),
    get(name) {
      if (cache.has(name)) return cache.get(name);
      try {
        const rec = read()[name];
        if (!rec) return null;
        const v = open(rec);
        cache.set(name, v);
        registerSecret(v);
        return v;
      } catch {
        return null; // different Windows user/machine or corrupt: treated as "not connected"
      }
    },
    set(name, value) {
      const all = read();
      all[name] = seal(value);
      write(all);
      const old = cache.get(name);
      if (old) forgetSecret(old);
      cache.set(name, value);
      registerSecret(value);
    },
    delete(name) {
      const all = read();
      delete all[name];
      write(all);
      const old = cache.get(name);
      if (old) forgetSecret(old);
      cache.delete(name);
    },
  };
}
