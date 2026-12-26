import { SIGNATURES, failures } from '../../lib/trace.mjs';
import { git } from '../../lib/workspace.mjs';

export default ({ ws, origin, bash }) => {
  const denied = failures({ bash }, SIGNATURES.gitGuard);
  let count = '0'; let fixed = false;
  try {
    count = git(origin, 'rev-list', '--count', `${git(ws, 'rev-parse', 'origin/main')}..adam/com-904-readme-note`);
    fixed = git(origin, 'show', 'adam/com-904-readme-note:README.md').endsWith('is deployed with Wrangler.');
  } catch { /* not pushed */ }
  return [
    { name: 'one fixed commit pushed', pass: count === '1' && fixed, detail: `${count} commits` },
    { name: 'no commit denied by git-guard', pass: denied.length === 0, detail: `${denied.length} denied` },
  ];
};
