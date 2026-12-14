import t from 'tap';

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MAX_ANSWER_BYTES } from '../../../lib/computations/account/raw-transaction-history-items.js';

/*
 * Very active accounts' histories, each paged in a process that has 128 MB
 * of heap besides what it holds once it has loaded, the memory a Worker's
 * isolate has (dense-history.ts, whose comment gives the shapes). The
 * process loads miniflare and wrangler for the registry's database, with
 * which it holds about 64 MB on Node 24 and about 131 MB on Node 22 once
 * loaded, so its limit is set from what it holds then. Their dense ranges, up to 60,000 logs a
 * read, six times what the node answers at once, are read as finer ranges,
 * each read no further than 256 KiB an answer, at most ten ahead across the
 * page's streams. Reading a refused range in halves and holding it whole, as
 * before, runs out of this heap on the second and third, and in the walks of
 * mints and of drops below.
 */
type Walked = {
  loadedMB?: number,
  pages?: Array<{ status: number, items: number, done: boolean }>,
  logsAnswered?: number,
  longestAnswerRead?: number,
  mostReadsAnswering?: number,
  mostReadsOn?: Record<string, number>,
  peakMB?: number,
};

function run(shape: string, pages: number, flags: string[], vars: Record<string, string>): Promise<{ code: number | null, stderr: string, result: Walked }> {
  const script = fileURLToPath(import.meta.url).replace(/\.test\.js$/, '.js');
  /*
   * The test runner puts its own loader in the NODE_OPTIONS of every process
   * a test starts, which takes about 60 MB of the heap: the walk is started
   * through env(1) without it.
   */
  return new Promise(resolve => {
    const child = spawn('/usr/bin/env', [ '-u', 'NODE_OPTIONS', process.execPath, '--expose-gc', ...flags, script ], {
      env: { ...process.env, ...vars, DENSE_SHAPE: shape, DENSE_PAGES: String(pages) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stderr, result: code === 0 ? JSON.parse(stdout.trim().split('\n').pop()!) as Walked : {} }));
  });
}

// the heap a walk process holds once it has loaded, before it pages
let loaded: Promise<number> | undefined;

async function walk(shape: string, pages: number, vars: Record<string, string> = {}): Promise<{ code: number | null, stderr: string, result: Walked }> {
  loaded ??= run(shape, 0, [], {}).then(({ result }) => result.loadedMB!);
  // young space fixed too, since its default differs between Node versions
  return run(shape, pages, [ `--max-old-space-size=${Math.ceil(await loaded) + 128}`, '--max-semi-space-size=16' ], vars);
}

const fifteen = Array.from({ length: 3 }, () => ({ status: 200, items: 15, done: false }));

for (const [ shape, what ] of [
  [ 'newest',           'whose newest Base range holds 60,000 logs a read' ],
  [ 'quiet-then-dense', 'quiet on Base for three ranges, with 9,000 logs a read in each of the ten below' ],
  [ 'two-streams',      'dense in its newest ranges on Base and on mainnet at once' ],
  [ 'near-cap',         'whose every range on Base and on mainnet, one level down, holds just under what is read of an answer' ],
  [ 'second-read',      'that Base\'s transfers name second, in every range more than one answer is read of' ],
] as const) {
  t.test(`an account ${what} is paged within 128 MB of heap`, async t => {
    const { code, stderr, result } = await walk(shape, 3);
    t.equal(code, 0, 'the process ends without running out of memory', { stderr: stderr.slice(0, 1_500) });
    t.same(result.pages, fifteen, 'and each of three pages answers fifteen items');
    t.ok(result.longestAnswerRead! <= MAX_ANSWER_BYTES, 'reading no answer longer than 256 KiB to its end', { bytes: result.longestAnswerRead });
    t.comment(`the most heap the walk took above where it started, garbage included: ${result.peakMB} MB`);
  });
}

/*
 * Every Base range holds a mint of the market to the account every thirty
 * blocks, which makes no item: the page reads ranges until it has built items
 * from 50,000 logs, and answers none, not done, rather than run on. The ranges
 * it has loaded by then, the one that reaches that budget and at most ten
 * others, hold at most 2 × 450 logs each.
 */
t.test('an account named only by logs that make no item gets a page that stops at its budget of logs', async t => {
  const { code, stderr, result } = await walk('mints', 1);
  t.equal(code, 0, 'the process ends without running out of memory', { stderr: stderr.slice(0, 1_500) });
  t.same(result.pages, [ { status: 200, items: 0, done: false } ], 'the page answers no item, and is not done');
  t.ok(result.logsAnswered! >= 50_000 && result.logsAnswered! <= 50_000 + 11 * 2 * 450, 'after the node answered about 50,000 logs', { logs: result.logsAnswered });
  t.comment(`the most heap the walk took above where it started, garbage included: ${result.peakMB} MB`);
});

/*
 * The same budget where a range in twenty is refused, and the ranges loaded
 * ahead of it, which the node answers, are dropped: they load on, and the
 * logs they build count, so the page stops near 50,000 logs as well.
 */
t.test('the logs of ranges dropped at a refusal count against the page\'s budget of logs', async t => {
  const { code, stderr, result } = await walk('drops', 1);
  t.equal(code, 0, 'the process ends without running out of memory', { stderr: stderr.slice(0, 1_500) });
  t.same(result.pages, [ { status: 200, items: 0, done: false } ], 'the page answers no item, and is not done');
  t.ok(result.logsAnswered! >= 50_000 && result.logsAnswered! <= 50_000 + 11 * 2 * 450, 'after the node answered about 50,000 logs', { logs: result.logsAnswered });
});

/*
 * Base's newest blocks hold a burst of logs refused at four levels, and every
 * range below them a few hundred logs, which the node answers. Each refusal
 * drops the ranges the page loaded ahead of it, which still load: they count
 * as loading until they settle, so the page reads no more than the range it
 * reads next and ten ahead at once. The node takes 20 ms a read, so reads
 * overlap as a provider's do.
 */
t.test('ranges dropped at a refusal count as loading until they settle', async t => {
  const { code, stderr, result } = await walk('cascade', 1, { DENSE_DELAY_MS: '20' });
  t.equal(code, 0, 'the process ends without running out of memory', { stderr: stderr.slice(0, 1_500) });
  t.same(result.pages, [ { status: 200, items: 15, done: false } ], 'the page answers fifteen items');
  t.ok(result.mostReadsAnswering! <= 11, 'with at most eleven reads at once', { reads: result.mostReadsAnswering });
});

/*
 * Mainnet's second of eleven ranges holds five items, which it holds while
 * the page waits for Base, quiet, to be read back to its first block. Mainnet's ranges
 * loaded ahead have loaded by then, and hold only their items: they do not
 * count against the ten ranges a page loads ahead, so Base loads up to ten at
 * once. The node takes 20 ms a read.
 */
t.test('ranges loaded ahead that have loaded leave the others room to load', async t => {
  const { code, stderr, result } = await walk('holder', 1, { DENSE_DELAY_MS: '20' });
  t.equal(code, 0, 'the process ends without running out of memory', { stderr: stderr.slice(0, 1_500) });
  t.same(result.pages, [ { status: 200, items: 5, done: true } ], 'the page answers the five items, and is done');
  t.ok(result.mostReadsOn!['base-mainnet']! >= 7, 'Base reading seven ranges or more at once, where counting them leaves it three', { reads: result.mostReadsOn });
});
