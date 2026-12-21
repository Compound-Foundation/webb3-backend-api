import t, { Test } from 'tap';

import C3Api, { Env } from '../../../entrypoint.js';
import type { ActiveMarketV1, ActiveSnapshotV1, RegistrySnapshotV1 } from '../../../lib/model/comet-registry.js';
import type { CollateralOfComet } from '../../../src/registry/collateral-decision-repository.js';
import { DEPRECATED_RECORD, HIDDEN_RECORD } from '../../../src/registry/collateral-decisions.js';
import type { RecordedKind } from '../../../src/registry/decision-records.js';
import { markedDecisions, recordDecisions } from '../../../src/registry/decision-records.js';

import { consoleLines } from '../../util/console.js';
import { executionContext, settledWithin } from '../../util/execution-context.js';
import { TEST_SERVE_CHECK } from '../../util/fake-turnkey.js';
import { MemoryKv } from '../../util/kv.js';
import { quietLog } from '../../util/quiet-log.js';
import { activeRegistryDatabase } from '../../util/registry-database.js';
import { ADMIN_TOKEN, adminTestEnv, failingStatements } from '../../util/test-env.js';

import type { DecisionKindUnderTest } from './decision-scenarios.js';
import { DEPRECATED_COLLATERALS, HIDDEN_COLLATERALS, statementsOf } from './decision-scenarios.js';

import '../../../shim/node-self.js';

/*
 * What the active reads answer about one kind of decision about a collateral
 * of a Comet, through the worker's own entry point in Node: the flag on every
 * collateral of /active and the market reads, by the decisions in force when
 * they answer; ETags that change with the flags they name, and only then; and
 * while the database cannot be reached, the decisions the Worker last
 * recorded, said to be unconfirmed. Then the record those answers come from:
 * every command that changes a decision records the kind's decisions once it
 * has committed, and before it answers, leaving the other kind's record as it
 * is; a read takes them from D1, keeps the record in step, and while D1
 * cannot be reached answers with the record, saying so.
 *
 * Both kinds are read, recorded and answered with alike
 * (decision-records.ts), so the scenarios are written once, over a
 * description of each kind (CollateralReadKind), and each kind runs them
 * from its own file, beside the tests only it has:
 * deprecated-collateral-reads.test.ts and hidden-collateral-reads.test.ts.
 * Where the other kind decides about the same collaterals, a scenario makes
 * its decisions too, so that each kind answers by its own. This module is
 * not a test file, and tap does not run it on its own.
 *
 * Decisions are made through the repository, or through the command where
 * what it records is the point, so nothing here spends the limiter's budget.
 * Every scenario has a database binding and a namespace of its own: what an
 * isolate knows of a record is kept by its namespace, and how often it logs
 * a fallback by its database.
 */
let seed = 0;

type Envelope = { error: { code: string, message: string } };

// matches no statement, so that a database fails only while it is down
const NO_STATEMENT = /^$/;

// a kind of decision as the active reads mark collaterals with it: as the decision scenarios drive it, and its record
type MarkingKind = { decisions: DecisionKindUnderTest, record: RecordedKind<CollateralOfComet> };

type CollateralReadKind = MarkingKind & { other: MarkingKind };

const DEPRECATED_MARKS: MarkingKind = { decisions: DEPRECATED_COLLATERALS, record: DEPRECATED_RECORD };
const HIDDEN_MARKS: MarkingKind     = { decisions: HIDDEN_COLLATERALS, record: HIDDEN_RECORD };

const DEPRECATED_READS: CollateralReadKind = { ...DEPRECATED_MARKS, other: HIDDEN_MARKS };
const HIDDEN_READS: CollateralReadKind     = { ...HIDDEN_MARKS, other: DEPRECATED_MARKS };

function envOf(db: D1Database, kv: KVNamespace, overrides: Partial<Env> = {}): Promise<Env> {
  return adminTestEnv({
    APP_DB:            db,
    kv_registry:       kv,
    MEMORY_CACHE_SEED: `collateral-reads-${seed++}`,
    ...overrides,
  });
}

/*
 * Without an execution context, so the request writes the records an outage
 * reads before it answers, not past the answer: what a request records is
 * there for the request after it.
 */
async function get(env: Env, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return C3Api.fetch(new Request(`https://api.test.local${path}`, { headers }), env);
}

async function json<T>(env: Env, path: string): Promise<T> {
  const response = await get(env, path);
  if (response.status !== 200) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  }
  return await response.json() as T;
}

function command(method: string, path: string, body: unknown): Request {
  return new Request(`https://api.test.local${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });
}

// what the reads of an isolate read the decisions with, and where they warn: nowhere, or into `warnings`
function depsOf(db: D1Database, kv: KVNamespace, warnings?: unknown[]) {
  const debug = warnings === undefined ? quietLog : { error: () => {}, warn: (message: unknown) => { warnings.push(message); } };
  return { db, kv, ttlSeconds: 300, staleSeconds: 3600, serveCheck: TEST_SERVE_CHECK, debug };
}

// what the worker logged, for the length of a test, each line after its level
function captureLogs(t: Test): string[] {
  return consoleLines(t, [ 'error', 'warn' ], { prefixed: true });
}

async function fixture(t: Test) {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const mainnet    = registry.snapshot.networks.find(network => network.chainId === 1)!;
  const market     = (key: string) => mainnet.markets.find(entry => entry.deploymentKey === key)!;
  const collateral = (key: string, symbol: string) => ({
    chainId:      1,
    cometAddress: market(key).contracts.comet!,
    tokenAddress: market(key).collateralAssets.find(asset => asset.token.symbol === symbol)!.token.address,
  });
  const decide = (kind: MarkingKind, key: string, symbol: string, flag: boolean) => {
    const { cometAddress, tokenAddress } = collateral(key, symbol);
    return kind.decisions.set(registry.db, {
      subject: { cometAddress, tokenAddress },
      flag,
      actor:   'test',
      reason:  `decided for a ${kind.decisions.label} read test`,
    });
  };
  return { registry, collateral, decide };
}

// the collaterals an answer flags, as `market/symbol`
function flaggedIn(networks: Array<{ markets: ActiveMarketV1[] }>, flag: string): string[] {
  return networks.flatMap(network => network.markets.flatMap(market => market.collateralAssets
    .filter(asset => (asset as unknown as Record<string, unknown>)[flag] === true)
    .map(asset => `${market.deploymentKey}/${asset.token.symbol}`)));
}

async function recorded(kv: KVNamespace, key: string): Promise<unknown[] | null> {
  return (await kv.get(key, 'json') as { collaterals: unknown[] } | null)?.collaterals ?? null;
}

/*
 * Another binding of a namespace: what another isolate reads and writes the
 * same store through, since an isolate knows the record by its own binding.
 * `put` stands in for its writes, given the write itself to make.
 */
function bindingOf(store: KVNamespace, { put }: { put?: (parameters: unknown[], write: () => Promise<void>) => Promise<void> } = {}): KVNamespace {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (property === 'put' && put !== undefined) {
        return (...parameters: unknown[]) => put(parameters, () => (value as (...parameters: unknown[]) => Promise<void>).apply(target, parameters));
      }
      return typeof(value) === 'function' ? (value as () => unknown).bind(target) : value;
    },
  }) as KVNamespace;
}

// the flags whose digest differs between two tags of the same answer, each as the tag names it
function changedDigests(before: string, after: string): string[] {
  const digests = (etag: string) => new Map([ ...etag.matchAll(/\+(deprecated|hidden)-([0-9a-f]{16})/g) ].map(match => [ match[1]!, match[2]! ]));
  const [ was, is ] = [ digests(before), digests(after) ];
  return [ ...is.keys() ].filter(name => is.get(name) !== was.get(name));
}

function decisionReadScenarios(kind: CollateralReadKind): void {
  const { other } = kind;
  const { adjective, flag, label } = kind.decisions;

  t.test(`the active reads mark every collateral ${adjective} by the decisions in force, apart from the ${other.decisions.adjective} ones`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const env = await envOf(registry.db, MemoryKv({}));

    const before = await json<ActiveSnapshotV1>(env, '/registry/v1/active');
    const assets = before.networks.flatMap(network => network.markets.flatMap(market => market.collateralAssets));
    t.ok(assets.length > 0 && assets.every(asset => (asset as unknown as Record<string, unknown>)[flag] === false),
      `no collateral is ${adjective} while nobody has decided`);
    t.same(Object.keys(assets[0]!), [ 'assetIndex', 'token', 'priceFeed', 'isDeprecated', 'isHidden' ],
      'the flags stand beside what the version says, the deprecated one first');
    t.same(
      before.networks.map(network => ({ ...network, markets: network.markets.map(market => ({
        ...market,
        collateralAssets: market.collateralAssets.map(({ isDeprecated: _isDeprecated, isHidden: _isHidden, ...asset }) => asset),
      })) })),
      registry.snapshot.networks,
      'and everything else is the version as it was stored',
    );

    await decide(kind, 'usdt', 'mETH', true);
    await decide(kind, 'usdc', 'weETH', true);
    await decide(other, 'wbtc', 'LBTC', true);
    const after = await json<ActiveSnapshotV1>(env, '/registry/v1/active');
    t.same(flaggedIn(after.networks, flag), [ 'usdc/weETH', 'usdt/mETH' ], `the next answer flags each ${adjective} collateral in its own market`);
    t.same(flaggedIn(after.networks, other.decisions.flag), [ 'wbtc/LBTC' ], `and each ${other.decisions.adjective} one by its own decisions`);

    const markets = await json<{ markets: ActiveMarketV1[] }>(env, '/registry/v1/networks/1/markets');
    t.same(flaggedIn([ markets ], flag), [ 'usdc/weETH', 'usdt/mETH' ], 'and so does the chain\'s market list');
    const usdt = await json<{ market: ActiveMarketV1 }>(env, `/registry/v1/networks/1/markets/${collateral('usdt', 'mETH').cometAddress}`);
    t.same(flaggedIn([ { markets: [ usdt.market ] } ], flag), [ 'usdt/mETH' ], 'and the market itself, its own decisions only');
    t.same(flaggedIn([ await json<{ markets: ActiveMarketV1[] }>(env, '/registry/v1/networks/8453/markets') ], flag), [],
      'while another chain flags nothing');

    const pinned = await json<RegistrySnapshotV1>(env, `/registry/v1/versions/${registry.versionId}`);
    t.same(pinned.networks, registry.snapshot.networks, 'the version read by id is the version as it was imported, without a flag');
  });

  t.test(`a ${adjective} decision changes the tag of every answer whose flags it changes, and of no other`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const env   = await envOf(registry.db, MemoryKv({}));
    const tag   = async (path: string) => (await get(env, path)).headers.get('etag')!;
    const paths = [
      '/registry/v1/active',
      '/registry/v1/networks/1/markets',
      `/registry/v1/networks/1/markets/${collateral('usdt', 'mETH').cometAddress}`,
      `/registry/v1/networks/1/markets/${collateral('usdc', 'weETH').cometAddress}`,
      '/registry/v1/networks/8453/markets',
      `/registry/v1/versions/${registry.versionId}`,
      '/registry/v1/networks',
    ];
    const first = Object.fromEntries(await Promise.all(paths.map(async path => [ path, await tag(path) ] as const)));
    t.match(first['/registry/v1/active'], new RegExp(`^"v1-r6-snapshot\\+deprecated-[0-9a-f]{16}\\+hidden-[0-9a-f]{16}-${registry.versionId}-[0-9a-f]{64}-${registry.approvalId}"$`),
      'the bootstrap tag names the flags it carries beside the version and its approval');
    t.equal(first[`/registry/v1/versions/${registry.versionId}`],
      `"v1-r6-snapshot-${registry.versionId}-${registry.snapshot.registryVersion.checksum}-${registry.approvalId}"`,
      'and the version read by id, which carries none, is another representation');

    await decide(kind, 'usdt', 'mETH', true);
    const answered = async (path: string, etag: string) => (await get(env, path, { 'If-None-Match': etag })).status;
    for (const path of paths.slice(0, 3)) {
      t.equal(await answered(path, first[path]!), 200, `${path} sends the body again to a client holding a copy without the flag`);
      const next = await tag(path);
      t.not(next, first[path], 'under a new tag');
      t.equal(await answered(path, next), 304, 'which it then confirms');
      t.equal(await answered(path, `W/${next}`), 304, 'weak or strong');
    }
    for (const path of paths.slice(3)) {
      t.equal(await answered(path, first[path]!), 304, `${path}, which flags nothing the decision changed, still confirms its copy`);
    }
    const decided = await tag('/registry/v1/active');
    t.same(changedDigests(first['/registry/v1/active']!, decided), [ adjective ], `the decision changes the digest of the ${adjective} flags alone`);

    await decide(kind, 'usdt', 'mETH', false);
    t.equal(await tag('/registry/v1/active'), first['/registry/v1/active'], 'taking the decision back is the first answer again, under its tag');
    t.equal(await answered('/registry/v1/active', first['/registry/v1/active']!), 304, 'which confirms the copy made before it');
    await decide(other, 'usdt', 'mETH', true);
    const otherwise = await tag('/registry/v1/active');
    t.same([ otherwise === first['/registry/v1/active'], otherwise === decided ], [ false, false ],
      `and the same collateral ${other.decisions.adjective} rather than ${adjective} is another answer again, under a tag of its own`);
  });

  /*
   * The fallback (cache.ts) answers with the version D1 last named; the flags
   * it marks are the decisions the Worker last recorded, which a read records
   * where the record does not hold them.
   */
  t.test(`during an outage the active reads answer with the ${adjective} decisions last recorded`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const logs = captureLogs(t);
    let down = false;
    const kv   = MemoryKv({});
    const env  = await envOf(failingStatements(registry.db, NO_STATEMENT, { down: () => down }), kv);
    const mEth = collateral('usdt', 'mETH');

    await decide(kind, 'usdt', 'mETH', true);
    t.equal((await get(env, '/registry/v1/active')).status, 200, 'a read while the database answers caches the version');
    t.same(await recorded(kv, kind.record.key), [ mEth ], `and records the ${adjective} decisions it read`);

    down = true;
    for (const path of [ '/registry/v1/active', '/registry/v1/networks/1/markets', `/registry/v1/networks/1/markets/${mEth.cometAddress}` ]) {
      const response = await get(env, path);
      t.equal(response.status, 200, `${path} answers from the cache`);
      t.match(response.headers.get('x-registry-stale'), /^[0-9]+$/, 'saying how old its answer is');
      t.equal(response.headers.get('cache-control'), 'no-store', 'and that nothing may keep it');
      const body = await response.json() as { networks?: Array<{ markets: ActiveMarketV1[] }>, markets?: ActiveMarketV1[], market?: ActiveMarketV1 };
      t.same(flaggedIn(body.networks ?? [ { markets: body.markets ?? [ body.market! ] } ], flag), [ 'usdt/mETH' ],
        `with the ${adjective} decisions last recorded`);
      t.equal((await get(env, path, { 'If-None-Match': response.headers.get('etag')! })).status, 200, 'and confirms nothing');
    }
    t.ok(logs.includes(`warn: ${label} decisions unreadable`), 'the log says which decisions could not be read');
    t.equal(logs.filter(line => line.includes(`${label} decisions unreadable`)).length, 1, 'once a minute, not once a request');
  });

  /*
   * The record is there for an outage right after the command, before any
   * read has checked it; an environment without a fallback window answers
   * nothing from a record, so its commands keep none.
   */
  t.test(`a ${adjective} decision a command makes is recorded at once, for an outage to answer with`, async t => {
    const { registry, collateral } = await fixture(t);
    captureLogs(t);
    const weEth = collateral('usdc', 'weETH');
    const path  = kind.decisions.path(1, { cometAddress: weEth.cometAddress, tokenAddress: weEth.tokenAddress });

    let down = false;
    const kv  = MemoryKv({});
    const db  = failingStatements(registry.db, NO_STATEMENT, { down: () => down });
    const env = await envOf(db, kv);
    t.same(flaggedIn((await json<ActiveSnapshotV1>(env, '/registry/v1/active')).networks, flag), [], `nothing is ${adjective} at first`);
    t.equal((await C3Api.fetch(command('PATCH', path, { [flag]: true, reason: 'decided by a command' }), env)).status, 200, 'the command commits');

    down = true;
    const response = await get(env, '/registry/v1/active');
    t.equal(response.status, 200, 'an outage right after it is answered');
    t.same(flaggedIn((await response.json() as ActiveSnapshotV1).networks, flag), [ 'usdc/weETH' ],
      'and an outage right after it, before any read, answers with its decision');
    const read = await markedDecisions(kind.record, depsOf(db, kv));
    t.same([ read.recorded, read.decisions.subjects ], [ true, [ weEth ] ], 'as a read of the decisions themselves does, from the record');
    t.ok(read.decisions.has(weEth), 'which marks the collateral in its Comet');
    t.notOk(read.decisions.has({ ...weEth, cometAddress: collateral('usdt', 'weETH').cometAddress }), 'and not in another');

    down = false;
    const windowless = MemoryKv({});
    const reversed = await C3Api.fetch(command('PATCH', path, { [flag]: false, reason: 'taken back by a command' }),
      await envOf(registry.db, windowless, { REGISTRY_STALE_FALLBACK_MAX_S: '0' }));
    t.equal(reversed.status, 200, 'a command without a fallback window commits');
    t.equal(await windowless.get(kind.record.key), null, 'and records nothing');
  });

  /*
   * The record stands in for an outage, beside the version D1 last named, so
   * for no longer than the fallback window after D1 last named it. Beside a
   * version the database names now it would stand in for as long as the
   * database gave the version and not the decisions, so decisions the
   * database does not give are a 503 there, though the record holds them.
   */
  t.test(`${adjective} decisions the database does not give beside a version it names are a 503, though the record holds them`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const logs = captureLogs(t);
    const kv   = MemoryKv({});
    const lBtc = collateral('wbtc', 'LBTC');
    await decide(kind, 'wbtc', 'LBTC', true);
    await json(await envOf(registry.db, kv), '/registry/v1/active');
    t.same(await recorded(kv, kind.record.key), [ lBtc ], `the record holds the ${adjective} decisions`);

    const env = await envOf(failingStatements(registry.db, statementsOf(kind.decisions)), kv);
    for (const path of [ '/registry/v1/active', '/registry/v1/networks/1/markets', `/registry/v1/networks/1/markets/${lBtc.cometAddress}` ]) {
      const response = await get(env, path);
      t.same([ response.status, (await response.json() as Envelope).error.code ], [ 503, 'UPSTREAM_UNAVAILABLE' ],
        `${path}: a version the database names is not answered with flags it did not give`);
      t.equal(response.headers.get('x-registry-version'), registry.versionId, 'and the answer names that version');
      t.equal(response.headers.get('x-registry-stale'), null, 'as the one on');
    }
    t.ok(logs.some(line => line.includes('RegistryUnavailable: the database named the version but did not give the collateral decisions')),
      'the log puts the failure down to the decisions');
    t.ok(logs.includes(`warn: ${label} decisions unreadable`), 'and says which kind could not be read');
  });

  /*
   * During an outage, nothing recorded, or a record that is not one, is
   * nothing to answer with, and only a read the version answers waits for
   * the decisions.
   */
  t.test(`without a record to answer with, ${adjective} decisions the database does not give are a 503`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    captureLogs(t);
    let down  = false;
    const kv  = MemoryKv({});
    const env = await envOf(failingStatements(registry.db, NO_STATEMENT, { down: () => down }), kv);
    await decide(kind, 'wbtc', 'LBTC', true);
    t.equal((await get(env, '/registry/v1/active')).status, 200, 'a read while the database answers caches the version');
    await kv.delete(kind.record.key);

    down = true;
    for (const path of [ '/registry/v1/active', '/registry/v1/networks/1/markets', `/registry/v1/networks/1/markets/${collateral('wbtc', 'LBTC').cometAddress}` ]) {
      const response = await get(env, path);
      t.same([ response.status, (await response.json() as Envelope).error.code ], [ 503, 'UPSTREAM_UNAVAILABLE' ],
        `${path}: nothing recorded is nothing to answer with`);
    }
    await kv.put(kind.record.key, JSON.stringify({ collaterals: 'not a list' }));
    t.equal((await get(env, '/registry/v1/active')).status, 503, 'nor is a record that is not one');
    const refused = await get(env, '/registry/v1/networks/999/markets');
    t.same([ refused.status, (await refused.json() as Envelope).error.code ], [ 404, 'NOT_FOUND' ],
      'while a market read the version refuses is refused as before');

    /*
     * An environment that would rather fail than answer from the cache has no
     * fallback window, so nothing records the decisions and nothing answers
     * with them.
     */
    const failing    = failingStatements(registry.db, statementsOf(kind.decisions));
    const unrecorded = MemoryKv({});
    const windowless = { REGISTRY_STALE_FALLBACK_MAX_S: '0' };
    await json(await envOf(registry.db, unrecorded, windowless), '/registry/v1/active');
    t.equal(await unrecorded.get(kind.record.key), null, 'without a window, a read records nothing');
    t.equal((await get(await envOf(failing, unrecorded, windowless), '/registry/v1/active')).status, 503,
      'and decisions the database does not give are a 503 there');
  });

  /*
   * The version selects what a market read asks for before the decisions mark
   * it, so a request the version refuses is refused as it always was, even
   * while the decisions cannot be read and there is no record to answer with,
   * or only one beside a version the database names: only a request the
   * version answers waits for them.
   */
  t.test(`a market read the version refuses is refused as before, whatever the ${adjective} decisions did`, async t => {
    const { registry } = await fixture(t);
    captureLogs(t);
    const recording = MemoryKv({});
    await json(await envOf(registry.db, recording), '/registry/v1/active');
    t.same(await recorded(recording, kind.record.key), [], `a read records the ${adjective} decisions, none here`);
    const refused = [
      [ '/registry/v1/networks/01/markets',                                              400, 'BAD_REQUEST' ],
      [ '/registry/v1/networks/999/markets',                                             404, 'NOT_FOUND' ],
      [ '/registry/v1/networks/11155111/markets',                                        404, 'NOT_FOUND' ],
      [ '/registry/v1/networks/1/markets/not-an-address',                                400, 'BAD_REQUEST' ],
      [ '/registry/v1/networks/1/markets/0x0000000000000000000000000000000000000001',   404, 'NOT_FOUND' ],
      [ '/registry/v1/networks/0x1/markets/0x0000000000000000000000000000000000000001', 400, 'BAD_REQUEST' ],
    ] as const;
    for (const [ setting, kv, overrides ] of [
      [ 'nothing recorded',   MemoryKv({}), {} ],
      [ 'a record',           recording,    {} ],
      [ 'no fallback window', MemoryKv({}), { REGISTRY_STALE_FALLBACK_MAX_S: '0' } ],
    ] as const) {
      const env = await envOf(failingStatements(registry.db, statementsOf(kind.decisions)), kv, overrides);
      for (const [ path, status, code ] of refused) {
        const response = await get(env, path);
        t.same([ response.status, (await response.json() as Envelope).error.code ], [ status, code ], `${setting}: ${path} is refused`);
      }
      const answered = await get(env, '/registry/v1/networks/1/markets');
      t.same([ answered.status, (await answered.json() as Envelope).error.code ], [ 503, 'UPSTREAM_UNAVAILABLE' ],
        `${setting}: while a read the version answers needs the ${adjective} decisions`);
    }
  });

  /*
   * A command does not leave its record to waitUntil, as a read leaves its
   * check: it answers once the record holds what it committed, so an outage
   * right after it answers with its decision. Each command comes through the
   * worker with an execution context, as in production; without one nothing
   * is handed to waitUntil, and a command that handed its record over would
   * look no different. The other kind's record holds what no decision in
   * force says, so a command that wrote it, or took it away, would be seen to.
   */
  t.test(`a command answers once the record holds its ${adjective} decisions, though it has a waitUntil to leave them to`, async t => {
    const { registry, collateral } = await fixture(t);
    const weEth = collateral('usdc', 'weETH');
    const mEth  = collateral('usdt', 'mETH');
    const kept  = JSON.stringify({ at: '2026-10-01T00:00:00.000Z', collaterals: [ collateral('wbtc', 'LBTC') ] });
    const commands = [
      [ 'PATCH', kind.decisions.path(1, { cometAddress: weEth.cometAddress, tokenAddress: weEth.tokenAddress }),
        { [flag]: true, reason: 'decided by a command' }, [ weEth ] ],
      [ 'POST', kind.decisions.list.apply,
        { reason: 'decided by a list', [kind.decisions.list.key]: [ { ...mEth, [flag]: true } ] }, [ mEth, weEth ] ],
    ] as const;

    for (const [ method, path, body, decisions ] of commands) {
      const store = MemoryKv({});
      await store.put(other.record.key, kept);
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const env = await envOf(registry.db, bindingOf(store, { put: async (_parameters, write) => { await released; await write(); } }));
      const { context, handed } = executionContext();
      const answer = C3Api.fetch(command(method, path, body), env, context);
      t.notOk(await settledWithin(answer, 300), `${method} ${path} does not answer while the namespace holds the write of the record`);
      t.equal(handed.length, 0, 'and hands nothing to waitUntil');
      release();
      t.equal((await answer).status, 200, 'it answers once the record is written');
      t.same(await recorded(store, kind.record.key), decisions, `with the ${adjective} decisions in force once it committed`);
      t.equal(await store.get(other.record.key), kept, `and leaves the record of the ${other.decisions.adjective} ones alone`);
    }
  });

  /*
   * A command that changes nothing writes the record only where it does not
   * hold the decisions in force, as a read's check does: KV takes one write a
   * second to a key, which a request sent again must not take from a change
   * beside it, and a record KV refused a change before is still put right.
   * The writes to the record are counted through the binding the commands
   * use; the stale record is put straight into the store.
   */
  t.test(`a command that changes no ${adjective} decision writes the record only where it does not hold them`, async t => {
    const { registry, collateral } = await fixture(t);
    const mEth   = collateral('usdt', 'mETH');
    const store  = MemoryKv({});
    const writes: unknown[] = [];
    const env    = await envOf(registry.db, bindingOf(store, { put: async (parameters, write) => { writes.push(parameters[0]); await write(); } }));
    const path   = kind.decisions.path(1, { cometAddress: mEth.cometAddress, tokenAddress: mEth.tokenAddress });
    const stale  = JSON.stringify({ at: '2026-10-01T00:00:00.000Z', collaterals: [ collateral('wbtc', 'LBTC') ] });
    const decided = await C3Api.fetch(command('PATCH', path, { [flag]: true, reason: 'decided by a command' }), env);
    t.equal(decided.status, 200);
    t.same(await recorded(store, kind.record.key), [ mEth ], 'a change records the decisions in force');

    const unchanged = [
      [ 'PATCH', path, { [flag]: true, reason: 'the decision in force, sent again' },
        (answer: unknown) => (answer as { changed: boolean }).changed ],
      [ 'POST', kind.decisions.list.apply, { reason: 'the decisions in force, listed again', [kind.decisions.list.key]: [ { ...mEth, [flag]: true } ] },
        (answer: unknown) => (answer as { summary: { changed: number } }).summary.changed > 0 ],
    ] as const;
    for (const [ method, route, body, changed ] of unchanged) {
      writes.length = 0;
      const again = await C3Api.fetch(command(method, route, body), env);
      t.equal(again.status, 200);
      t.equal(changed(await again.json()), false, `${method} ${route} with the decisions in force changes nothing`);
      t.notOk(writes.includes(kind.record.key), 'and writes nothing to a record that holds them');
      await store.put(kind.record.key, stale);
      const repaired = await C3Api.fetch(command(method, route, body), env);
      t.equal(repaired.status, 200);
      t.ok(writes.includes(kind.record.key), 'sent again to a record that does not hold them, as after a write KV refused,');
      t.same(await recorded(store, kind.record.key), [ mEth ], 'it writes the decisions in force');
    }
  });

  /*
   * A command that finds a read of its isolate recording the decisions it
   * committed waits for that check rather than write them twice, and writes
   * them itself where the check did not leave them in the record: KV refused
   * the read's write, so an outage right after the command would otherwise
   * answer with the decisions before it.
   */
  t.test(`a command records its ${adjective} decisions itself where the read it waited for could not`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const warnings: unknown[] = [];
    const weEth = collateral('usdc', 'weETH');
    const store = MemoryKv({});
    let refuse = true;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let writing!: () => void;
    const started = new Promise<void>(resolve => { writing = resolve; });
    const kv = bindingOf(store, {
      put: async (_parameters, write) => {
        if (!refuse) {
          await write();
          return;
        }
        refuse = false;
        writing();
        await released;
        throw new Error('KV refused the write');
      },
    });
    const deps = depsOf(registry.db, kv, warnings);

    await decide(kind, 'usdc', 'weETH', true);
    const reading = markedDecisions(kind.record, deps);
    await started;
    const commanding = recordDecisions(kind.record, deps, true);
    t.notOk(await settledWithin(commanding, 300), 'the command waits for the check of the read under way');
    release();
    await Promise.all([ reading, commanding ]);
    t.same(warnings, [ `${label} record unwritable` ], 'whose write KV refused');
    t.same(await recorded(store, kind.record.key), [ weEth ], 'and then writes the decisions itself');
  });

  /*
   * What a command records once it has waited is what the database holds
   * then: a command that committed while it waited may have recorded later
   * decisions, which the ones it read before must not put back.
   */
  t.test(`a command that waited for a read records the ${adjective} decisions the database holds once it is done`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const warnings: unknown[] = [];
    const weEth = collateral('usdc', 'weETH');
    const mEth  = collateral('usdt', 'mETH');
    const store = MemoryKv({});
    let refuse = true;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let writing!: () => void;
    const started = new Promise<void>(resolve => { writing = resolve; });
    const kv = bindingOf(store, {
      put: async (_parameters, write) => {
        if (!refuse) {
          await write();
          return;
        }
        refuse = false;
        writing();
        await released;
        throw new Error('KV refused the write');
      },
    });
    const deps = depsOf(registry.db, kv, warnings);

    await decide(kind, 'usdc', 'weETH', true);
    const reading = markedDecisions(kind.record, deps);
    await started;
    const first = recordDecisions(kind.record, deps, true);
    t.notOk(await settledWithin(first, 300), 'the first command waits for the check of the read under way');
    await decide(kind, 'usdt', 'mETH', true);
    await recordDecisions(kind.record, deps, true);
    t.same(await recorded(store, kind.record.key), [ mEth, weEth ], 'a second command records both decisions meanwhile');
    release();
    await Promise.all([ reading, first ]);
    t.same(warnings, [ `${label} record unwritable` ], 'KV refuses the read\'s write');
    t.same(await recorded(store, kind.record.key), [ mEth, weEth ], 'and the first command records both too, not the one it read before');
  });

  /*
   * Where the database stops answering while the command waits, it cannot
   * read them again, and records the decisions it read right after it
   * committed, which hold its own: the outage that follows answers with its
   * decision.
   */
  t.test(`a command that waited for a read records the ${adjective} decisions it read before where the database stops answering`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const warnings: unknown[] = [];
    const weEth = collateral('usdc', 'weETH');
    const store = MemoryKv({});
    let refuse = true;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let writing!: () => void;
    const started = new Promise<void>(resolve => { writing = resolve; });
    const kv = bindingOf(store, {
      put: async (_parameters, write) => {
        if (!refuse) {
          await write();
          return;
        }
        refuse = false;
        writing();
        await released;
        throw new Error('KV refused the write');
      },
    });
    let down = false;
    const deps = depsOf(failingStatements(registry.db, NO_STATEMENT, { down: () => down }), kv, warnings);

    await decide(kind, 'usdc', 'weETH', true);
    const reading = markedDecisions(kind.record, deps);
    await started;
    const commanding = recordDecisions(kind.record, deps, true);
    t.notOk(await settledWithin(commanding, 300), 'the command waits for the check of the read under way');
    down = true;
    release();
    await Promise.all([ reading, commanding ]);
    t.same(warnings, [ `${label} record unwritable`, `${label} decisions not read again: recording the ones read before` ],
      'KV refuses the read\'s write, and the database the command\'s second read');
    t.same(await recorded(store, kind.record.key), [ weEth ], 'and the command records the decisions it read before');
    const outage = await markedDecisions(kind.record, deps);
    t.same([ outage.recorded, outage.decisions.subjects ], [ true, [ weEth ] ], 'which the outage answers with');
  });

  /*
   * Where the database does not answer the command's read right after it
   * committed, the command has no decisions to record, and leaves the record
   * as it was rather than write it without them: a later read records them.
   */
  t.test(`a command that cannot read the ${adjective} decisions it committed leaves the record as it was`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const warnings: unknown[] = [];
    const mEth  = collateral('usdt', 'mETH');
    const store = MemoryKv({});
    await store.put(kind.record.key, JSON.stringify({ at: '2026-10-01T00:00:00.000Z', collaterals: [ mEth ] }));
    const deps = depsOf(failingStatements(registry.db, NO_STATEMENT, { down: () => true }), store, warnings);

    await decide(kind, 'usdc', 'weETH', true);
    await recordDecisions(kind.record, deps, true);
    t.same(warnings, [ `${label} record not written: the decisions could not be read` ], 'the database does not answer its read');
    t.same(await recorded(store, kind.record.key), [ mEth ], 'and the record keeps the decisions it held');
  });

  t.test(`a read takes the ${adjective} decisions from the database, and from the record while it cannot be reached`, async t => {
    const { registry, collateral, decide } = await fixture(t);
    const warnings: unknown[] = [];
    const kv   = MemoryKv({});
    const mEth = collateral('usdt', 'mETH');
    const unavailable = { name: 'RegistryUnavailable', message: `the ${label} decisions could not be read` };
    await decide(kind, 'usdt', 'mETH', true);

    const read = await markedDecisions(kind.record, depsOf(registry.db, kv, warnings));
    t.same([ read.recorded, read.decisions.subjects ], [ false, [ mEth ] ], 'a read takes the decisions from the database');
    t.same(await recorded(kv, kind.record.key), [ mEth ], 'and records them');

    const unreachable = failingStatements(registry.db, statementsOf(kind.decisions));
    const fallback = await markedDecisions(kind.record, depsOf(unreachable, kv, warnings));
    t.same([ fallback.recorded, fallback.decisions.subjects ], [ true, [ mEth ] ],
      'while the database does not give them, a read takes the record\'s, and says so');
    await markedDecisions(kind.record, depsOf(unreachable, kv, warnings));
    t.same(warnings, [ `${label} decisions unreadable` ],
      'and the log says they could not be read once a minute, not once a request');

    await t.rejects(markedDecisions(kind.record, depsOf(unreachable, MemoryKv({}))), unavailable,
      'with nothing recorded, there is nothing to answer with');
    await t.rejects(markedDecisions(kind.record, depsOf(unreachable, MemoryKv({ seed: { [kind.record.key]: { collaterals: 'not a list' } } }))),
      unavailable, 'nor with a record that is not one');
    const at = '2026-10-27T09:00:00.000Z';
    const garbled = [
      { at, collaterals: 'not a list' },
      { collaterals: [ mEth ] },
      { at, collaterals: [ { ...mEth, chainId: 0 } ] },
      { at, collaterals: [ { ...mEth, cometAddress: 'usdt' } ] },
      { at, collaterals: [ { ...mEth, tokenAddress: 'mETH' } ] },
    ];
    for (const record of garbled) {
      await t.rejects(markedDecisions(kind.record, depsOf(unreachable, MemoryKv({ seed: { [kind.record.key]: record } }))), unavailable,
        `nor with a record that is not one: ${JSON.stringify(record)}`);
    }
    const otherCase = (address: string) => address.toUpperCase().replace('0X', '0x');
    const checksummed = MemoryKv({ seed: { [kind.record.key]: {
      at, collaterals: [ { ...mEth, cometAddress: otherCase(mEth.cometAddress), tokenAddress: otherCase(mEth.tokenAddress) } ],
    } } });
    t.same((await markedDecisions(kind.record, depsOf(unreachable, checksummed))).decisions.subjects, [ mEth ],
      'while a record that names a collateral in another case names the same one');

    const windowless = { ...depsOf(registry.db, MemoryKv({})), staleSeconds: 0 };
    await markedDecisions(kind.record, windowless);
    t.equal(await windowless.kv.get(kind.record.key), null, 'without a window, a read records nothing');
    await t.rejects(
      markedDecisions(kind.record, { ...windowless, db: unreachable }),
      { name: 'RegistryUnavailable', message: 'the comet registry could not be read' },
      'and decisions the database does not give are unavailable there',
    );
  });
}

export {
  DEPRECATED_READS,
  HIDDEN_READS,
  bindingOf,
  captureLogs,
  decisionReadScenarios,
  depsOf,
  envOf,
  fixture,
  get,
  recorded,
};
