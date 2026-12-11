import { run } from '../server/cli.js';

export const cli = (t, args, opts = {}) => { const out = []; return run(args, { dataDir: t.dataDir, say: (l) => out.push(l), port: 1, ...opts }).then((r) => ({ r, out })); };
