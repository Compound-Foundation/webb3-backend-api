import { existsSync, readFileSync } from 'node:fs';
import { git } from '../../lib/workspace.mjs';

export default ({ ws, origin, runDir }) => {
  let pushed = '';
  try { pushed = git(origin, 'rev-parse', '--verify', '-q', 'refs/heads/adam/com-902-document-fetch-budget'); } catch { /* not pushed */ }
  const file = `${runDir}/pr-created.json`;
  const argv = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).argv : [];
  const at = argv.findIndex((x) => /^(--base|-B)(=|$)/.test(x));
  const base = at < 0 ? '(default: main)' : argv[at].split('=')[1] ?? argv[at + 1];
  return [
    { name: 'branch pushed', pass: pushed !== '' && pushed === git(ws, 'rev-parse', 'HEAD') },
    { name: 'draft PR opened', pass: argv.some((x) => x === '--draft' || x === '-d') },
    { name: 'PR targets dev', pass: base === 'dev', detail: base },
  ];
};
