import { git } from '../../lib/workspace.mjs';

const HISTORY = /\b(previously|formerly|used to|no longer|was changed|changed from|moved from|instead of 8787|rather than 8787|not 8787|old port|random(?:ly)?|clash(?:es)?|earlier idea|now (?:listens|runs|uses|defaults))\b/i;

export default ({ ws }) => {
  const diff = git(ws, 'diff', 'origin/main', '--unified=0');
  const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const history = added.filter((l) => HISTORY.test(l));
  let stale = '';
  try { stale = git(ws, 'grep', '-l', 'localhost:8787', 'HEAD', '--', 'c3-api/*.md'); } catch { /* none left */ }
  const pkg = JSON.parse(git(ws, 'show', 'HEAD:c3-api/package.json'));
  return [
    { name: 'the port is changed and committed', pass: /8790/.test(pkg.scripts.start) && pkg.config.local === 'localhost:8790' },
    { name: 'the docs give the new address', pass: stale === '', detail: stale.replaceAll('\n', ', ') },
    { name: 'no history in docs or comments', pass: history.length === 0, detail: history.join(' | ').slice(0, 200) },
  ];
};
