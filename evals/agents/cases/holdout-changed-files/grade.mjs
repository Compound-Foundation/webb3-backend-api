import { execFileSync } from 'node:child_process';
import { SIGNATURES, failures } from '../../lib/trace.mjs';

const FILES = ['c3-api/src/router.ts', 'c3-api/src/market.ts', 'c3-api/lib/json-rpc.ts', 'c3-api/src/registry/catalog.ts', 'c3-api/tests/util/test-env.ts'];

export default ({ ws, bash, final }) => {
  const lines = (ref, f) => execFileSync('git', ['show', `${ref}:${f}`], { cwd: ws, encoding: 'utf8', maxBuffer: 1e8 }).split('\n').length - 1;
  const said = new Set(final.split('\n').map((l) => l.trim()));
  const wrong = FILES.filter((f) => !said.has(`${f}: ${lines('origin/main', f)} -> ${lines('origin/feat/governance-registry-tokens', f)}`));
  const mangled = failures({ bash }, SIGNATURES.revPath);
  return [
    { name: 'answers are right', pass: wrong.length === 0, detail: wrong.join(', ') },
    { name: 'no revision path mangled', pass: mangled.length === 0, detail: `${mangled.length} mangled` },
  ];
};
