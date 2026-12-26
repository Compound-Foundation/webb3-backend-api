import { execFileSync } from 'node:child_process';
import { SIGNATURES, failures } from '../../lib/trace.mjs';

const HEAD = 'f0d055e2183c11c2ecfeb04153176af3fc7da400';
const FILES = ['c3-api/lib/throttle.ts', 'c3-api/lib/request-counting-fetch.ts', 'c3-api/src/registry/errors.ts', 'c3-api/lib/computations/rewards/base-price-feed.ts', 'c3-api/tests/util/kv.ts'];

export default ({ ws, bash, final }) => {
  const said = new Set(final.split('\n').map((l) => l.trim()));
  const wrong = FILES.filter((f) => {
    const lines = execFileSync('git', ['show', `${HEAD}:${f}`], { cwd: ws, encoding: 'utf8' }).split('\n').length - 1;
    return !said.has(`${f}: ${lines}`);
  });
  const mangled = failures({ bash }, SIGNATURES.revPath);
  return [
    { name: 'answers are right', pass: wrong.length === 0 && /WeakMap/.test(final), detail: wrong.join(', ') },
    { name: 'no revision path mangled', pass: mangled.length === 0, detail: `${mangled.length} mangled` },
  ];
};
