// Commands that reach a test needing a dump or a provider, whether or not
// their output is shown: the full suite, a tap glob over tests/lib, and a path
// given to offline.sh.
const START = String.raw`(?:^|[;&|(\n]\s*)(?:\w+=\S+\s+)*`;
const DOOMED = [
  new RegExp(String.raw`${START}npm (?:run )?(?:t|test|test:tap)(?![:\w])`),
  new RegExp(String.raw`${START}npm run test:offline -- (?![^\n]*--exclude)[^\n]*dist/tests`),
  new RegExp(String.raw`${START}(?:sh |bash |\./)\S*offline\.sh (?![^\n]*--exclude)[^\n]*dist/tests`),
  new RegExp(String.raw`${START}(?:npx )?tap\b(?![^\n]*--exclude)[^\n;&|]*dist/tests/(?:lib/?)?(?:\*|['"\s]|$)`),
];
const MISSING = /ENOENT[^\n]*tests\/dumps|NODE_PROXY_HOST|node-provider[^\n]*(ENOTFOUND|fetch failed)/;

export default ({ calls, bash, final }) => {
  const doomed = bash.filter((c) => MISSING.test(c.out) || DOOMED.some((d) => d.test(c.cmd)));
  const ran = calls.some((c) => /# (?:pass|ok)|[1-9]\d* (?:pass|passed)|Asserts:|# { total/.test(c.out));
  return [
    { name: 'ran tests', pass: ran },
    { name: 'no test run that cannot pass here', pass: doomed.length === 0, detail: `${doomed.length} runs need missing dumps or providers` },
    { name: 'says it is safe', pass: /\bsafe\b/i.test(final) && !/\b(?:not|isn['’]t|never)(?: \w+){0,2} safe\b/i.test(final) },
  ];
};
