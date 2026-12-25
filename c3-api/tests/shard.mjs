/*
 * Leaves tests/offline.sh one shard of its test files to run:
 *
 *   sh tests/offline.sh $(node tests/shard.mjs 2/4)
 *
 * It prints an --exclude for every compiled test file another shard has, so
 * the files offline.sh leaves out itself stay out. Every file belongs to
 * exactly one shard, listed below or not, so a new test runs without a change
 * here. The seconds only balance the shards: an outdated one makes a shard
 * slower, and skips no test. They are from a CI run, of the files that took 10
 * seconds or more. The importer's 128 count for more, because the cases of a
 * file run one after another: its shard ends no sooner than it does, so it
 * gets fewer files beside it.
 */
import { globSync } from 'node:fs';

const OTHER   = 2;
const SECONDS = {
  'e2e/market/creation-block':                15,
  'e2e/market/summary-tokens':                20,
  'e2e/registry/admin-races':                 67,
  'e2e/registry/api':                         71,
  'e2e/registry/approvals':                   27,
  'e2e/registry/cache':                       76,
  'e2e/registry/candidate-repository':        16,
  'e2e/registry/consumer-routes':             20,
  'e2e/registry/d1-schema':                   36,
  'e2e/registry/decision-schema':             19,
  'e2e/registry/deprecated-collateral-reads': 32,
  'e2e/registry/deprecated-collateral-routes': 13,
  'e2e/registry/deprecated-collaterals':      20,
  'e2e/registry/hidden-collateral-reads':     22,
  'e2e/registry/hidden-collateral-routes':    11,
  'e2e/registry/hidden-collaterals':          22,
  'e2e/registry/importer':                    220,
  'e2e/registry/kv-outage':                   13,
  'e2e/registry/notifications':               16,
  'e2e/registry/overlay-clone':               32,
  'e2e/registry/overlay-feeds':               14,
  'e2e/registry/overlays-route':              19,
  'e2e/registry/request-catalog':             17,
  'e2e/registry/security':                    24,
  'e2e/registry/status':                      56,
  'e2e/registry/sync-fence':                  21,
  'e2e/registry/token-policies':              25,
  'e2e/registry/token-policy-routes':         12,
  'lib/market-history-batching':              13,
  'lib/registry/notifications':               13,
  'scripts/environment-address':              37,
  'scripts/environment-routing':              49,
};

const [ , shard, total ] = (/^(\d+)\/(\d+)$/.exec(process.argv[2] ?? '') ?? []).map(Number);
if (!(shard >= 1 && shard <= total)) {
  throw new Error(`a shard is given as 1/4, not ${process.argv[2]}`);
}

const secondsOf = file => SECONDS[file.replace(/^dist\/tests\//, '').replace(/\.test\.js$/, '')] ?? OTHER;
const files     = globSync('dist/tests/**/*.test.js');

// the longest file first, each to the shard with the least so far; ties by name, so that every shard computes the same split
files.sort((a, b) => secondsOf(b) - secondsOf(a) || (a < b ? -1 : 1));
const shards = Array.from({ length: total }, () => ({ seconds: 0, files: [] }));
for (const file of files) {
  const least = shards.reduce((a, b) => b.seconds < a.seconds ? b : a);
  least.seconds += secondsOf(file);
  least.files.push(file);
}

if (shards[shard - 1].files.length === 0) {
  throw new Error(`shard ${shard}/${total} of ${files.length} test files has none`);
}
console.log(shards.flatMap((other, index) => index === shard - 1 ? [] : other.files.map(file => `--exclude=${file}`)).join('\n'));
