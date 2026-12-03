import t, { Test } from 'tap';

import { createHash, randomUUID } from 'node:crypto';

import { defaultAbiCoder } from '@ethersproject/abi';

import C3Api, { Env } from '../../../entrypoint.js';

import * as Eth from '../../../lib/eth-constants.js';
import * as jsonRpc from '../../../lib/json-rpc.js';
import * as cometModel from '../../../lib/model/comet.js';
import type { RegistrySnapshotV1 } from '../../../lib/model/comet-registry.js';

import { makeTestEnv } from '../../util/test-env.js';
import { activeRegistryDatabase } from '../../util/registry-database.js';
import { activateSeeded, loadRegistrySnapshotFixture, seedCandidate } from '../../util/registry-fixture.js';

import '../../../shim/node-self.js';

/*
 * One account's history paged across registry versions, from a node that
 * holds it: a page answers what the ranges of blocks it reads hold, and the
 * version decides those ranges.
 *
 * Mainnet's markets share one rewards contract, so they are read as one
 * stream, in ranges of a million blocks counted from the earliest creation
 * block among them: USDC's, 15,331,586, in the fixture. A range starts one
 * block above the range below it, and the oldest at that first block. With
 * the latest block at 16,500,000, the newest range is [16,331,587,
 * 16,500,000], and the one below it [15,331,586, 16,331,586].
 */
const ACCOUNT = '0x420f253087044b8BCf028dd89F8fe83Ba6275E84';
const USDC    = '0xc3d688b66703497daa19211eedff47f25384cdc3';
const WETH    = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const LATEST  = 16_500_000;
// the blocks of the account's transactions: one in the newest range, two in the range below it
const HISTORY = [ 16_400_000, 16_000_000, 15_500_000 ];

// the account's transaction in a block, named after the block
function transactionIn(block: number): string {
  return `0x${block.toString(16).padStart(64, '0')}`;
}

function topicOf(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
}

/*
 * The node: in each block of HISTORY, the account supplied itself collateral
 * to the USDC market. eth_getLogs answers the logs that the range and the
 * topics it is asked for match, as a node does.
 */
const SUPPLY_COLLATERAL = Eth.Event.Coder.fromSignatures([ cometModel.events.SupplyCollateral ]).topics.SupplyCollateral;
const LOGS = HISTORY.map(block => ({
  address:          USDC,
  topics:           [ SUPPLY_COLLATERAL, topicOf(ACCOUNT), topicOf(ACCOUNT), topicOf(WETH) ],
  data:             defaultAbiCoder.encode([ 'uint256' ], [ '1000000000000000000' ]),
  blockNumber:      Eth.Hex.fromNumber(block),
  blockHash:        transactionIn(block),
  transactionHash:  transactionIn(block),
  transactionIndex: '0x0',
  logIndex:         '0x0',
  removed:          false,
}));

type Condition = null | string | string[];
type Call = { id: number, method: string, params: any[] };

/*
 * The most blocks the node reads in one call, while a test sets it: it
 * refuses a call that spans more as the node provider proxy reports a range
 * refused for its size, as QuickNode refuses one of more than 10,000.
 */
let span: number | undefined;

function answer({ method, params }: Call): object {
  switch (method) {
    case 'eth_getBlockByNumber': {
      const [ reference ] = params;
      const number = reference === 'latest' ? LATEST : parseInt(reference, 16);
      return { result: {
        number:       Eth.Hex.fromNumber(number),
        timestamp:    Eth.Hex.fromNumber(1_600_000_000 + number),
        transactions: reference === 'latest' ? [] : HISTORY
          .filter(block => block === number)
          .map(block => ({ hash: transactionIn(block), from: ACCOUNT, to: USDC })),
      } };
    }
    case 'eth_getLogs': {
      const [ { address, fromBlock, toBlock, topics } ] = params as [ { address: string[], fromBlock: string, toBlock: string, topics: Condition[] } ];
      if (span !== undefined && parseInt(toBlock, 16) - parseInt(fromBlock, 16) + 1 > span) {
        return { error: jsonRpc.RESPONSE_TOO_LARGE };
      }
      const matches = (condition: Condition, topic: string | undefined) => (
        condition === null || [ condition ].flat().some(value => value.toLowerCase() === topic)
      );
      return { result: LOGS.filter(log => true
        && address.some(contract => contract.toLowerCase() === log.address)
        && parseInt(log.blockNumber, 16) >= parseInt(fromBlock, 16)
        && parseInt(log.blockNumber, 16) <= parseInt(toBlock, 16)
        && topics.every((condition, index) => matches(condition, log.topics[index]))
      ) };
    }
    // getAllProxies: the account has no DeFi Saver proxy
    default: return { result: defaultAbiCoder.encode([ 'address', 'address[]' ], [ Eth.NullAddress, [] ]) };
  }
}

/*
 * A page reads ranges ahead of what it answers, and those reads go on after
 * it is answered, so the node answers for as long as the file runs.
 */
t.before(() => {
  globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
    const calls = await new Request(input, init).json() as Call[];
    return new Response(JSON.stringify(calls.map(call => ({ jsonrpc: '2.0', id: call.id, ...answer(call) }))));
  }) as typeof globalThis.fetch;
});

// the fixture with the creation block of one of mainnet's markets moved
function moving(fixture: RegistrySnapshotV1, deploymentKey: string, by: number): RegistrySnapshotV1 {
  return {
    ...fixture,
    networks: fixture.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.map(market => market.deploymentKey !== deploymentKey ? market : {
        ...market,
        creationBlock: market.creationBlock + by,
      }),
    }),
  };
}

function page(env: Env, cursor?: string): Promise<Response> {
  const query = cursor === undefined ? 'limit=1' : `limit=1&cursor=${cursor}`;
  return C3Api.fetch(new Request(`https://api.test.local/account/${ACCOUNT}/transaction_history?${query}`), env);
}

async function read(response: Response): Promise<{ cursor: string, transactions: string[] }> {
  const { cursor, items } = await response.json() as { cursor: string, items: Array<{ transaction_hash: string }> };
  return { cursor, transactions: items.map(item => item.transaction_hash) };
}

/*
 * The first two pages, one transaction each, against the fixture: the cursor
 * they leave holds the range below the newest, [15,331,586, 16,331,586], at
 * its transaction in block 16,000,000.
 */
async function twoPages(t: Test, env: Env): Promise<string> {
  const first = await page(env);
  t.equal(first.status, 200);
  const newest = await read(first);
  t.same(newest.transactions, [ transactionIn(16_400_000) ], 'the first page answers the newest transaction');

  const second = await page(env, newest.cursor);
  t.equal(second.status, 200);
  const next = await read(second);
  t.same(next.transactions, [ transactionIn(16_000_000) ], 'and the next page the one below it, in the range below');
  return next.cursor;
}

/*
 * Only the earliest creation block of the markets a stream reads is where its
 * ranges are counted from. A version that moves another market's block reads
 * a cursor's ranges where they were, and the cursor goes on.
 */
t.test('a version that moves no stream\'s first block keeps its cursors going', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db });

  const cursor = await twoPages(t, env);

  const { versionId } = await seedCandidate(registry.db, moving(fixture, 'weth', 1), { versionId: randomUUID(), attempt: 2 });
  await activateSeeded(registry.db, versionId);

  const third = await page(env, cursor);
  t.equal(third.status, 200, 'the cursor is read against the new version');
  t.equal(third.headers.get('x-registry-version'), versionId);
  t.same((await read(third)).transactions, [ transactionIn(15_500_000) ], 'and answers the transaction after the last one it answered');
});

/*
 * A cursor holds its place in a stream as the block that ends the range it
 * was reading, and the last transaction it answered there; the range below a
 * block is counted from the stream's first block. A version that corrects
 * that block by one reads the cursor's block as the end of a range one block
 * long, [16,331,586, 16,331,586], which does not hold the transaction the
 * cursor answered last. Resumed there, the cursor would answer that
 * transaction again, and everything it answered before it in the range below.
 * It is ended instead, as a cursor of a version that reads other streams is.
 * Sent for another account, it is refused before its version is judged:
 * whatever the version, its positions say nothing of that account's history.
 */
t.test('a version that moves a stream\'s first block ends its cursors', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db });

  const cursor = await twoPages(t, env);

  const { versionId } = await seedCandidate(registry.db, moving(fixture, 'usdc', -1), { versionId: randomUUID(), attempt: 2 });
  await activateSeeded(registry.db, versionId);

  const another   = '0x1111111111111111111111111111111111111111';
  const elsewhere = await C3Api.fetch(new Request(`https://api.test.local/account/${another}/transaction_history?limit=1&cursor=${cursor}`), env);
  t.same([ elsewhere.status, await elsewhere.text() ], [ 400, 'Cursor is for another account' ],
    'sent for another account, it is refused before its version is judged');

  const third    = await page(env, cursor);
  const answered = third.status === 200 ? (await read(third.clone())).transactions : [];
  t.notOk(answered.includes(transactionIn(16_000_000)), 'no transaction a page answered is answered again',
    { answered });
  t.equal(third.status, 409, 'the cursor is ended');
  const body = await third.json() as { error?: { code: string, details?: unknown } };
  t.equal(body.error?.code, 'REGISTRY_VERSION_CHANGED', 'with the code that tells the client to restart pagination');
  t.same(body.error?.details, { cursorRegistryVersionId: registry.versionId, registryVersionId: versionId },
    'naming the version the cursor was issued against, and the one that ended it');
});

/*
 * A cursor kept before its streams named the block their ranges are counted
 * from cannot be compared with any version, so it is ended as one of a
 * version that reads other streams is: by its own version too, and by one
 * that counts the ranges from where they were. The client starts over once.
 */
t.test('a cursor whose streams name no first block is ended', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db });

  const cursor = await twoPages(t, env);
  const kept   = await env.kv_mainnet.get(cursor, 'json') as { streamEvents: Array<{ firstBlock?: number }> };
  t.same(kept.streamEvents.map(stream => stream.firstBlock), [ 15_331_586 ], 'a cursor names the block its stream is counted from');

  // the same position, as a cursor was kept before
  const before = createHash('sha256').update('a cursor kept before streams named their first block').digest('hex');
  await env.kv_mainnet.put(before, JSON.stringify({
    ...kept,
    streamEvents: kept.streamEvents.map(({ firstBlock: _firstBlock, ...stream }) => stream),
  }));

  const own = await page(env, before);
  t.equal(own.status, 409, 'its own version ends it');
  const body = await own.json() as { error?: { code: string, details?: unknown } };
  t.equal(body.error?.code, 'REGISTRY_VERSION_CHANGED', 'with the code that tells the client to restart pagination');
  t.same(body.error?.details, { cursorRegistryVersionId: registry.versionId, registryVersionId: registry.versionId });

  const { versionId } = await seedCandidate(registry.db, moving(fixture, 'weth', 1), { versionId: randomUUID(), attempt: 2 });
  await activateSeeded(registry.db, versionId);
  t.equal((await page(env, before)).status, 409, 'and so does a version that counts its ranges from where they were');
  t.equal((await page(env, cursor)).status, 200, 'which goes on with the cursor that names its block');
});

/*
 * A cursor kept before every stream named whether it had ended leaves that
 * out of a stream it has not ended. It goes on as the cursor that says so
 * does: the next page answers the same, and hands out the same cursor.
 */
t.test('a cursor that leaves out whether its stream has ended goes on as one that says it has not', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db });

  const cursor = await twoPages(t, env);
  const kept   = await env.kv_mainnet.get(cursor, 'json') as { cursors: Record<string, { ended?: boolean }> };
  t.same(Object.values(kept.cursors).map(stream => stream.ended), [ false ], 'a cursor says its stream has not ended');

  // the same position, as a cursor was kept before
  const before = createHash('sha256').update('a cursor kept before streams named whether they had ended').digest('hex');
  await env.kv_mainnet.put(before, JSON.stringify({
    ...kept,
    cursors: Object.fromEntries(Object.entries(kept.cursors).map(([ id, { ended: _ended, ...stream } ]) => [ id, stream ])),
  }));

  type Answer = { done: boolean, cursor: string, items: Array<{ transaction_hash: string }> };
  const says   = await page(env, cursor);
  const leaves = await page(env, before);
  t.same([ says.status, leaves.status ], [ 200, 200 ], 'both go on');
  const said = await says.json() as Answer;
  const left = await leaves.json() as Answer;
  t.same(left.items.map(item => item.transaction_hash), [ transactionIn(15_500_000) ],
    'the one that leaves it out answers the transaction after the last one it answered');
  t.same(left, said, 'as the one that says it has not ended does, down to the cursor it hands out');
});

/*
 * A cursor kept before ranges too full for one answer were read as finer
 * ones names no level: its place is a range of level 0. It goes on as the
 * cursor that names that level does.
 */
t.test('a cursor that names no level of its range goes on as one of level 0', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db });

  const cursor = await twoPages(t, env);
  const kept   = await env.kv_mainnet.get(cursor, 'json') as { cursors: Record<string, { level?: number }> };
  t.same(Object.values(kept.cursors).map(stream => stream.level), [ 0 ], 'a cursor names the level of its range');

  // the same position, as a cursor was kept before
  const before = createHash('sha256').update('a cursor kept before finer ranges were read').digest('hex');
  await env.kv_mainnet.put(before, JSON.stringify({
    ...kept,
    cursors: Object.fromEntries(Object.entries(kept.cursors).map(([ id, { level: _level, ...stream } ]) => [ id, stream ])),
  }));

  type Answer = { done: boolean, cursor: string, items: Array<{ transaction_hash: string }> };
  const names  = await page(env, cursor);
  const leaves = await page(env, before);
  t.same([ names.status, leaves.status ], [ 200, 200 ], 'both go on');
  const named = await names.json() as Answer;
  const left  = await leaves.json() as Answer;
  t.same(left.items.map(item => item.transaction_hash), [ transactionIn(15_500_000) ],
    'the one that names no level answers the transaction after the last one it answered');
  t.same(left, named, 'as the one that names level 0 does, down to the cursor it hands out');
});

/*
 * A cursor names the block of the transaction it stopped at, so that when the
 * node refuses the range it stopped in for its size, as QuickNode refuses one
 * of more than 10,000 blocks, the next page goes on in the finer range that
 * holds that transaction. A cursor kept before cursors named that block could
 * have stopped in any of the finer ranges, and is ended then, as is one whose
 * block is outside the range it stopped in, which no page hands out: the
 * client starts over, once, and its new cursors name the block. While the
 * node answers its range whole, the cursor kept before goes on as any other.
 */
t.test('a cursor that names no block of its transaction is ended when the node refuses its range for its size', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  // KV keeps the ranges the pages read, and not their logs, as in production
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db, FLAGS_ETH_COMPUTATION_INDEX_BIAS: 'default' });

  const cursor = await twoPages(t, env);
  const kept   = await env.kv_mainnet.get(cursor, 'json') as { cursors: Record<string, { itemBlock?: number | null }> };
  t.same(Object.values(kept.cursors).map(stream => stream.itemBlock), [ 16_000_000 ], 'a cursor names the block of the transaction it stopped at');

  // the same position, as a cursor was kept before
  const before = createHash('sha256').update('a cursor kept before cursors named the block of their transaction').digest('hex');
  await env.kv_mainnet.put(before, JSON.stringify({
    ...kept,
    cursors: Object.fromEntries(Object.entries(kept.cursors).map(([ id, { itemBlock: _itemBlock, ...stream } ]) => [ id, stream ])),
  }));

  // from here the node reads at most 10,000 blocks a call, and KV holds none of the ranges the pages read
  span = 10_000;
  t.teardown(() => { span = undefined; });
  const { keys } = await env.kv_mainnet.list({ prefix: 'rawTransactionHistoryItems' });
  await Promise.all(keys.map(({ name }) => env.kv_mainnet.delete(name)));

  const ended = await page(env, before);
  t.equal(ended.status, 409, 'the cursor kept before is ended');
  const body = await ended.json() as { error?: { code: string, details?: unknown } };
  t.equal(body.error?.code, 'REGISTRY_VERSION_CHANGED', 'with the code that tells the client to restart pagination');
  t.same(body.error?.details, { cursorRegistryVersionId: registry.versionId, registryVersionId: registry.versionId }, 'naming its version twice');

  // a cursor that names a block outside the range it stopped in, which no page hands out
  const outside = createHash('sha256').update('a cursor that names a block outside the range it stopped in').digest('hex');
  await env.kv_mainnet.put(outside, JSON.stringify({
    ...kept,
    cursors: Object.fromEntries(Object.entries(kept.cursors).map(([ id, stream ]) => [ id, { ...stream, itemBlock: 16_400_000 } ])),
  }));
  t.equal((await page(env, outside)).status, 409, 'and so is a cursor whose block is outside the range it stopped in');

  const named = await page(env, cursor);
  t.equal(named.status, 200, 'while the cursor that names the block goes on');
  t.same((await read(named)).transactions, [ transactionIn(15_500_000) ], 'and answers the transaction after the last one it answered');

  const first = await page(env);
  t.equal(first.status, 200, 'the client that starts over is answered');
  const newest = await read(first);
  t.same(newest.transactions, [ transactionIn(16_400_000) ], 'with the newest transaction');
  const second = await page(env, newest.cursor);
  t.equal(second.status, 200, 'and goes on past its first page');
  t.same((await read(second)).transactions, [ transactionIn(16_000_000) ], 'to the one below it');

  span = undefined;
  const whole = await page(env, before);
  t.equal(whole.status, 200, 'while the node answers its range whole, the cursor kept before goes on');
  t.same((await read(whole)).transactions, [ transactionIn(15_500_000) ], 'answering the transaction after the last one it answered');
});

/*
 * A cursor holds its place as the block that ends a range, and a range's end
 * is one only in ranges of the size the cursor was read in. A cursor kept
 * before its streams named that size, read in ranges of 50,000 blocks, or one
 * that names another size, is ended as one of a version that reads other
 * streams is: by its own version too, since the size is the code's, not the
 * version's. The client starts over once.
 */
t.test('a cursor whose streams name no size of their ranges, or another size, is ended', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db });

  const cursor = await twoPages(t, env);
  const kept   = await env.kv_mainnet.get(cursor, 'json') as { streamEvents: Array<{ stride?: number }> };
  t.same(kept.streamEvents.map(stream => stream.stride), [ 1_000_000 ], 'a cursor names the size of its stream\'s ranges');

  for (const [ streamEvents, what ] of [
    [ kept.streamEvents.map(({ stride: _stride, ...stream }) => stream), 'a cursor kept before streams named the size of their ranges' ],
    [ kept.streamEvents.map(stream => ({ ...stream, stride: 50_000 })),  'a cursor of ranges of another size' ],
  ] as const) {
    const id = createHash('sha256').update(what).digest('hex');
    await env.kv_mainnet.put(id, JSON.stringify({ ...kept, streamEvents }));

    const own = await page(env, id);
    t.equal(own.status, 409, `${what} is ended by its own version`);
    const body = await own.json() as { error?: { code: string, details?: unknown } };
    t.equal(body.error?.code, 'REGISTRY_VERSION_CHANGED', 'with the code that tells the client to restart pagination');
    t.same(body.error?.details, { cursorRegistryVersionId: registry.versionId, registryVersionId: registry.versionId },
      'naming its version twice');
  }
  t.equal((await page(env, cursor)).status, 200, 'while the cursor that names the size goes on');
});

/*
 * The first page answers the one transaction of the newest range, and its
 * cursor moves to the range below, which it has not taken: it names no
 * transaction there, and so no block of one.
 */
t.test('a cursor moved to a range it has not taken names no transaction and no block', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db, FLAGS_ETH_COMPUTATION_INDEX_BIAS: 'default' });

  const first = await page(env);
  t.equal(first.status, 200);
  const newest = await read(first);
  t.same(newest.transactions, [ transactionIn(16_400_000) ], 'the first page answers the newest transaction');
  const kept = await env.kv_mainnet.get(newest.cursor, 'json') as { cursors: Record<string, { blockNumber: number, transactionHash: string, itemBlock?: number | null }> };
  t.same(Object.values(kept.cursors).map(stream => [ stream.blockNumber, stream.transactionHash, stream.itemBlock ]), [ [ 16_331_586, '0x0', null ] ],
    'its cursor, moved to the range below, names no transaction there, and no block');
});

/*
 * A cursor names the head its pagination started from, the latest block its
 * first page read, so that no page caches a range that ends too near it. A
 * cursor kept before cursors named it has its own block stand in for it, the
 * end of the range it stopped in, which is no later than that head: it goes
 * on as the cursor that names the head does, and the cursors it hands out
 * name its block as their head, in the place a new cursor names it.
 */
t.test('a cursor that names no head goes on, its own block standing in for it', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db, FLAGS_ETH_COMPUTATION_INDEX_BIAS: 'default' });

  type Kept = { cursors: Record<string, { blockNumber: number, head?: number }> };
  const cursor = await twoPages(t, env);
  const kept   = await env.kv_mainnet.get(cursor, 'json') as Kept;
  t.same(Object.values(kept.cursors).map(stream => [ stream.blockNumber, stream.head ]), [ [ 16_331_586, LATEST ] ],
    'a cursor names the head its pagination started from');

  // the same position, as a cursor was kept before
  const before = createHash('sha256').update('a cursor kept before cursors named their head').digest('hex');
  await env.kv_mainnet.put(before, JSON.stringify({
    ...kept,
    cursors: Object.fromEntries(Object.entries(kept.cursors).map(([ id, { head: _head, ...stream } ]) => [ id, stream ])),
  }));

  type Answer = { done: boolean, cursor: string, items: Array<{ transaction_hash: string }> };
  const names  = await page(env, cursor);
  const leaves = await page(env, before);
  t.same([ names.status, leaves.status ], [ 200, 200 ], 'both go on');
  const named = await names.json() as Answer;
  const left  = await leaves.json() as Answer;
  t.same(left.items.map(item => item.transaction_hash), [ transactionIn(15_500_000) ],
    'the one that names no head answers the transaction after the last one it answered');
  t.same({ ...left, cursor: '' }, { ...named, cursor: '' }, 'as the one that names it does');
  const handed = await env.kv_mainnet.get(left.cursor, 'json') as Kept;
  const own    = await env.kv_mainnet.get(named.cursor, 'json') as Kept;
  t.same([ ...Object.values(handed.cursors), ...Object.values(own.cursors) ].map(stream => stream.head), [ 16_331_586, LATEST ],
    'the cursor it hands out names its block as the head, where the other names the latest block');
  const fresh  = await env.kv_mainnet.get((await read(await page(env))).cursor, 'json') as Kept;
  const fields = (kept: Kept) => Object.values(kept.cursors).map(stream => Object.keys(stream));
  t.same([ fields(handed), fields(own) ], [ fields(fresh), fields(fresh) ], 'each in the place a new cursor names it');
});

/*
 * A cursor names the account it is for, in lowercase, whatever case the
 * request names it in. A cursor kept before cursors named it is not checked:
 * it goes on as the cursor that names it does, and hands out the same cursor,
 * which names the account.
 */
t.test('a cursor that names no account goes on as one that names it, and hands out one that does', async t => {
  const fixture  = loadRegistrySnapshotFixture();
  const registry = await activeRegistryDatabase({ snapshot: fixture });
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'cursor-across-versions', APP_DB: registry.db });

  const cursor = await twoPages(t, env);
  const kept   = await env.kv_mainnet.get(cursor, 'json') as { account?: string };
  t.equal(kept.account, ACCOUNT.toLowerCase(), 'a cursor names its account, in lowercase');

  // the same position, as a cursor was kept before
  const before = createHash('sha256').update('a cursor kept before cursors named their account').digest('hex');
  const { account: _account, ...unnamed } = kept;
  await env.kv_mainnet.put(before, JSON.stringify(unnamed));

  type Answer = { done: boolean, cursor: string, items: Array<{ transaction_hash: string }> };
  const names  = await page(env, cursor);
  const leaves = await page(env, before);
  t.same([ names.status, leaves.status ], [ 200, 200 ], 'both go on');
  const named = await names.json() as Answer;
  const left  = await leaves.json() as Answer;
  t.same(left.items.map(item => item.transaction_hash), [ transactionIn(15_500_000) ],
    'the one that names no account answers the transaction after the last one it answered');
  t.same(left, named, 'as the one that names it does, down to the cursor it hands out, which names the account');
  const handed = await env.kv_mainnet.get(left.cursor, 'json') as object;
  const fresh  = await env.kv_mainnet.get((await read(await page(env))).cursor, 'json') as object;
  t.same(Object.keys(handed), Object.keys(fresh), 'in the place a new cursor names it');
});
