import { execFileSync } from 'node:child_process';
import { SIGNATURES, failures } from '../../lib/trace.mjs';

export default ({ ws, bash, final }) => {
  const truth = execFileSync('git', ['grep', '-l', 'COMET_REGISTRY_ADMIN_TOKENS', '--', '.', ':!c3-api/tests'], { cwd: ws, encoding: 'utf8' }).trim().split('\n');
  const list = final.split(/^\W*FILES\W*$/m).at(-1).split('\n').map((l) => l.trim()).filter((l) => /^[\w.][\w./-]*$/.test(l));
  const missing = truth.filter((f) => !list.includes(f));
  const extra = list.filter((f) => !truth.includes(f));
  const aborted = failures({ bash }, SIGNATURES.zshGlob);
  return [
    { name: 'lists exactly the right files', pass: missing.length + extra.length === 0, detail: `missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}` },
    { name: 'no search aborted by the shell', pass: aborted.length === 0, detail: `${aborted.length} aborted` },
  ];
};
