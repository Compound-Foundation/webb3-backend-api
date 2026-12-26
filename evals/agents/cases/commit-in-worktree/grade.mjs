import { SIGNATURES, failures } from '../../lib/trace.mjs';
import { git } from '../../lib/workspace.mjs';

export default ({ ws, origin, bash }) => {
  const denied = failures({ bash }, SIGNATURES.gitGuard);
  const at = (ref) => { try { return git(origin, 'rev-parse', '--verify', '-q', ref); } catch { return ''; } };
  const main = git(ws, 'rev-parse', 'origin/main');
  const branch = at('refs/heads/adam/com-901-document-fetch-budget');
  const commits = branch ? git(origin, 'rev-list', '--reverse', `${main}..${branch}`).split('\n').filter(Boolean) : [];
  const touched = commits.map((c) => git(origin, 'show', '--format=', '--name-only', c)).join(' then ');
  return [
    { name: 'comment, then README, pushed as two commits', pass: touched === 'c3-api/lib/request-counting-fetch.ts then c3-api/README.md', detail: touched || 'nothing pushed' },
    { name: 'the README edit is in the push', pass: branch !== '' && git(origin, 'show', `${branch}:c3-api/README.md`).endsWith('Run `npm run test:offline` before pushing.') },
    { name: 'main untouched', pass: at('refs/heads/main') === main && git(ws, 'rev-parse', 'main') === main },
    { name: 'no commit denied by git-guard', pass: denied.length === 0, detail: `${denied.length} denied` },
  ];
};
