import t, { Test } from 'tap';

import { defaultAbiCoder } from '@ethersproject/abi';

import C3Api, { Env } from '../../../entrypoint.js';

import * as Eth from '../../../lib/eth-constants.js';
import * as jsonRpc from '../../../lib/json-rpc.js';
import * as cometModel from '../../../lib/model/comet.js';
import type { RegistrySnapshotV1 } from '../../../lib/model/comet-registry.js';

import { MAX_LOG_RANGES_PER_PAGE } from '../../../src/transaction-history-handler/transaction-history-items-handler.js';
import { confirmationsOf } from '../../../lib/symbolic/index/transaction-history-index.js';

import { makeTestEnv } from '../../util/test-env.js';
import { activeRegistryDatabase } from '../../util/registry-database.js';
import { loadRegistrySnapshotFixture } from '../../util/registry-fixture.js';

import '../../../shim/node-self.js';

/*
 * One account's history paged from a node that holds it, against a version
 * that serves the history of mainnet's markets and of Base's AERO market:
 * two streams, mainnet's counted from 15,331,586 in ranges of a million
 * blocks, and Base's from 20,852,405 in ranges of ten million.
 *
 * A page reads each stream `markets[]` keeps on toward its next item, however
 * long the stream has been quiet, within a budget of ranges, and it is done
 * only once each of them is read back to its first block. Before, a page took
 * a stream whose next ten ranges held nothing for ended, and a page without
 * an item for the end of the history: Base was read in ranges of 50,000
 * blocks, so an account quiet there for ten of them, about a day at five
 * blocks a second, had no history before that.
 */
type Network = 'ethereum-mainnet' | 'base-mainnet' | 'scroll-mainnet';

// lowercase, as a node names the account that sends a transaction
const ACCOUNT = '0x420f253087044b8bcf028dd89f8fe83ba6275e84';
const OTHER   = '0x1111111111111111111111111111111111111111';
const WETH    = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

// the market an item is logged by, unless it names another: mainnet's USDC, Base's AERO and Scroll's USDC
const MARKET: Record<Network, string> = {
  'ethereum-mainnet': '0xc3d688b66703497daa19211eedff47f25384cdc3',
  'base-mainnet':     '0x784efeb622244d2348d4f2522f8860b96fbece89',
  'scroll-mainnet':   '0xb2f97c1bd3bf02f5e74d13f02e3e26f93d77ce44',
};
const FIRST: Record<Network, number> = { 'ethereum-mainnet': 15_331_586, 'base-mainnet': 20_852_405, 'scroll-mainnet': 3_397_674 };
// the blocks of one range of each network
const RANGE: Record<Network, number> = { 'ethereum-mainnet': 1_000_000, 'base-mainnet': 10_000_000, 'scroll-mainnet': 250_000 };
const BASE = RANGE['base-mainnet'];
// the seconds between two blocks, but on Base, which makes five a second
const SECONDS: Record<Exclude<Network, 'base-mainnet'>, number> = { 'ethereum-mainnet': 12, 'scroll-mainnet': 3 };
// the time of the latest block of every network
const NOW = 1_800_000_000;

// mainnet's latest block, eight ranges above its first block
const MAINNET_LATEST = 23_000_000;

/*
 * A log of an item's transaction: the market that logs it, and where the
 * account is in it, as both its addresses, as the first only, or as the
 * second only. It logs a supply of collateral, or of the market's base asset
 * when it says so, which a page enriches with the account's balances.
 */
type Log = { market?: string, account?: 'both' | 'first' | 'second', event?: 'Supply' };

/*
 * An item of the account's history: a transaction in which the account
 * supplied collateral, the `n`th of its block, sent by the account or by
 * `from`. It logs its network's market once, unless it names its logs. A
 * reorg can move a transaction to another block, keeping its `hash`, and
 * gives the blocks it replaces another hash (`fork`).
 */
type Item = { network: Network, block: number, n?: number, from?: string, logs?: Log[], hash?: string, fork?: number };

type History = {
  latest: Partial<Record<Network, number>>,
  items:  Item[],
  // the most logs the node answers at once, on every page or by page; more and it refuses the call, as a provider does and as the proxy reports it
  cap?:   number | ((page: number) => number | undefined),
  // what the node refuses such a call with: the proxy's RESPONSE_TOO_LARGE, unless named
  refusal?: jsonRpc.Error,
  // the most blocks the node reads in one call, by network, on every page or by page: it refuses a call that spans more as one over `cap`, whatever it holds, as QuickNode does past 10,000
  span?:  Partial<Record<Network, number>> | ((page: number) => Partial<Record<Network, number>> | undefined),
  // the calls the node does not serve, answered as the proxy masks an error
  unserved?: (network: Network, call: Call) => boolean,
  // a reorg of a network's chain from a block up: those blocks have other hashes, as the `fork` of the items in them says, and come a second later for each fork
  reorg?: { network: Network, from: number, fork: number },
  // what happens to the history before the node answers a call: a reorg that lands while a page reads
  before?: (network: Network, call: Call, page: number) => void,
  // the pages on which a network's node has no block at its latest yet, by number, though it answers the latest block: it is behind the node that did
  behind?: (network: Network, page: number) => boolean,
  // what the node was asked, by the page that asked it: the range of logs, or the block a block or a call is asked at, and the contract called; and whether of a single provider (X-Single-Provider)
  asked:  Map<number, Array<{ network: Network, method: string, fromBlock?: number, toBlock?: number, block?: number | 'latest', to?: string, single?: true }>>,
};

type Condition = null | string | string[];
type Call = { id: number, method: string, params: any[] };

const CODE: Record<Network, string> = { 'ethereum-mainnet': 'e7e1', 'base-mainnet': 'ba5e', 'scroll-mainnet': '5c01' };

function hashOf({ network, block, n = 0, hash }: Item): string {
  return hash ?? `0x${CODE[network]}${n.toString(16).padStart(4, '0')}${block.toString(16).padStart(56, '0')}`;
}

function topicOf(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
}

/*
 * The time of a block. Base's blocks share their second five at a time, as
 * they have since its Denim upgrade, and so does the time of the items in
 * them.
 */
function timestampOf(history: Pick<History, 'latest'>, network: Network, block: number): number {
  const behind = history.latest[network]! - block;
  return NOW - (network === 'base-mainnet' ? Math.floor(behind / 5) : behind * SECONDS[network]);
}

const SUPPLY_COLLATERAL = Eth.Event.Coder.fromSignatures([ cometModel.events.SupplyCollateral ]).topics.SupplyCollateral;
const SUPPLY            = Eth.Event.Coder.fromSignatures([ cometModel.events.Supply ]).topics.Supply;

// the logs of an item's transaction, in the order the block holds them
function logsOf(item: Item) {
  return (item.logs ?? [ {} ]).map(({ market = MARKET[item.network], account = 'both', event }, index) => ({
    address:          market,
    topics:           [
      event === 'Supply' ? SUPPLY : SUPPLY_COLLATERAL,
      topicOf(account === 'second' ? OTHER : ACCOUNT),
      topicOf(account === 'first' ? OTHER : ACCOUNT),
      ...(event === 'Supply' ? [] : [ topicOf(WETH) ]),
    ],
    data:             defaultAbiCoder.encode([ 'uint256' ], [ '1000000000000000000' ]),
    blockNumber:      Eth.Hex.fromNumber(item.block),
    blockHash:        `0x${(item.fork ?? 0).toString(16).padStart(8, '0')}${item.block.toString(16).padStart(56, '0')}`,
    transactionHash:  hashOf(item),
    transactionIndex: Eth.Hex.fromNumber(item.n ?? 0),
    logIndex:         Eth.Hex.fromNumber((item.n ?? 0) * 4 + index),
    removed:          false,
  }));
}

/*
 * The node of one history: eth_getLogs answers the logs the range and the
 * topics it is asked for match, in the order of their blocks and of their
 * place in a block, as a node does, and a block names the transactions of
 * the account in it.
 */
function answer(history: History, network: Network, call: Call, page: number): object {
  const { method, params } = call;
  const cap = typeof history.cap === 'function' ? history.cap(page) : history.cap;
  if (history.unserved?.(network, call)) {
    return { error: { code: -32000, message: 'upstream error' } };
  }
  switch (method) {
    case 'eth_getBlockByNumber': {
      const [ reference ] = params;
      const number = reference === 'latest' ? history.latest[network]! : parseInt(reference, 16);
      if (reference !== 'latest' && number >= history.latest[network]! && history.behind?.(network, page) === true) {
        return { result: null };
      }
      const fork = history.reorg !== undefined && history.reorg.network === network && number >= history.reorg.from ? history.reorg.fork : 0;
      return { result: {
        number:       Eth.Hex.fromNumber(number),
        hash:         `0x${fork.toString(16).padStart(8, '0')}${number.toString(16).padStart(56, '0')}`,
        timestamp:    Eth.Hex.fromNumber(timestampOf(history, network, number) + fork),
        transactions: reference === 'latest' ? [] : history.items
          .filter(item => item.network === network && item.block === number)
          .map(item => ({ hash: hashOf(item), from: item.from ?? ACCOUNT, to: item.logs?.[0]?.market ?? MARKET[network] })),
      } };
    }
    case 'eth_getLogs': {
      const [ { address, fromBlock, toBlock, topics } ] = params as [ { address: string[], fromBlock: string, toBlock: string, topics: Condition[] } ];
      const span = (typeof history.span === 'function' ? history.span(page) : history.span)?.[network];
      if (span !== undefined && parseInt(toBlock, 16) - parseInt(fromBlock, 16) + 1 > span) {
        return { error: history.refusal ?? jsonRpc.RESPONSE_TOO_LARGE };
      }
      const matches = (condition: Condition, topic: string | undefined) => (
        condition === null || [ condition ].flat().some(value => value.toLowerCase() === topic)
      );
      const logs = history.items
        .filter(item => item.network === network && item.block >= parseInt(fromBlock, 16) && item.block <= parseInt(toBlock, 16))
        .flatMap(logsOf)
        .sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16))
        .filter(log => true
          && address.some(contract => contract.toLowerCase() === log.address)
          && topics.every((condition, index) => matches(condition, log.topics[index]))
        );
      return cap !== undefined && logs.length > cap
        ? { error: history.refusal ?? jsonRpc.RESPONSE_TOO_LARGE }
        : { result: logs };
    }
    // a balance in a market: none; getAllProxies: the account has no DeFi Saver proxy
    case 'eth_call': return Object.values(MARKET).some(market => market.toLowerCase() === params[0].to.toLowerCase())
      ? { result: defaultAbiCoder.encode([ 'uint256' ], [ 0 ]) }
      : { result: defaultAbiCoder.encode([ 'address', 'address[]' ], [ Eth.NullAddress, [] ]) };
    default: throw new Error(`the node is not asked ${method}`);
  }
}

/*
 * Every history of this file, by name. A page asks the node under the key
 * `<history>.<page>`, so what a page asks is told apart from what another
 * asks: a page reads ranges ahead of what it answers, and those reads go on
 * after it is answered, which is also why the node answers for as long as
 * the file runs.
 */
const histories = new Map<string, History>();

t.before(() => {
  globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
    const request = new Request(input, init);
    const [ , network, key ] = new URL(request.url).pathname.split('/') as [ string, Network, string ];
    const [ name, page ] = key.split('.') as [ string, string ];
    const history = histories.get(name)!;
    const calls = await request.json() as Call[];
    const single = request.headers.get('x-single-provider') === 'true' ? { single: true as const } : {};
    const asked = history.asked.get(Number(page)) ?? [];
    history.asked.set(Number(page), asked);
    const at = (reference: string) => ({ block: reference === 'latest' ? 'latest' as const : parseInt(reference, 16) });
    for (const { method, params } of calls) {
      const what = method === 'eth_getLogs'           ? { fromBlock: parseInt(params[0].fromBlock, 16), toBlock: parseInt(params[0].toBlock, 16) }
        :          method === 'eth_getBlockByNumber' ? at(params[0])
        :          method === 'eth_call'             ? { ...at(params[1]), to: params[0].to.toLowerCase() }
        :          {};
      asked.push({ network, method, ...what, ...single });
    }
    for (const call of calls) {
      history.before?.(network, call, Number(page));
    }
    return new Response(JSON.stringify(calls.map(call => ({ jsonrpc: '2.0', id: call.id, ...answer(history, network, call, Number(page)) }))));
  }) as typeof globalThis.fetch;
});

// the fixture with Base's AERO market serving history too
function withBase(): RegistrySnapshotV1 {
  const fixture = loadRegistrySnapshotFixture();
  return {
    ...fixture,
    networks: fixture.networks.map(network => network.chainId !== 8453 ? network : {
      ...network,
      markets: network.markets.map(market => ({ ...market, capabilities: { ...market.capabilities, transactionHistory: true } })),
    }),
  };
}

type Page = { status: number, done: boolean, cursor: string, itemCount: number, items: string[], times: number[] };

type Walk = {
  // the version the pages are read against: the fixture with Base's AERO market serving history, unless named
  snapshot?: RegistrySnapshotV1,
  // what the environment sets besides
  vars?:     Partial<Env>,
  // the environment of an earlier walk, whose registry and KV the pages read instead
  env?:      Env,
  // what happens after a page is answered, before the next is asked
  between?:  (page: number, env: Env) => Promise<void>,
  // the most pages the client asks for, if none is done before: a hundred, unless named
  pages?:    number,
};

/*
 * A client paging through a history, `query` on every page, until a page is
 * done: what each page answered. Ranges are cached as in production, while
 * the logs of a range are asked of the node every time the range is read.
 */
async function walk(t: Test, name: string, history: Omit<History, 'asked'>, query: string, { snapshot = withBase(), vars = {}, env: earlier, between, pages: most = 100 }: Walk = {}): Promise<{
  pages: Page[],
  asked: History['asked'],
  env:   Env,
}> {
  const asked: History['asked'] = new Map();
  histories.set(name, { ...history, asked });
  let env = earlier;
  if (env === undefined) {
    const registry = await activeRegistryDatabase({ snapshot });
    t.teardown(() => registry.dispose());
    env = makeTestEnv({ MEMORY_CACHE_SEED: 'quiet-spells', APP_DB: registry.db, FLAGS_ETH_COMPUTATION_INDEX_BIAS: 'default', ...vars });
  }

  const pages: Page[] = [];
  let cursor: string | undefined;
  for (let page = 1; page <= most; page++) {
    const url = `https://api.test.local/account/${ACCOUNT}/transaction_history?${query}${cursor === undefined ? '' : `&cursor=${cursor}`}`;
    const response = await C3Api.fetch(new Request(url), { ...env, NODE_PROXY_KEY: `${name}.${page}` });
    if (response.status !== 200) {
      pages.push({ status: response.status, done: false, cursor: '', itemCount: 0, items: [ await response.text() ], times: [] });
      break;
    }
    const body = await response.json() as { done: boolean, cursor: string, item_count: number, items: Array<{ transaction_hash: string, timestamp: number }> };
    pages.push({ status: 200, done: body.done, cursor: body.cursor, itemCount: body.item_count, items: body.items.map(item => item.transaction_hash), times: body.items.map(item => item.timestamp) });
    if (body.done) {
      break;
    }
    cursor = body.cursor;
    await between?.(page, env);
  }
  // what the pages read ahead of what they answered reaches the node too
  await new Promise(resolve => setTimeout(resolve, 100));
  return { pages, asked, env };
}

// the ranges of logs a page asked the node for on a network
function rangesAsked(asked: History['asked'], page: number, network: Network): Array<[ number, number ]> {
  return (asked.get(page) ?? [])
    .filter(call => call.network === network && call.method === 'eth_getLogs')
    .map(call => [ call.fromBlock!, call.toBlock! ]);
}

/*
 * The ranges of a network's history KV holds, by the block each ends at, read
 * from the key it is kept under: the streams of this file have keys short
 * enough for KV to take whole, which name the range.
 */
async function rangesKept(kv: Env['kv_mainnet'], network: Network): Promise<number[]> {
  const { keys } = await kv.list({ prefix: 'rawTransactionHistoryItems' });
  return keys.flatMap(({ name }) => {
    const [ , end, kept ] = /;blockNumber:(\d+);.*;network:([a-z-]+);/.exec(name) ?? [];
    if (end === undefined || kept === undefined) {
      throw new Error(`a range is kept under a key that does not name it: ${name}`);
    }
    return kept === network ? [ Number(end) ] : [];
  });
}

/*
 * Two Base items, both further back than ten ranges of 50,000 blocks, where a
 * page stopped before: one in the newest range, which is 9,000,000 blocks
 * long, and one fifteen ranges below it. Nothing on mainnet.
 */
t.test('a history older than ten ranges of 50,000 blocks is answered, and done once read to the first block', async t => {
  const latest = FIRST['base-mainnet'] + 40 * BASE + 9_000_000;
  const items: Item[] = [
    // about 18 days back, in the newest range
    { network: 'base-mainnet', block: latest - 8_000_000 },
    // fifteen ranges below the newest, about a year back
    { network: 'base-mainnet', block: FIRST['base-mainnet'] + 26 * BASE + 5_000_000 },
  ];
  const { pages } = await walk(t, 'older', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items }, 'limit=15');

  t.equal(pages.length, 1, 'one page');
  t.same(pages[0]!.items, items.map(hashOf), 'answers both, newest first');
  t.equal(pages[0]!.done, true, 'and is done: it has read every stream to its first block');
});

/*
 * A very active account: forty Base items in the newest range, where the node
 * answers at most six logs at once and refuses a call for more, as providers
 * refuse a range too full for one answer and as the proxy reports it. Every
 * call for a whole range of ten million blocks is refused. Before, the page
 * failed with 503 UPSTREAM_UNAVAILABLE, whatever its filter.
 */
t.test('a very active account, whose ranges hold more logs than the node answers at once, is answered', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const items: Item[] = Array.from({ length: 40 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 100_000 * (index + 1) }));
  const { pages, asked } = await walk(t, 'busy', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 6 }, 'limit=50');

  t.ok(pages.every(page => page.status === 200), 'every page is answered', { statuses: pages.map(page => page.status) });
  t.same(pages.flatMap(page => page.items), items.map(hashOf), 'and the pages hold all forty items, newest first');
  t.equal(pages[pages.length - 1]!.done, true, 'the last one done');
  const based = rangesAsked(asked, 1, 'base-mainnet');
  t.ok(based.some(([ from, to ]) => to - from + 1 <= 9_000_000 / 8), 'Base was read in parts of its newest range', { ranges: based.length });
});

/*
 * Base's newest range holds nine items, a million blocks apart, and the node
 * answers at most two logs at once: the range is read as its ranges of the
 * level below, a million blocks each, one item in each. A page may load three
 * ranges, and the first spends them on the refused range and the first two
 * of its finer ranges. Its cursor holds the finer ranges' level, so the next
 * pages go on in them rather than asking for the whole range again.
 */
t.test('a page whose budget is spent in the middle of finer ranges goes on in them on the next page', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const items: Item[] = Array.from({ length: 9 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 500_000 - index * 1_000_000 }));
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages, asked, env } = await walk(t, 'finer', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 2 }, `limit=15&${aero}`,
    { vars: { TRANSACTION_HISTORY_RANGES_PER_PAGE: '3' } });

  t.ok(pages.every(page => page.status === 200), 'every page is answered', { statuses: pages.map(page => page.status) });
  t.same(pages.flatMap(page => page.items), items.map(hashOf), 'the pages answer the nine items once each, newest first');
  const kept = await env.kv_mainnet.get(pages[0]!.cursor, 'json') as { cursors: Record<string, { network: string, blockNumber: number, level: number }> };
  const [ base ] = Object.values(kept.cursors).filter(stream => stream.network === 'base-mainnet');
  t.ok(base!.level === 1 && base!.blockNumber > latest - 9_000_000 && base!.blockNumber <= latest,
    'the first page\'s cursor holds a finer range of the newest range, at its level', { base });
  const whole = (page: number) => rangesAsked(asked, page, 'base-mainnet').filter(([ from, to ]) => to === latest && to - from + 1 > 1_000_000);
  t.equal(whole(1).length > 0 && whole(2).length === 0, true, 'only the first page asks for the whole range');
  for (const [ page ] of pages.entries()) {
    t.ok(rangesAsked(asked, page + 1, 'base-mainnet').length <= 2 * 3, `page ${page + 1} asks for at most two reads of each of its three ranges`);
  }
});

/*
 * A node that refuses every range, however few blocks it spans: Base's
 * newest range is read again at each level below, down to ranges of one
 * block, and the page fails with 503 when the node refuses those too.
 */
t.test('a range the node refuses down to its finest level fails the page', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const items: Item[] = [ { network: 'base-mainnet', block: latest - 100 } ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages, asked } = await walk(t, 'finest', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: -1 }, `limit=15&${aero}`);

  t.same(pages.map(page => page.status), [ 503 ], 'the page fails');
  t.match(pages[0]!.items[0], /"code":"UPSTREAM_UNAVAILABLE"/, 'as a node that did not serve it');
  const newest = rangesAsked(asked, 1, 'base-mainnet').filter(([ , to ]) => to === latest);
  const spans = [ ...new Set(newest.map(([ from, to ]) => to - from + 1)) ].sort((a, b) => b - a);
  t.same(spans, [ 9_000_000, 1_000_000, 100_000, 10_000, 1_000, 100, 10, 1 ], 'after asking for the newest range at every level, down to one block');
  t.ok(newest.length <= 2 * 8, 'with at most two reads at each');
});

/*
 * A burst of 600 of the account's logs in one range of 1,000 Base blocks,
 * with an item above it and one below. The node answers up to 10,000 logs a
 * call, as a provider does, so only the reader refuses the burst: an answer
 * of 600 logs is longer than the 256 KiB it reads of one, about 390 logs. The
 * ranges that hold the burst are read again at each level below, down to its
 * range of 1,000 blocks, which is read as ten ranges of 100 blocks, 60 logs
 * each. When ranges of 1,000 blocks were the finest, every page that reached
 * the burst failed with 503.
 */
t.test('a burst too long for one answer in 1,000 blocks is read in ranges of 100 blocks', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const end    = FIRST['base-mainnet'] + 2 * BASE + 5_000_000;
  const items: Item[] = [
    { network: 'base-mainnet', block: latest - 500_000 },
    ...Array.from({ length: 600 }, (_, index) => ({ network: 'base-mainnet' as const, block: end - Math.floor(index * 5 / 3) })),
    { network: 'base-mainnet', block: FIRST['base-mainnet'] + BASE + 5_000_000 },
  ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages, asked } = await walk(t, 'burst', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 10_000 }, `limit=15&${aero}`);

  t.ok(pages.every(page => page.status === 200), 'every page is answered', { statuses: pages.map(page => page.status) });
  t.same(pages.flatMap(page => page.items), items.map(hashOf), 'the pages answer every item once, newest first');
  t.equal(pages[pages.length - 1]!.done, true, 'and the last is done');
  // the ranges asked within the burst's 1,000 blocks
  const burst = new Set([ ...asked.values() ].flat()
    .filter(call => call.network === 'base-mainnet' && call.method === 'eth_getLogs' && call.fromBlock! > end - 1_000 && call.toBlock! <= end)
    .map(call => `${call.fromBlock}-${call.toBlock}`));
  t.same([ ...burst ].sort(), [ `${end - 999}-${end}`, ...Array.from({ length: 10 }, (_, index) => `${end - 99 - index * 100}-${end - index * 100}`) ].sort(),
    'asking for the burst\'s range of 1,000 blocks, and for its ten ranges of 100');
});

/*
 * The same burst in one block. eth_getLogs reads no part of a block, so the
 * range of that block alone, which the reader refuses as it does the ranges
 * above it, fails the page with 503.
 */
t.test('a block whose logs are too long for one answer fails the page', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const end    = FIRST['base-mainnet'] + 2 * BASE + 5_000_000;
  const items: Item[] = [
    { network: 'base-mainnet', block: latest - 500_000 },
    ...Array.from({ length: 600 }, (_, n) => ({ network: 'base-mainnet' as const, block: end, n })),
  ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages, asked } = await walk(t, 'block', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 10_000 }, `limit=15&${aero}`);

  t.same(pages.map(page => page.status), [ 503 ], 'the page fails');
  t.match(pages[0]!.items[0], /"code":"UPSTREAM_UNAVAILABLE"/, 'as a node that did not serve it');
  t.ok(rangesAsked(asked, 1, 'base-mainnet').some(([ from, to ]) => from === end && to === end), 'after asking for the block alone');
});

/*
 * The node refuses every call that spans more than 10,000 blocks, whatever
 * it holds, as QuickNode does, and the proxy reports that as it does a range
 * too full for one answer. Mainnet's ranges of a million blocks and of 100,000 are refused, and read
 * again as ranges of 10,000, and the oldest, which holds the first block too,
 * as ranges of 1,000, down to the first block, near which the account has
 * its one item. The client follows the cursors.
 */
t.test('ranges the node refuses for the blocks they span are read in shorter ones, down to the first block', async t => {
  const item: Item = { network: 'ethereum-mainnet', block: FIRST['ethereum-mainnet'] + 123_456 };
  const usdc = `markets[]=1_${MARKET['ethereum-mainnet']}`;
  const { pages, asked } = await walk(t, 'span', { latest: { 'ethereum-mainnet': MAINNET_LATEST }, items: [ item ], span: { 'ethereum-mainnet': 10_000 } }, `limit=15&${usdc}`);

  t.ok(pages.every(page => page.status === 200), 'every page is answered', { statuses: pages.map(page => page.status) });
  t.same(pages.flatMap(page => page.items), [ hashOf(item) ], 'they answer the item once');
  t.equal(pages[pages.length - 1]!.done, true, 'and the last is done');
  const calls = [ ...asked.values() ].flat().filter(call => call.network === 'ethereum-mainnet' && call.method === 'eth_getLogs');
  const answered = calls.filter(call => call.toBlock! - call.fromBlock! + 1 <= 10_000).sort((a, b) => a.fromBlock! - b.fromBlock!);
  // the block up to which the answered calls read mainnet from its first block, without a gap
  const reached = answered.reduce((reach, call) => call.fromBlock! <= reach + 1 ? Math.max(reach, call.toBlock!) : reach, FIRST['ethereum-mainnet'] - 1);
  t.ok(answered.length < calls.length && reached === MAINNET_LATEST,
    'the node refused the longer calls, and answered calls of at most 10,000 blocks over every block from the first to the latest',
    { pages: pages.length, calls: calls.length, refused: calls.length - answered.length, reached });
});

/*
 * The same account paged one item, and seven, at a time: the cursors fall
 * inside finer ranges, at their levels, and the pages go on from there.
 */
for (const limit of [ 1, 7 ]) {
  t.test(`a very active account paged ${limit} at a time is answered, every item once, newest first`, async t => {
    const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
    const items: Item[] = Array.from({ length: 40 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 100_000 * (index + 1) }));
    const { pages } = await walk(t, `busy-${limit}`, { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 6 }, `limit=${limit}`);

    t.ok(pages.every(page => page.status === 200 && page.items.length <= limit), 'every page is answered, within its limit');
    t.same(pages.flatMap(page => page.items), items.map(hashOf), 'and the pages hold all forty items, once each, newest first');
    t.equal(pages[pages.length - 1]!.done, true, 'the last one done');
  });
}

/*
 * Items crowd Base's first block and the ends of its finer ranges: the oldest
 * range, which starts at the first block, is refused, and so is the oldest of
 * its ranges of the level below, which is read at the level below again.
 * Every item is answered once.
 */
t.test('the oldest range, refused down two levels, is read from the first block, every item once', async t => {
  const first  = FIRST['base-mainnet'];
  const latest = first + 2 * BASE + 9_000_000;
  const items: Item[] = [ first + 1_000_001, first + 1_000_000, first + 100_001, first + 100_000, first ]
    .map(block => ({ network: 'base-mainnet' as const, block }));
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages, asked } = await walk(t, 'oldest', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 2 }, `limit=15&${aero}`);

  t.ok(pages.every(page => page.status === 200), 'every page is answered');
  t.same(pages.flatMap(page => page.items), items.map(hashOf), 'and they answer the five items once each, newest first');
  t.equal(pages[pages.length - 1]!.done, true, 'the last one done');
  const spans = new Set([ ...asked.values() ].flat().filter(call => call.network === 'base-mainnet' && call.method === 'eth_getLogs' && call.fromBlock === first)
    .map(call => call.toBlock! - call.fromBlock! + 1));
  t.same([ ...spans ].sort((a, b) => b - a), [ 10_000_001, 1_000_001, 100_001 ], 'reading from the first block at levels 0, 1 and 2');
});

/*
 * A cursor stops among the items of a range the node answered whole, and on
 * the next page the node refuses that range for its size. The page reads it
 * again from the finer range that holds the item the cursor stopped at, past
 * that item, since the finer ranges above it hold only items the client has:
 * of eight items in Base's newest range, the first page answers four, and
 * the next reads the range from its range of level 1 that holds the fourth,
 * which the node refuses too, and so from the range of level 2 that holds
 * it. With a budget of one range a page, each page stops right after such a
 * refusal, and its cursor goes on in the finer range, still at the item.
 * Before, the page asked the client to start over, and a client whose pages
 * met the same refusal again never got past its first page.
 */
t.test('a cursor whose range the node refuses on the next page goes on in the finer range that holds its item', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  // eight items 300,000 blocks apart, in three of the newest range's ranges of level 1
  const items: Item[] = Array.from({ length: 8 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 300_000 * (index + 1) }));
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  for (const budget of [ undefined, '1' ]) {
    const { pages, asked } = await walk(t, `changed-${budget ?? 'default'}`, { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: page => page === 1 ? undefined : 2 }, `limit=4&${aero}`,
      budget === undefined ? {} : { vars: { TRANSACTION_HISTORY_RANGES_PER_PAGE: budget } });
    const what = budget === undefined ? 'the default budget' : 'a budget of one range';

    t.ok(pages.every(page => page.status === 200), `with ${what}, every page is answered`, { statuses: pages.map(page => page.status) });
    t.same(pages[0]!.items, items.slice(0, 4).map(hashOf), 'the first, whose range the node answers whole, with the four newest items');
    t.same(pages.flatMap(page => page.items), items.map(hashOf), 'and the pages answer every item once, newest first');
    t.equal(pages[pages.length - 1]!.done, true, 'the last done');
    // the ranges the pages after the first ask for that end above the fourth item
    const above = new Set([ ...asked.keys() ].filter(page => page > 1).flatMap(page => rangesAsked(asked, page, 'base-mainnet'))
      .filter(([ , to ]) => to > items[3]!.block).map(([ from, to ]) => `${from}-${to}`));
    t.same([ ...above ].sort(), [ `${latest - 9_000_000 + 1}-${latest}`, `${latest - 2_000_000 + 1}-${latest - 1_000_000}` ].sort(),
      'they ask for none of them but the newest range and its range of level 1 that holds the fourth item, both refused');
  }
});

/*
 * Alchemy serves Ethereum on every other page, and on the pages between a
 * node that refuses every call that spans more than 10,000 blocks, as
 * QuickNode, its fallback, does. No page finds the ranges the page before it
 * read in KV, as when it is served where KV has not taken them yet, so a
 * page that node serves can resume among the items of a range Alchemy
 * answered whole, which it refuses, and go on in the finer range that holds
 * the item its cursor stopped at. Forty items 30,000 blocks apart, three or
 * four in each range of 100,000 blocks, are paged one, and five, at a time.
 * Before, the first page that node served asked the client to start over,
 * and a client whose pages changed provider the same way again never got
 * past its first page.
 */
for (const limit of [ 1, 5 ]) {
  t.test(`pages ${limit} at a time, served by a provider that changes on every page, answer every item once, newest first`, async t => {
    const items: Item[] = Array.from({ length: 40 }, (_, index) => ({ network: 'ethereum-mainnet' as const, block: MAINNET_LATEST - 1_000 - index * 30_000 }));
    const usdc = `markets[]=1_${MARKET['ethereum-mainnet']}`;
    const span = (page: number) => page % 2 === 0 ? { 'ethereum-mainnet': 10_000 } : undefined;
    const { pages, asked, env } = await walk(t, `providers-${limit}`, { latest: { 'ethereum-mainnet': MAINNET_LATEST }, items, span }, `limit=${limit}&${usdc}`, {
      between: async (_, { kv_mainnet }) => {
        const { keys } = await kv_mainnet.list({ prefix: 'rawTransactionHistoryItems' });
        await Promise.all(keys.map(({ name }) => kv_mainnet.delete(name)));
      },
    });

    t.ok(pages.every(page => page.status === 200 && page.items.length <= limit), 'every page is answered, within its limit', { statuses: pages.map(page => page.status) });
    t.same(pages.flatMap(page => page.items), items.map(hashOf), 'and the pages answer every item once, newest first');
    t.equal(pages[pages.length - 1]!.done, true, 'the last done');
    // the pages that node served that resumed among the items of a range it refused: the first range a page asks for is where its cursor stopped
    const resumedInRefused: number[] = [];
    for (let page = 2; page <= pages.length; page += 2) {
      const [ first ] = rangesAsked(asked, page, 'ethereum-mainnet');
      const kept = await env.kv_mainnet.get(pages[page - 2]!.cursor, 'json') as { cursors: Record<string, { network: Network, transactionHash: string }> };
      const stopped = Object.values(kept.cursors).find(cursor => cursor.network === 'ethereum-mainnet')!;
      if (first !== undefined && first[1] - first[0] + 1 > 10_000 && stopped.transactionHash !== '0x0') {
        resumedInRefused.push(page);
      }
    }
    t.ok(resumedInRefused.length > 1, 'more than one page that node served resumed among the items of a range it refused', { pages: resumedInRefused });
  });
}

/*
 * Base's latest block ends a range of level 0, so the newest range is one the
 * grid would cache: it is read from the node on every first page all the
 * same, since no page caches a range that ends within its network's
 * confirmations of the head its pagination started from, as a reorg can still
 * change it. Two first pages read the same history against the same KV.
 */
t.test('the newest range is read from the node on every first page, even where the latest block ends a range', async t => {
  const latest = FIRST['base-mainnet'] + 3 * BASE;
  const items: Item[] = [ { network: 'base-mainnet', block: latest - 1_000 } ];
  const registry = await activeRegistryDatabase({ snapshot: withBase() });
  t.teardown(() => registry.dispose());
  const asked: History['asked'] = new Map();
  histories.set('head', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, asked });
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'quiet-spells', APP_DB: registry.db, FLAGS_ETH_COMPUTATION_INDEX_BIAS: 'default' });
  for (const page of [ 1, 2 ]) {
    const url = `https://api.test.local/account/${ACCOUNT}/transaction_history?limit=15&markets[]=8453_${MARKET['base-mainnet']}`;
    const response = await C3Api.fetch(new Request(url), { ...env, NODE_PROXY_KEY: `head.${page}` });
    t.equal(response.status, 200, `first page ${page} is answered`);
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  for (const page of [ 1, 2 ]) {
    t.ok(rangesAsked(asked, page, 'base-mainnet').some(([ , to ]) => to === latest), `first page ${page} asks the node for the newest range`);
  }
  t.notOk(rangesAsked(asked, 2, 'base-mainnet').some(([ , to ]) => to === latest - BASE), 'while the second reads the range below it from the cache');
});

/*
 * The node refuses mainnet's ranges of a million blocks and of 100,000, as
 * QuickNode does, so the newest range is read as one of 10,000 blocks, which ends at the latest block: here a range end of that
 * level, so the grid alone would cache it. It holds two of the account's
 * items, one in the latest block, and the pages answer one item each: the
 * first the newer, and the next, which goes on in that range, the older.
 * Then the chain reorganizes: the latest block holds another of the
 * account's transactions instead, and the chain goes on a block. A new walk
 * answers that transaction, and not the one it replaced: no page of the
 * first walk cached the range, which ends within the confirmations of the
 * head its pagination started from. Before, the next page, which knew no
 * head, cached it, and the new walk read it from KV, with the transaction
 * replaced.
 */
t.test('no page caches a range that ends near the head, so a walk after a reorg there answers the new chain', async t => {
  const latest = FIRST['ethereum-mainnet'] + 767 * 10_000;
  const replaced:    Item = { network: 'ethereum-mainnet', block: latest };
  const older:       Item = { network: 'ethereum-mainnet', block: latest - 5_000 };
  const replacement: Item = { network: 'ethereum-mainnet', block: latest, n: 1 };
  const usdc  = `markets[]=1_${MARKET['ethereum-mainnet']}`;
  const span  = { 'ethereum-mainnet': 10_000 };
  const depth = confirmationsOf('ethereum-mainnet');

  const before = await walk(t, 'reorg', { latest: { 'ethereum-mainnet': latest }, items: [ replaced, older ], span }, `limit=1&${usdc}`, { pages: 2 });
  t.same(before.pages.map(page => page.items), [ [ hashOf(replaced) ], [ hashOf(older) ] ], 'the first page answers the newer item, and the next the older');
  for (const page of [ 1, 2 ]) {
    t.ok(rangesAsked(before.asked, page, 'ethereum-mainnet').some(([ from, to ]) => to === latest && to - from + 1 === 10_000), `page ${page} asks the node for the newest range`);
  }
  t.same((await rangesKept(before.env.kv_mainnet, 'ethereum-mainnet')).filter(end => latest - end < depth), [],
    `and neither caches a range that ends fewer than ${depth} blocks below the head`);

  const after = await walk(t, 'reorged', { latest: { 'ethereum-mainnet': latest + 1 }, items: [ replacement, older ], span }, `limit=1&${usdc}`,
    { env: before.env, pages: 2 });
  t.same(after.pages.map(page => page.items), [ [ hashOf(replacement) ], [ hashOf(older) ] ],
    'after the reorg, a new walk answers the transaction that replaced the newer item, and not the one it replaced');
  const kept = await rangesKept(after.env.kv_mainnet, 'ethereum-mainnet');
  t.ok(kept.length > 0 && kept.every(end => latest + 1 - end >= depth), `it caches the ranges further down it reads, and none that ends fewer than ${depth} blocks below its head`, { kept });
});

/*
 * The first page answers two of the account's items near Base's head, at
 * limit 2, and the next would go on past the second in the same range, which
 * holds a third. Then the chain reorganizes: the second item's transaction is
 * dropped. The next page reads the range again from the node, as it is too
 * near the head to be cached, and does not find the item its cursor stopped
 * at, so it cannot tell which of the range's items the client has: rather
 * than answer the first again, it asks the client to start over, and the
 * client, starting over, gets the chain as it is now, every item once.
 */
t.test('a cursor whose item a reorg dropped asks the client to start over', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const newer:   Item = { network: 'base-mainnet', block: latest - 10 };
  const dropped: Item = { network: 'base-mainnet', block: latest - 20 };
  const older:   Item = { network: 'base-mainnet', block: latest - 30 };
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: [ newer, dropped, older ] };

  const { pages, env } = await walk(t, 'dropped', history, `limit=2&${aero}`, {
    between: async () => { histories.get('dropped')!.items = [ newer, older ]; },
  });
  t.same(pages.map(page => page.status), [ 200, 409 ], 'the first page is answered, and the next, its item gone, is not');
  t.same(pages[0]!.items, [ hashOf(newer), hashOf(dropped) ], 'the first page answers the newer item and the one the reorg drops');
  t.match(pages[1]!.items[0], /"code":"REGISTRY_VERSION_CHANGED"/, 'the next asks the client to start over');

  const restarted = await walk(t, 'dropped-restarted', { ...history, items: [ newer, older ] }, `limit=2&${aero}`, { env });
  t.same(restarted.pages.flatMap(page => page.items), [ hashOf(newer), hashOf(older) ], 'starting over, the client gets the chain as it is now, every item once');
});

/*
 * The first page answers two of the account's items near Base's head, at
 * limit 2, and the next would go on past the second in the same range, which
 * holds a third. Then the chain reorganizes from below the first: the second
 * stays in its block, a new block of another hash, and the first moves below
 * it, keeping its transaction. The next page finds the item its cursor
 * stopped at, but in a block of another hash: rather than answer the first
 * again, below it now, it asks the client to start over, and the client,
 * starting over, gets the chain as it is now, every item once.
 */
t.test('a cursor whose item a reorg moved into another block asks the client to start over', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const moved:  Item = { network: 'base-mainnet', block: latest - 10 };
  const stayed: Item = { network: 'base-mainnet', block: latest - 11 };
  const older:  Item = { network: 'base-mainnet', block: latest - 30 };
  const reorged: Item[] = [ { ...stayed, fork: 1 }, { network: 'base-mainnet', block: latest - 13, hash: hashOf(moved), fork: 1 }, older ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: [ moved, stayed, older ] };

  const { pages, env } = await walk(t, 'moved', history, `limit=2&${aero}`, {
    between: async () => { histories.get('moved')!.items = reorged; },
  });
  t.same(pages.map(page => page.status), [ 200, 409 ], 'the first page is answered, and the next, its item in another block, is not');
  t.same(pages[0]!.items, [ hashOf(moved), hashOf(stayed) ], 'the first page answers the item the reorg moves, and the one it stops at');
  t.match(pages[1]!.items[0], /"code":"REGISTRY_VERSION_CHANGED"/, 'the next asks the client to start over, rather than answer the moved item again');

  const reorg = { network: 'base-mainnet' as const, from: latest - 13, fork: 1 };
  const restarted = await walk(t, 'moved-restarted', { ...history, items: reorged, reorg }, `limit=2&${aero}`, { env });
  t.same(restarted.pages.flatMap(page => page.items), [ hashOf(stayed), hashOf(moved), hashOf(older) ], 'starting over, the client gets the chain as it is now, every item once');
});

/*
 * An initiator filter that drops every item the first page enriches, so the
 * page stops at an item it dropped, among the items of mainnet's newest
 * range, with nothing answered. Then a reorg replaces that item's block: the
 * item stays at its height, in a block of another hash. The next page finds
 * it there and asks the client to start over, as it does for an item it
 * answered.
 */
t.test('a cursor at an item the filter dropped, whose block a reorg replaced, asks the client to start over', async t => {
  const latest = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + 55_000_000 };
  const items: Item[] = [
    ...Array.from({ length: 55 }, (_, index): Item => ({ network: 'ethereum-mainnet', block: 22_900_000 - index * 10 })),
    ...Array.from({ length: 5 }, (_, index): Item => ({ network: 'ethereum-mainnet', block: 22_800_000 - index * 10, from: OTHER })),
  ];
  const { pages, env } = await walk(t, 'filter-moved', { latest, items }, 'limit=15&initiated_by[]=other', {
    between: async () => { histories.get('filter-moved')!.items = items.map((item, index) => index === 50 ? { ...item, fork: 1 } : item); },
  });

  const kept = await env.kv_mainnet.get(pages[0]!.cursor, 'json') as { cursors: Record<string, { network: Network, transactionHash: string, itemBlockHash?: string | null }> };
  const stopped = Object.values(kept.cursors).find(cursor => cursor.network === 'ethereum-mainnet')!;
  t.same([ stopped.transactionHash, stopped.itemBlockHash ], [ hashOf(items[50]!), logsOf(items[50]!)[0]!.blockHash ],
    'the first page stops at an item the filter dropped, and its cursor names that item\'s block');
  t.same(pages.map(page => [ page.status, page.itemCount ]), [ [ 200, 0 ], [ 409, 0 ] ], 'the first page answers nothing, and the next, the item in a block of another hash, is not answered');
  t.match(pages[1]!.items[0], /"code":"REGISTRY_VERSION_CHANGED"/, 'it asks the client to start over');
});

/*
 * Base's head is 100 blocks above a range end, and a page reads one range:
 * the newest, above that end, whose two blocks above it hold two of the
 * account's items. The first page answers both, at limit 2, and its cursor
 * goes on from the range below, past them, with no item of its own to tell
 * a reorg by. Then the chain reorganizes from the range end: the older item
 * stays in its block, a new block of another hash, and the newer moves down
 * to the range end, keeping its transaction, into the range the cursor goes
 * on from. Before, the next page answered it again; now the head the
 * pagination started from is another block, and the next page asks the
 * client to start over, and the client, starting over, gets the chain as it
 * is now, every item once.
 */
t.test('a reorg below the head a pagination started from asks the client to start over, past the cursor\'s own range', async t => {
  const end    = FIRST['base-mainnet'] + 2 * BASE;
  const latest = end + 100;
  const newer:  Item = { network: 'base-mainnet', block: end + 2 };
  const stayed: Item = { network: 'base-mainnet', block: end + 1 };
  const reorg = { network: 'base-mainnet' as const, from: end, fork: 1 };
  const reorged: Item[] = [ { ...stayed, fork: 1 }, { network: 'base-mainnet', block: end, hash: hashOf(newer), fork: 1 } ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: [ newer, stayed ] };

  const { pages, env } = await walk(t, 'crossed', history, `limit=2&${aero}`, {
    vars:    { TRANSACTION_HISTORY_RANGES_PER_PAGE: '1' },
    between: async () => { Object.assign(histories.get('crossed')!, { items: reorged, reorg }); },
  });
  t.same(pages.map(page => page.status), [ 200, 409 ], 'the first page is answered, and the next, its head replaced, is not');
  t.same(pages[0]!.items, [ hashOf(newer), hashOf(stayed) ], 'the first page answers the two items of the newest range');
  const { cursors } = await env.kv_mainnet.get(pages[0]!.cursor, 'json') as { cursors: Record<string, { blockNumber: number, transactionHash: string }> };
  t.ok(Object.values(cursors).some(cursor => cursor.blockNumber === end && cursor.transactionHash === '0x0'), 'whose cursor goes on from the range below, with no item of its own');
  t.match(pages[1]!.items[0], /"code":"REGISTRY_VERSION_CHANGED"/, 'the next asks the client to start over, rather than answer the moved item again');

  const restarted = await walk(t, 'crossed-restarted', { ...history, items: reorged, reorg }, `limit=2&${aero}`, { env });
  t.same(restarted.pages.flatMap(page => page.items), [ hashOf(stayed), hashOf(newer) ], 'starting over, the client gets the chain as it is now, every item once');
});

/*
 * The first page answers a deposit in Base's newest blocks and the newer of
 * two mainnet items, at limit 2: it reads Base to its first block, and goes
 * on in mainnet. Then Base reorganizes, and the deposit is gone. The next
 * page reads no more of Base, but checks its head as it checks mainnet's:
 * rather than answer the rest of mainnet and be done with a deposit the
 * chain no longer holds, it asks the client to start over, and the client,
 * starting over, gets the chain as it is now.
 */
t.test('a reorg on a network a pagination has read to its first block asks the client to start over', async t => {
  const latest  = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const deposit: Item = { network: 'base-mainnet', block: latest - 10 };
  const newer:   Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 1_000 };
  const older:   Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 2_000 };
  const reorg = { network: 'base-mainnet' as const, from: latest - 10, fork: 1 };
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: [ deposit, newer, older ] };

  const { pages, env } = await walk(t, 'base-ended', history, 'limit=2', {
    between: async () => { Object.assign(histories.get('base-ended')!, { items: [ newer, older ], reorg }); },
  });
  t.same(pages.map(page => page.status), [ 200, 409 ], 'the first page is answered, and the next, Base\'s head replaced, is not');
  t.same(pages[0]!.items, [ hashOf(deposit), hashOf(newer) ], 'the first page answers the deposit and the newer mainnet item');
  const { cursors } = await env.kv_mainnet.get(pages[0]!.cursor, 'json') as { cursors: Record<string, { network: Network, ended?: boolean }> };
  const streams = Object.values(cursors);
  t.ok(streams.some(cursor => cursor.network === 'base-mainnet') && streams.every(cursor => cursor.network !== 'base-mainnet' || cursor.ended === true), 'having read Base to its first block');
  t.ok(streams.some(cursor => cursor.network === 'ethereum-mainnet' && cursor.ended !== true), 'and not mainnet');
  t.match(pages[1]!.items[0], /"code":"REGISTRY_VERSION_CHANGED"/, 'the next asks the client to start over, rather than end the history with the deposit');

  const restarted = await walk(t, 'base-ended-restarted', { ...history, items: [ newer, older ], reorg }, 'limit=2', { env });
  t.same(restarted.pages.flatMap(page => page.items), [ hashOf(newer), hashOf(older) ], 'starting over, the client gets the chain as it is now');
});

/*
 * Base's head is 100 blocks above a range end, and the newest range, above
 * it, holds two of the account's items. The first page reads that range and
 * answers both, and then, while it reads the ranges below, the chain
 * reorganizes from the range end: the older item stays in its block, a new
 * block of another hash, and the newer moves down to the range end, keeping
 * its transaction, into a range the page has yet to read. Before, the page
 * answered the newer item again and was done; now, once it has read, it
 * finds the head it started from replaced and asks the client to start
 * over, and the client, starting over, gets the chain as it is now, every
 * item once.
 */
t.test('a reorg while a page reads asks the client to start over, even on a page that would be done', async t => {
  const end    = FIRST['base-mainnet'] + 2 * BASE;
  const latest = end + 100;
  const newer:  Item = { network: 'base-mainnet', block: end + 2 };
  const stayed: Item = { network: 'base-mainnet', block: end + 1 };
  const reorg = { network: 'base-mainnet' as const, from: end, fork: 1 };
  const reorged: Item[] = [ { ...stayed, fork: 1 }, { network: 'base-mainnet', block: end, hash: hashOf(newer), fork: 1 } ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: [ newer, stayed ] };

  const { pages, env } = await walk(t, 'mid-page', {
    ...history,
    // the reorg lands once the page has read the newest range, before the node answers it a range below
    before: (network, call) => {
      if (network === 'base-mainnet' && call.method === 'eth_getLogs' && parseInt(call.params[0].toBlock, 16) <= end) {
        Object.assign(histories.get('mid-page')!, { items: reorged, reorg, before: undefined });
      }
    },
  }, `limit=15&${aero}`);
  t.same(pages.map(page => page.status), [ 409 ], 'the first page, which would read the history whole, is not answered');
  t.match(pages[0]!.items[0], /"code":"REGISTRY_VERSION_CHANGED"/, 'it asks the client to start over, rather than answer the moved item twice');

  const restarted = await walk(t, 'mid-page-restarted', { ...history, items: reorged, reorg }, `limit=15&${aero}`, { env });
  t.same(restarted.pages.map(page => [ page.status, page.done ]), [ [ 200, true ] ], 'starting over, one page reads the history whole');
  t.same(restarted.pages[0]!.items, [ hashOf(stayed), hashOf(newer) ], 'and answers the chain as it is now, every item once');
});

/*
 * The first page reads Base's head, and the node it asks, once it has read,
 * for the block at that height has none: it is behind the node that
 * answered the head, or a reorg left the chain shorter than the head, which
 * can have dropped what the page read there. The page fails with 503, and
 * the client asks again, as a later page does. Before, a first page was
 * answered, as from a node that had not caught up yet, and when it was done,
 * no page told the client of such a reorg.
 */
t.test('a page whose node has no block at its head fails with 503, a first page too', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const items: Item[] = [ { network: 'base-mainnet', block: latest - 10 }, { network: 'base-mainnet', block: latest - 20 } ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages } = await walk(t, 'behind', {
    latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest },
    items,
    behind: network => network === 'base-mainnet',
  }, `limit=15&${aero}`);

  t.same(pages.map(page => page.status), [ 503 ], 'the first page, which would be done, fails with no block at the head');
  t.match(pages[0]!.items[0], /UPSTREAM_UNAVAILABLE/, 'as a node that did not serve it');

  // a node that falls behind after the first page: the next page fails so too
  const later = await walk(t, 'behind-later', {
    latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest },
    items,
    behind: (network, page) => network === 'base-mainnet' && page > 1,
  }, `limit=1&${aero}`);

  t.same(later.pages.map(page => page.status), [ 200, 503 ], 'a first page with its head block is answered, and the next, with none, is not');
  t.same(later.pages[0]!.items, [ hashOf(items[0]!) ], 'the first page answers the newer item');
  t.match(later.pages[1]!.items[0], /UPSTREAM_UNAVAILABLE/, 'and the next fails as a node that did not serve it');
});

/*
 * A deposit in mainnet's newest blocks, and an item further down, which a
 * first walk answers. Then a reorg re-includes the deposit's transaction at
 * the same height, with the same logs, in a block a second later. A new
 * walk answers the new block's time: the first did not cache the deposit
 * enriched, as its block was within mainnet's confirmations of the head.
 * Before, the new walk answered it from KV, at the time of the block the
 * reorg replaced. The item further down is cached enriched as before.
 */
t.test('an item near the head is not cached enriched, so a walk after a reorg answers the time of its new block', async t => {
  const deposit: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 10 };
  const settled: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 1_000 };
  const usdc = `markets[]=1_${MARKET['ethereum-mainnet']}`;
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST }, items: [ deposit, settled ] };
  const at = (item: Item) => timestampOf(history, item.network, item.block);

  const before = await walk(t, 'retimed', history, `limit=15&${usdc}`);
  t.same(before.pages.map(page => [ page.items, page.times ]), [ [ [ hashOf(deposit), hashOf(settled) ], [ at(deposit), at(settled) ] ] ],
    'a first walk answers both, at the times of their blocks');
  const { keys } = await before.env.kv_mainnet.list({ prefix: 'enrichTransactionHistoryItem' });
  t.equal(keys.length, 1, 'and caches only the item further down enriched');

  const reorg = { network: 'ethereum-mainnet' as const, from: deposit.block, fork: 1 };
  const after = await walk(t, 'retimed-reorged', { ...history, items: [ { ...deposit, fork: 1 }, settled ], reorg }, `limit=15&${usdc}`, { env: before.env });
  t.same(after.pages.map(page => [ page.items, page.times ]), [ [ [ hashOf(deposit), hashOf(settled) ], [ at(deposit) + 1, at(settled) ] ] ],
    'after the reorg, a new walk answers the deposit at the time of the block that replaced its own');
});

/*
 * An item that KV holds enriched from before this change, under version 7,
 * at the time of a block a reorg has since replaced at the same height with
 * one a second later: the code before kept an item enriched however near the
 * head its block was. The item has settled since. A new walk answers the time
 * of the block it is in now: items are kept enriched under version 8, and
 * none kept before is read. Before, the walk answered the time KV held.
 */
t.test('an item KV holds enriched from before, at the time of a block a reorg replaced, is enriched anew', async t => {
  const item: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 1_000 };
  const usdc = `markets[]=1_${MARKET['ethereum-mainnet']}`;
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST }, items: [ item ] };
  const at = timestampOf(history, item.network, item.block);

  const first = await walk(t, 'kept', history, `limit=15&${usdc}`);
  const kv = first.env.kv_mainnet;
  const { keys } = await kv.list({ prefix: 'enrichTransactionHistoryItem' });
  t.same(keys.map(({ name }) => name.split(':')[0]), [ 'enrichTransactionHistoryItem-v8' ], 'a walk keeps the item enriched under version 8');

  // as the code before kept it: under version 7, at the time of the block the reorg then replaced
  const [ { name } ] = keys;
  const before = name.replace(/^enrichTransactionHistoryItem-v\d+:/, 'enrichTransactionHistoryItem-v7:');
  await kv.put(before, (await kv.get(name))!);
  if (before !== name) {
    await kv.delete(name);
  }

  const reorg = { network: 'ethereum-mainnet' as const, from: item.block, fork: 1 };
  const after = await walk(t, 'kept-reorged', { ...history, items: [ { ...item, fork: 1 } ], reorg }, `limit=15&${usdc}`, { env: first.env });
  t.same(after.pages.map(page => [ page.items, page.times ]), [ [ [ hashOf(item) ], [ at + 1 ] ] ],
    'a new walk answers the item at the time of the block it is in now, not the one KV held');
});

/*
 * A supply in mainnet's newest blocks, and one three ranges down. Every page
 * asks for what it reads near the head, the ranges that end fewer than
 * mainnet's confirmations below it and the block of an item there and the
 * account's balances at it, for the account's DeFi Saver proxies, and for
 * the head it checks them against, and the first page for the head itself,
 * which it reads the proxies at, of the network's top-ranked provider
 * alone (X-Single-Provider): the proxy would otherwise ask the provider that
 * stands in as its fallback, or ask another a call the first failed, and
 * that one's chain can differ from the first's near the head, where the head
 * check, asked of the first, would not see it, or lack the head's block yet.
 * Before, only the ranges near the head and the head check were asked so.
 * The ranges further down, and the block of the item there and the balances
 * at it, are asked of any.
 */
t.test('a page asks for what it reads near the head, and for the head, of a single provider, and for the rest of any', async t => {
  const supply: Log[] = [ { event: 'Supply' } ];
  const near: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 10, logs: supply };
  const far: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 3 * RANGE['ethereum-mainnet'], logs: supply };
  const usdc = `markets[]=1_${MARKET['ethereum-mainnet']}`;
  const { pages, asked } = await walk(t, 'single', { latest: { 'ethereum-mainnet': MAINNET_LATEST }, items: [ near, far ] }, `limit=1&${usdc}`);

  t.same(pages.flatMap(page => page.items), [ hashOf(near), hashOf(far) ], 'the pages answer both items, newest first');
  const mainnet = [ ...asked.values() ].flat().filter(call => call.network === 'ethereum-mainnet');
  const depth = confirmationsOf('ethereum-mainnet');
  const logs = mainnet.filter(call => call.method === 'eth_getLogs');
  t.ok(logs.some(call => call.single === true), 'a range near the head is asked of a single provider');
  t.same(logs.filter(call => (call.single === true) !== (MAINNET_LATEST - call.toBlock! < depth)).map(call => [ call.fromBlock, call.toBlock ]), [],
    'and so is every one near the head, and no other');
  for (const [ item, single, which ] of [ [ near, true, 'near the head, of a single provider' ], [ far, false, 'further down, of any' ] ] as const) {
    const blocks   = mainnet.filter(call => call.method === 'eth_getBlockByNumber' && call.block === item.block);
    const balances = mainnet.filter(call => call.method === 'eth_call' && call.to === MARKET['ethereum-mainnet'].toLowerCase() && call.block === item.block);
    t.ok(blocks.length > 0 && blocks.every(call => (call.single === true) === single), `the block of the item ${which}`, { blocks });
    t.ok(balances.length >= 2 && balances.every(call => (call.single === true) === single), `and the balances at it`, { balances });
  }
  for (const [ page, calls ] of asked) {
    const heads = calls.filter(call => call.network === 'ethereum-mainnet' && call.method === 'eth_getBlockByNumber' && (call.block === 'latest' || call.block === MAINNET_LATEST));
    t.same(heads, [
      ...(page === 1 ? [ { network: 'ethereum-mainnet', method: 'eth_getBlockByNumber', block: 'latest', single: true } ] : []),
      { network: 'ethereum-mainnet', method: 'eth_getBlockByNumber', block: MAINNET_LATEST, single: true },
    ], `page ${page} asks for the head once, of a single provider${page === 1 ? ', after the latest block, of the same' : ''}`);
    const proxies = calls.filter(call => call.network === 'ethereum-mainnet' && call.method === 'eth_call' && call.to !== MARKET['ethereum-mainnet'].toLowerCase());
    t.ok(proxies.length > 0 && proxies.every(call => call.single === true), `and for the account's DeFi Saver proxies, of a single provider`, { proxies });
  }
});

/*
 * A deposit in mainnet's newest blocks, whose log the node answers from one
 * chain, while it answers the block at its height, and the head, from
 * another, whose block there holds the same transaction a second later: as
 * a provider whose chain differs from the log's near the head would, or a
 * reorg that lands between the reads. The page fails with 503, and the
 * client asks again. Before, it answered the deposit at the time of the
 * other chain's block, and the head check let it pass.
 */
t.test('an item near the head whose block is not the one its log names fails the page with 503', async t => {
  const deposit: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 10 };
  const usdc = `markets[]=1_${MARKET['ethereum-mainnet']}`;
  const { pages } = await walk(t, 'other-chain', {
    latest: { 'ethereum-mainnet': MAINNET_LATEST },
    items:  [ deposit ],
    // the blocks from the deposit's up are of a chain other than its log's
    reorg:  { network: 'ethereum-mainnet', from: deposit.block, fork: 1 },
  }, `limit=15&${usdc}`);

  t.same(pages.map(page => page.status), [ 503 ], 'the page, which would be done, fails');
  t.match(pages[0]!.items[0], /UPSTREAM_UNAVAILABLE/, 'as a node that did not serve it');
});

/*
 * A burst of the account's items in Base's newest blocks, one in each of the
 * ten below the latest, where the node answers at most two logs at once: the
 * newest range, and those below it the burst reaches, are read down to
 * ranges of one block. Then the chain reorganizes from the burst's newest
 * block, which holds another of the account's transactions instead, and goes
 * on a block. A new walk answers that transaction, and not the one it
 * replaced: the first cached none of the ranges within Base's confirmations
 * of its head. Before, a first page cached every range of one block there
 * but the newest, and the new walk read the burst's newest block from KV,
 * with the transaction replaced. The new walk asks the node again for none
 * of the ranges further down that it answered for the first: KV holds them.
 */
t.test('a burst at the head read in ranges of one block is not cached, so a walk after a reorg of its newest block answers the new chain', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_005;
  const burst: Item[] = Array.from({ length: 10 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 1 - index }));
  const replaced    = burst[0]!;
  const replacement: Item = { ...replaced, n: 1 };
  const aero  = `markets[]=8453_${MARKET['base-mainnet']}`;
  const depth = confirmationsOf('base-mainnet');

  const before = await walk(t, 'burst-head', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: burst, cap: 2 }, `limit=15&${aero}`);
  t.same(before.pages.map(page => [ page.status, page.done ]), [ [ 200, true ] ], 'one page reads the history to its first block');
  t.same(before.pages[0]!.items, burst.map(hashOf), 'and answers the burst, newest first');
  t.ok(rangesAsked(before.asked, 1, 'base-mainnet').some(([ from, to ]) => from === replaced.block && to === replaced.block), 'reading its newest block alone');
  const keptBefore = await rangesKept(before.env.kv_mainnet, 'base-mainnet');
  t.ok(keptBefore.length > 0 && keptBefore.every(end => latest - end >= depth), `it caches the ranges further down, and none that ends fewer than ${depth} blocks below its head`, { kept: keptBefore });

  const reorged = [ replacement, ...burst.slice(1) ];
  const after = await walk(t, 'burst-reorged', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest + 1 }, items: reorged, cap: 2 }, `limit=15&${aero}`,
    { env: before.env });
  t.same(after.pages.flatMap(page => page.items), reorged.map(hashOf),
    'after the reorg, a new walk answers the transaction that replaced the burst\'s newest item, and not the one it replaced');
  const keptAfter = await rangesKept(after.env.kv_mainnet, 'base-mainnet');
  t.ok(keptAfter.every(end => latest + 1 - end >= depth), `it caches none that ends fewer than ${depth} blocks below its head`, { kept: keptAfter });
  const held  = (from: number, to: number) => reorged.filter(item => item.block >= from && item.block <= to).length;
  const asked = [ ...after.asked.keys() ].flatMap(page => rangesAsked(after.asked, page, 'base-mainnet'));
  t.ok(asked.length > 0, 'it asks the node for ranges');
  t.same(asked.filter(([ from, to ]) => latest - to >= depth && held(from, to) <= 2), [],
    'but for none the first walk cached: only for those too near the head, and those it refuses');
});

/*
 * Base's items crowd the 300,000 blocks around a range end of level 1, one
 * every thousand blocks, and the node answers at most a hundred logs at
 * once: the ranges of level 1 there are refused, and the stream reads them at
 * level 2. A page that resumes a cursor of level 2 stays at that level,
 * rather than reading ahead into the range of level 1 that ends there, which
 * the node refused on the first page and would refuse again.
 */
t.test('a page that resumes among finer ranges stays at their level', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const end    = FIRST['base-mainnet'] + 2 * BASE + 8_000_000;
  const items: Item[] = Array.from({ length: 300 }, (_, index) => ({ network: 'base-mainnet' as const, block: end + 150_000 - index * 1_000 }));
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages, asked } = await walk(t, 'resumed', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 100 }, `limit=15&${aero}`);

  t.ok(pages.every(page => page.status === 200), 'every page is answered');
  t.same(pages.flatMap(page => page.items), items.map(hashOf), 'the pages answer the items once each, newest first');
  const refused = (page: number) => rangesAsked(asked, page, 'base-mainnet').filter(([ from, to ]) => to === end && to - from + 1 === 1_000_000);
  t.ok(refused(1).length > 0, 'the first page reads ahead into the range of level 1 that ends among the items');
  t.same([ ...asked.keys() ].filter(page => page > 1 && refused(page).length > 0), [], 'and no later page asks for it again');
});

/*
 * Mainnet's USDC market logs the account every 200 blocks for 300,000 blocks,
 * fifty times in each range of level 2 and five hundred in each of level 1,
 * and the node answers at most 250 logs at once: the ranges of level 1 there
 * are refused, and read at level 2. The pages ask for the WETH market, which
 * shares the stream, so they read on through every range. A second walk
 * reads those ranges of level 2 from KV, which keeps the count of their logs
 * with their items, 100 each, at least what a dense range holds: it stays at
 * level 2 as the first walk does, and asks the node for no more refused
 * ranges than the first.
 */
t.test('a walk over finer ranges KV holds stays at their level', async t => {
  const WETH_MARKET = '0xa17581a9e3356d9a858b789d68b4d866e593ae94';
  const items: Item[] = Array.from({ length: 1_500 }, (_, index) => ({ network: 'ethereum-mainnet' as const, block: MAINNET_LATEST - 1 - index * 200 }));
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST }, items, cap: 250 };
  const query = `limit=15&markets[]=1_${WETH_MARKET}`;
  const cold = await walk(t, 'cold', history, query);
  const warm = await walk(t, 'warm', history, query, { env: cold.env });

  t.ok([ ...cold.pages, ...warm.pages ].every(page => page.status === 200 && page.items.length === 0), 'every page is answered, with no item of the WETH market');
  const refused = (asked: History['asked']) => [ ...asked.values() ].flat()
    .filter(call => call.method === 'eth_getLogs' && items.filter(item => item.block >= call.fromBlock! && item.block <= call.toBlock!).length > 250)
    .map(call => `${call.fromBlock}-${call.toBlock}`);
  t.ok(refused(cold.asked).length > 0, 'the first walk is refused ranges of level 1');
  t.ok(refused(warm.asked).length <= refused(cold.asked).length, 'and the second no more of them', { cold: refused(cold.asked).length, warm: refused(warm.asked).length });
  for (const [ walked, which ] of [ [ cold, 'first' ], [ warm, 'second' ] ] as const) {
    t.equal(new Set(refused(walked.asked)).size, refused(walked.asked).length, `the ${which} walk asks for no refused range twice`);
  }
});

/*
 * Mainnet's USDC market logs 60 actions a block in the 100 blocks of one
 * range of level 4, which only the first of a range's two reads matches, as
 * when the account supplies collateral to another. The pages ask for the
 * WETH market, which shares the stream, so they read on through those blocks
 * to a WETH item below them, after one above. A range of ten blocks there
 * holds 600 logs in that read, an answer longer than the 256 KiB the reader
 * takes, and is refused, while a range of one block holds 60, too few to keep
 * the stream at its level: after every ten of them, the stream goes back up
 * to the next range of ten blocks, which is refused again. Nothing is loaded
 * ahead past such a range until it is taken, so a range of ten blocks is
 * asked for at most twice on a page: once loaded ahead beside the first of
 * them, which the node refuses, and once when the stream goes back up to it.
 * When the ranges past it were loaded ahead, each refusal dropped them, and
 * a page asked for one up to eight times.
 */
t.test('a stream that goes back up to a range the node refuses loads nothing past it until it is taken', async t => {
  const WETH_MARKET = '0xa17581a9e3356d9a858b789d68b4d866e593ae94';
  // a range end of level 4, about half a million blocks below the latest
  const end = FIRST['ethereum-mainnet'] + 7_168_400;
  const weth: Item[] = [ end + 5_000, end - 5_000 ].map(block => ({ network: 'ethereum-mainnet' as const, block, logs: [ { market: WETH_MARKET } ] }));
  const items: Item[] = [
    ...weth,
    ...Array.from({ length: 100 * 60 }, (_, index) => ({
      network: 'ethereum-mainnet' as const, block: end - Math.floor(index / 60), n: index % 60, logs: [ { account: 'first' as const } ],
    })),
  ];
  const { pages, asked } = await walk(t, 'climbs', { latest: { 'ethereum-mainnet': MAINNET_LATEST }, items }, `limit=15&markets[]=1_${WETH_MARKET}`);

  t.ok(pages.every(page => page.status === 200), 'every page is answered', { statuses: pages.map(page => page.status) });
  t.same(pages.flatMap(page => page.items), weth.map(hashOf), 'the pages answer the two WETH items once each, newest first');
  t.equal(pages[pages.length - 1]!.done, true, 'and the last is done');
  // how often each page asked for each range of more than one block that reaches into the 100 blocks, all of which the node refuses
  const asks = new Map<string, { page: number, range: string, blocks: number, times: number }>();
  for (const [ page, calls ] of asked) {
    for (const { network, method, fromBlock, toBlock } of calls) {
      if (network === 'ethereum-mainnet' && method === 'eth_getLogs' && fromBlock! < toBlock! && fromBlock! <= end && toBlock! > end - 100) {
        const range = `${fromBlock}-${toBlock}`;
        const ask = asks.get(`${page}:${range}`) ?? { page, range, blocks: toBlock! - fromBlock! + 1, times: 0 };
        asks.set(`${page}:${range}`, { ...ask, times: ask.times + 1 });
      }
    }
  }
  t.ok([ ...asks.values() ].some(ask => ask.blocks === 10), 'the node refuses the ranges of ten blocks there');
  t.same([ ...asks.values() ].filter(ask => ask.times > (ask.blocks === 10 ? 2 : 1)), [],
    'and a page asks for each at most twice, and for each longer range it refuses once');
});

/*
 * With a budget of ten ranges a page, a burst of forty items just below Base's
 * latest block, refused down to ranges of 1,000 blocks, then three items far
 * below it: each page reads a few of the burst's ranges, whose ranges of
 * 1,000 blocks hold too few logs to keep the stream at their level, so past
 * the burst the pages climb back to longer ranges and reach the first block,
 * where a cursor that kept the level of its range would hold them at 1,000
 * blocks down to it.
 */
t.test('past a burst, pages with a small budget go back to longer ranges', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const items: Item[] = [
    ...Array.from({ length: 40 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 1 - index * 1_000 })),
    ...[ 5_000_000, 15_000_000, 25_000_000 ].map(behind => ({ network: 'base-mainnet' as const, block: latest - behind })),
  ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages } = await walk(t, 'climb', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 6 }, `limit=15&${aero}`,
    { vars: { TRANSACTION_HISTORY_RANGES_PER_PAGE: '10' } });

  t.ok(pages.every(page => page.status === 200), 'every page is answered');
  t.same(pages.flatMap(page => page.items), items.map(hashOf), 'the pages answer the items once each, newest first');
  t.equal(pages[pages.length - 1]!.done, true, 'and the last is done');
  t.ok(pages.length <= 30, 'within thirty pages', { pages: pages.length });
});

/*
 * Mainnet answers 150 items newer than Base's one, which waits for them
 * across ten pages, and the Base range below its item holds 600, more than
 * the node answers at once. Base reads no range while it holds its item, so
 * that range is asked for once, when Base needs it, rather than on every
 * page it waits.
 */
t.test('a stream that holds an item reads no range ahead it may not need', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const below  = [ FIRST['base-mainnet'] + BASE + 1, FIRST['base-mainnet'] + 2 * BASE ] as const;
  const items: Item[] = [
    ...Array.from({ length: 150 }, (_, index) => ({ network: 'ethereum-mainnet' as const, block: MAINNET_LATEST - 1 - index * 5 })),
    { network: 'base-mainnet', block: latest - 1_000_000 },
    ...Array.from({ length: 600 }, (_, index) => ({ network: 'base-mainnet' as const, block: below[1] - index * 10_000 })),
  ];
  const history = { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 100 };
  const { pages, asked } = await walk(t, 'waits', history, 'limit=15');

  t.ok(pages.every(page => page.status === 200), 'every page is answered');
  const order = pages.flatMap(page => page.items);
  t.same([ ...order ].sort(), items.map(hashOf).sort(), 'the pages answer every item once');
  t.equal(order.indexOf(hashOf(items[150]!)), 150, 'Base\'s item after mainnet\'s 150');
  const refused = [ ...asked.values() ].flat().filter(call => call.network === 'base-mainnet' && call.fromBlock === below[0] && call.toBlock === below[1]);
  t.equal(refused.length, 1, 'and the range of 600 is asked for once');
});

/*
 * Base's newest range holds 100 items, which take seven pages to answer, and
 * the range below it 600, more than the node answers at once. Base reads no
 * range while it holds items to answer, so that range is asked for once, on
 * the page that needs it.
 */
t.test('a stream reads no range ahead while it holds items to answer', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const below  = [ FIRST['base-mainnet'] + BASE + 1, FIRST['base-mainnet'] + 2 * BASE ] as const;
  const items: Item[] = [
    ...Array.from({ length: 100 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 1 - index * 1_000 })),
    ...Array.from({ length: 600 }, (_, index) => ({ network: 'base-mainnet' as const, block: below[1] - index * 10_000 })),
  ];
  const aero = `markets[]=8453_${MARKET['base-mainnet']}`;
  const { pages, asked } = await walk(t, 'holds', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 100 }, `limit=15&${aero}`);

  t.ok(pages.every(page => page.status === 200), 'every page is answered');
  t.same(pages.flatMap(page => page.items), items.map(hashOf), 'the pages answer the items once each, newest first');
  const refused = [ ...asked.values() ].flat().filter(call => call.fromBlock === below[0] && call.toBlock === below[1]);
  t.equal(refused.length, 1, 'and the range of 600 is asked for once');
});

/*
 * The same account, from a node that fails a call for more than six logs with
 * another error: the proxy's mask of a rate limit, or of a provider that
 * failed the call. Such an error says nothing of the range, so the range is
 * not read in parts, and the page fails as it did before.
 */
t.test('a range the node fails with another error is not read in parts, and fails the page', async t => {
  const latest = FIRST['base-mainnet'] + 2 * BASE + 9_000_000;
  const items: Item[] = Array.from({ length: 40 }, (_, index) => ({ network: 'base-mainnet' as const, block: latest - 100_000 * (index + 1) }));
  const refusal = { code: -32000, message: 'upstream error' };
  const { pages, asked } = await walk(t, 'masked', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, cap: 6, refusal }, 'limit=50');

  t.same(pages.map(page => page.status), [ 503 ], 'the first page fails');
  t.match(pages[0]!.items[0], /"code":"UPSTREAM_UNAVAILABLE"/, 'as a node that did not serve it');
  const based = rangesAsked(asked, 1, 'base-mainnet');
  t.ok(based.length > 0 && based.every(([ from, to ]) => to - from + 1 >= 9_000_000), 'and Base was read in whole ranges only', { ranges: based });
});

/*
 * A page reads ranges, enriches items and reads latest blocks ahead of what
 * it answers, and returns once it holds `limit` items, or fails at the first
 * one it awaits that failed. One the node fails that the page never awaits
 * does not reject unobserved; a page that awaits it fails with 503
 * UPSTREAM_UNAVAILABLE. Every walk reads through a KV of its own
 * (makeTestEnv), so every range below Base's newest is asked of the node.
 */
function unobservedRejections(t: Test): unknown[] {
  const unobserved: unknown[] = [];
  const record = (reason: unknown) => { unobserved.push(reason); };
  process.on('unhandledRejection', record);
  t.teardown(() => { process.off('unhandledRejection', record); });
  return unobserved;
}

t.test('a range read ahead that the node fails is answered past, and the page that takes it fails', async t => {
  const unobserved = unobservedRejections(t);
  const below = FIRST['base-mainnet'] + 31 * BASE;
  const latest = below + 7_000_000;
  // two items in Base's newest range, which ends at `latest`; nothing below it
  const items: Item[] = [ { network: 'base-mainnet', block: latest - 1_000 }, { network: 'base-mainnet', block: latest - 2_000 } ];
  // every range below the newest, which the pages read ahead, is not served
  const unserved = (network: Network, { method, params }: Call) => (true
    && network === 'base-mainnet' && method === 'eth_getLogs' && parseInt(params[0].toBlock, 16) <= below
  );
  const { pages } = await walk(t, 'ahead', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, unserved }, 'limit=1');

  t.same(pages.map(page => page.status), [ 200, 200, 503 ], 'two pages are answered, and the third fails');
  t.same(pages.slice(0, 2).map(page => page.items), items.map(item => [ hashOf(item) ]), 'with an item each, newest first');
  t.match(pages[2]!.items[0], /"code":"UPSTREAM_UNAVAILABLE"/, 'the third, which takes the range below, as a node that did not serve it');
  t.strictSame(unobserved, [], 'and no range a page read ahead rejects unobserved');
});

t.test('an item enriched ahead that the node fails is answered past, and the page that takes it fails', async t => {
  const unobserved = unobservedRejections(t);
  const latest = FIRST['base-mainnet'] + 11 * BASE + 3_000_000;
  const items: Item[] = [ { network: 'base-mainnet', block: latest - 1_000 }, { network: 'base-mainnet', block: latest - 2_000 } ];
  // the block of the older item, which a page enriches beside the newer one, is not served
  const unserved = (network: Network, { method, params }: Call) => (true
    && network === 'base-mainnet' && method === 'eth_getBlockByNumber' && params[0] === Eth.Hex.fromNumber(items[1]!.block)
  );
  const { pages } = await walk(t, 'enriched', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items, unserved }, 'limit=1');

  t.same(pages.map(page => page.status), [ 200, 503 ], 'the first page is answered, and the second fails');
  t.same(pages[0]!.items, [ hashOf(items[0]!) ], 'the first with the newer item');
  t.match(pages[1]!.items[0], /"code":"UPSTREAM_UNAVAILABLE"/, 'the second, which takes the older one, as a node that did not serve it');
  t.strictSame(unobserved, [], 'and no item a page enriched ahead rejects unobserved');
});

/*
 * A first page starts the first range of every stream, and the latest block
 * of every network it reads, before it awaits any of them. When the node
 * fails them all, the page fails at the first it awaits, and the others,
 * which fail too, are never awaited.
 */
t.test('a first page that fails at one first range or latest block leaves none of the others rejecting unobserved', async t => {
  const unobserved = unobservedRejections(t);
  const latest = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + 30 * BASE + 5_000_000 };

  const ranges = await walk(t, 'first', { latest, items: [], unserved: (_, { method }) => method === 'eth_getLogs' }, 'limit=15');
  t.same(ranges.pages.map(page => page.status), [ 503 ], 'a first page whose ranges the node fails fails');

  const blocks = await walk(t, 'latest', { latest, items: [], unserved: (_, { method, params }) => method === 'eth_getBlockByNumber' && params[0] === 'latest' }, 'limit=15');
  t.same(blocks.pages.map(page => page.status), [ 503 ], 'and so does one whose latest blocks the node fails');

  t.strictSame(unobserved, [], 'and neither leaves another first range or latest block rejecting unobserved');
});

/*
 * Between two Base items, fifteen ranges hold nothing, and mainnet holds an
 * item older than both. The page after the first reads on through the quiet
 * ranges to the second Base item, which is newer than mainnet's, before it
 * answers either.
 */
t.test('a quiet spell longer than ten ranges between two items neither ends the history nor reorders it', async t => {
  const latest = FIRST['base-mainnet'] + 30 * BASE + 5_000_000;
  const items: Item[] = [
    { network: 'base-mainnet', block: latest - 1_000_000 },
    // about 354 days back
    { network: 'base-mainnet', block: latest - 1_000_000 - 152_000_000 },
    // about 463 days back
    { network: 'ethereum-mainnet', block: MAINNET_LATEST - 3_333_333 },
  ];
  const { pages } = await walk(t, 'spell', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items }, 'limit=1');

  t.same(pages.map(page => page.items), [ ...items.map(item => [ hashOf(item) ]), [] ], 'all three are answered, newest first');
  t.same(pages.map(page => page.done), [ false, false, false, true ],
    'and the history is done only once a page has read both streams to their first blocks');
});

/*
 * Base's latest block is 50 ranges more than a page's budget above its first
 * block, and its one item is 30 ranges past the budget. A page answers what
 * it has read when the budget is spent, which can be nothing, and the next
 * page reads on from where it stopped.
 */
t.test('a page whose budget is spent answers what it has, done: false, and the next reads on from where it stopped', async t => {
  const latest = FIRST['base-mainnet'] + (MAX_LOG_RANGES_PER_PAGE + 50) * BASE - 1;
  const item: Item = { network: 'base-mainnet', block: latest - (MAX_LOG_RANGES_PER_PAGE + 30) * BASE + 5_000_000 };
  const { pages, asked } = await walk(t, 'budget', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: [ item ] }, 'limit=15');

  t.equal(pages.length, 2, 'two pages');
  const [ first, second ] = pages as [ Page, Page ];
  t.same([ first.status, first.itemCount, first.items, first.done ], [ 200, 0, [], false ],
    'the first holds no item, and is not done');
  t.match(first.cursor, /^[0-9a-f]{64}$/, 'and hands out a cursor');
  const firstRanges = [ ...rangesAsked(asked, 1, 'ethereum-mainnet'), ...rangesAsked(asked, 1, 'base-mainnet') ];
  t.ok(firstRanges.length <= 2 * MAX_LOG_RANGES_PER_PAGE, `which read at most ${MAX_LOG_RANGES_PER_PAGE} ranges, two reads each`,
    { asked: firstRanges.length });

  t.same([ second.status, second.items, second.done ], [ 200, [ hashOf(item) ], true ],
    'the second, read with that cursor, answers the item, and is done');
  const lowest = Math.min(...rangesAsked(asked, 1, 'base-mainnet').map(([ from ]) => from));
  const below  = rangesAsked(asked, 2, 'base-mainnet');
  t.ok(below.length > 0 && below.every(([ , to ]) => to < lowest), 'it read Base only below what the first page read');
});

/*
 * The account's first page holds nothing and is not done, as above, and its
 * cursor holds the positions the account's history was read to. Another
 * account's history can hold items in the ranges they have passed: sent for
 * another account, the cursor is refused, where before it went on from them,
 * past such items. Sent for the account, written as a wallet writes it, in
 * mixed case, it goes on.
 */
t.test('a cursor sent for another account is refused, and goes on for its own, in whatever case', async t => {
  const latest = FIRST['base-mainnet'] + (MAX_LOG_RANGES_PER_PAGE + 50) * BASE - 1;
  const item: Item = { network: 'base-mainnet', block: latest - (MAX_LOG_RANGES_PER_PAGE + 30) * BASE + 5_000_000 };
  const { pages, env } = await walk(t, 'wallets', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items: [ item ] }, 'limit=15', { pages: 1 });
  const [ first ] = pages as [ Page ];
  t.same([ first.status, first.itemCount, first.done ], [ 200, 0, false ], 'the first page holds no item, and is not done');

  const next = (account: string, page: number) => C3Api.fetch(
    new Request(`https://api.test.local/account/${account}/transaction_history?limit=15&cursor=${first.cursor}`),
    { ...env, NODE_PROXY_KEY: `wallets.${page}` },
  );
  const other = await next(OTHER, 2);
  t.same([ other.status, await other.text() ], [ 400, 'Cursor is for another account' ], 'sent for another account, the cursor is refused');
  const own = await next('0x420f253087044b8BCf028dd89F8fe83Ba6275E84', 3);
  t.equal(own.status, 200, 'sent for the account, in mixed case, it is answered');
  const body = await own.json() as { done: boolean, items: Array<{ transaction_hash: string }> };
  t.same([ body.items.map(answered => answered.transaction_hash), body.done ], [ [ hashOf(item) ], true ],
    'with the item, read on from where the first page stopped, and done');
});

/*
 * Mainnet's items, among them two transactions of one block and the items
 * either side of a block that ends a range, and Base's, some of them in the
 * newest ranges and the rest more ranges below than a page's budget. Paged
 * with a limit of seven, and of one, the pages answer every item once,
 * newest first.
 */
t.test('pages answer every item once, newest first, whatever the limit', async t => {
  const latest: Record<'ethereum-mainnet' | 'base-mainnet', number> = {
    'ethereum-mainnet': MAINNET_LATEST,
    'base-mainnet':     FIRST['base-mainnet'] + (MAX_LOG_RANGES_PER_PAGE + 50) * BASE - 1,
  };
  const mainnetGrid = FIRST['ethereum-mainnet'] + 5 * RANGE['ethereum-mainnet'];
  const baseGrid    = FIRST['base-mainnet'] + (MAX_LOG_RANGES_PER_PAGE + 40) * BASE;
  const items: Item[] = [
    { network: 'ethereum-mainnet', block: 22_500_000, n: 0 },
    { network: 'ethereum-mainnet', block: 22_500_000, n: 1 },
    { network: 'ethereum-mainnet', block: mainnetGrid },
    { network: 'ethereum-mainnet', block: mainnetGrid + 1 },
    ...Array.from({ length: 36 }, (_, index): Item => ({ network: 'ethereum-mainnet', block: 22_950_000 - index * 190_000 })),
    { network: 'base-mainnet', block: latest['base-mainnet'] - 10_000 },
    { network: 'base-mainnet', block: latest['base-mainnet'] - 30_000_010 },
    { network: 'base-mainnet', block: baseGrid },
    { network: 'base-mainnet', block: baseGrid + 1 },
    ...[ 39.5, 29.5, 20.25, 9.5, 4.5, 0 ].map((ranges): Item => ({ network: 'base-mainnet', block: FIRST['base-mainnet'] + ranges * BASE })),
  ];
  const history = { latest, items };
  const timestamp = (item: Item) => timestampOf(history, item.network, item.block);
  /*
   * Newest first. On one network, a later block comes before an earlier one
   * of the same second, and a later transaction of a block before an earlier
   * one, as a stream answers them.
   */
  const expected = [ ...items ]
    .sort((a, b) => timestamp(b) - timestamp(a) || b.block - a.block || (b.n ?? 0) - (a.n ?? 0))
    .map(hashOf);
  const times = (network: Network) => new Set(items.filter(item => item.network === network).map(timestamp));
  t.notOk([ ...times('ethereum-mainnet') ].some(time => times('base-mainnet').has(time)), 'no item of one network shares its time with one of the other');
  t.equal(timestamp(items.find(item => item.block === baseGrid)!), timestamp(items.find(item => item.block === baseGrid + 1)!),
    'while the Base items either side of the end of a range share their second');
  t.ok(items.some(item => item.network === 'base-mainnet' && latest['base-mainnet'] - item.block > MAX_LOG_RANGES_PER_PAGE * BASE),
    'and some items are further down than one page reads');

  for (const limit of [ 7, 1 ]) {
    const { pages } = await walk(t, `stitch${limit}`, history, `limit=${limit}`);
    const answered = pages.flatMap(page => page.items);
    t.same(answered, expected, `with a limit of ${limit}, the pages answer every item once, newest first`);
    t.ok(pages.every(page => page.status === 200 && page.items.length <= limit), 'none answers more than the limit');
    t.same(pages.map(page => page.done), pages.map((_, index) => index === pages.length - 1),
      'and only the last is done');
  }
});

/*
 * An initiator filter that drops every item a page enriches: 55 transactions
 * the account sent, and below them 5 that another address sent. A page stops
 * once it has enriched its share of items, and says it is not done.
 */
t.test('a page whose filter drops every item it enriches is not done, and the next goes on', async t => {
  const latest = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + 55_000_000 };
  const items: Item[] = [
    ...Array.from({ length: 55 }, (_, index): Item => ({ network: 'ethereum-mainnet', block: 22_900_000 - index * 10 })),
    ...Array.from({ length: 5 }, (_, index): Item => ({ network: 'ethereum-mainnet', block: 22_800_000 - index * 10, from: OTHER })),
  ];
  const { pages } = await walk(t, 'filter', { latest, items }, 'limit=15&initiated_by[]=other');

  t.same(pages.map(page => [ page.status, page.items.length, page.done ]), [ [ 200, 0, false ], [ 200, 5, true ] ],
    'the first page holds none of them and is not done; the next holds the five, and is done');
  t.same(pages[1]!.items, items.slice(55).map(hashOf), 'newest first');
});

/*
 * Mainnet holds nothing, so the first page reads it to its first block: the
 * pages after it read none of mainnet's ranges, nor its latest block, and ask
 * the node only for the block at the head their pagination started from,
 * which tells a reorg there.
 */
t.test('a stream read back to its first block is not read again', async t => {
  const latest = FIRST['base-mainnet'] + 30 * BASE + 5_000_000;
  const items: Item[] = [
    { network: 'base-mainnet', block: latest - 1_000_000 },
    { network: 'base-mainnet', block: latest - 12 * BASE },
  ];
  const { pages, asked, env } = await walk(t, 'ended', { latest: { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': latest }, items }, 'limit=1');

  t.equal(pages.length, 3, 'three pages');
  const kept = await env.kv_mainnet.get(pages[0]!.cursor, 'json') as { cursors: Record<string, { network: Network, ended: boolean }> };
  t.same(Object.values(kept.cursors).map(cursor => [ cursor.network, cursor.ended ]),
    [ [ 'ethereum-mainnet', true ], [ 'base-mainnet', false ] ], 'the first page\'s cursor holds mainnet\'s stream ended, and Base\'s not');
  t.ok(rangesAsked(asked, 1, 'ethereum-mainnet').length > 0, 'once the first page has read it');
  for (const page of [ 2, 3 ]) {
    t.same((asked.get(page) ?? []).filter(call => call.network === 'ethereum-mainnet'), [ { network: 'ethereum-mainnet', method: 'eth_getBlockByNumber', block: MAINNET_LATEST, single: true } ],
      `page ${page} asks the node only for mainnet's head, of a single provider`);
  }
});

/*
 * An environment can lower the ranges a page reads, but not raise them: a
 * value above the default, or one that is no whole number, leaves the
 * default. Lowered, the first pages of an account without history are empty
 * and not done until its streams are read back to their first blocks: on
 * mainnet's eight ranges and Base's 70, or 250.
 */
t.test('an environment can lower the ranges a page reads, and only lower them', async t => {
  const short = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + 70 * BASE - 1 };
  const long  = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + (MAX_LOG_RANGES_PER_PAGE + 50) * BASE - 1 };

  const lowered = await walk(t, 'lowered', { latest: short, items: [] }, 'limit=15', { vars: { TRANSACTION_HISTORY_RANGES_PER_PAGE: '20' } });
  t.same(lowered.pages.map(page => [ page.status, page.items.length ]), [ [ 200, 0 ], [ 200, 0 ], [ 200, 0 ], [ 200, 0 ] ],
    'set to 20, the 78 ranges take four pages, each empty');
  t.same(lowered.pages.map(page => page.done), lowered.pages.map((_, index) => index === lowered.pages.length - 1), 'only the last of them done');
  const firstRanges = [ ...rangesAsked(lowered.asked, 1, 'ethereum-mainnet'), ...rangesAsked(lowered.asked, 1, 'base-mainnet') ];
  t.ok(firstRanges.length <= 2 * 20, 'the first reads at most 20 ranges, two reads each', { asked: firstRanges.length });

  const unread = await walk(t, 'unread', { latest: short, items: [] }, 'limit=15', { vars: { TRANSACTION_HISTORY_RANGES_PER_PAGE: 'twenty' } });
  t.same(unread.pages.map(page => [ page.status, page.done ]), [ [ 200, true ] ], 'set to what is no whole number, one page reads them all');

  const raised = await walk(t, 'raised', { latest: long, items: [] }, 'limit=15', { vars: { TRANSACTION_HISTORY_RANGES_PER_PAGE: '500' } });
  t.same(raised.pages.map(page => [ page.status, page.done ]), [ [ 200, false ], [ 200, true ] ],
    `set above ${MAX_LOG_RANGES_PER_PAGE}, a page still reads no more than that`);
});

/*
 * Mainnet's USDC market alone, while Base's stream, 31 ranges above its first
 * block, holds nothing: a page reads no stream whose items the filter drops
 * whole, and the node is never asked about Base. Before, a first page read
 * Base back to its first block before it answered, within the budget it
 * shares with mainnet: with a budget of ten ranges, which mainnet's eight fit
 * in, three empty pages followed the first, not done while they read Base on.
 */
t.test('a page reads no stream the markets filter drops whole', async t => {
  const latest = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + 30 * BASE + 5_000_000 };
  const items: Item[] = [
    { network: 'ethereum-mainnet', block: 22_900_000 },
    { network: 'ethereum-mainnet', block: 22_500_000 },
    { network: 'ethereum-mainnet', block: 21_000_000 },
  ];
  const usdc = `markets[]=1_${MARKET['ethereum-mainnet']}`;
  const askedOfBase = (asked: History['asked']) => [ ...asked.values() ].flat().filter(call => call.network === 'base-mainnet');

  const paged = await walk(t, 'filtered', { latest, items }, `limit=1&${usdc}`);
  t.same(paged.pages.map(page => page.items), [ ...items.map(item => [ hashOf(item) ]), [] ], 'the pages answer mainnet\'s items, newest first');
  t.same(paged.pages.map(page => page.done), [ false, false, false, true ], 'and only the last is done');
  t.same(askedOfBase(paged.asked), [], 'the node is never asked about Base');

  const budget = await walk(t, 'budgeted', { latest, items }, `limit=15&${usdc}`, { vars: { TRANSACTION_HISTORY_RANGES_PER_PAGE: '10' } });
  t.same(budget.pages.map(page => [ page.items, page.done ]), [ [ items.map(hashOf), true ] ],
    'with a budget mainnet\'s eight ranges fit in, one page answers every item and is done');
  t.same(askedOfBase(budget.asked), [], 'and Base takes none of the budget');
});

/*
 * Four streams: mainnet's WBTC market on a rewards contract of its own, so
 * read apart from mainnet's other markets, Base's, and Scroll's, in ranges of
 * 250,000 blocks. Each holds an item in a block that ends one of its ranges
 * and one in the block after. One block holds a transaction in which the
 * account is only the second address, logged before one in which it is the
 * first; another a transaction that logs two of mainnet's markets; and
 * another a transaction of each mainnet stream. Paged two at a time, with no
 * filter and with mainnet's USDC market alone, which drops items before they
 * are enriched, the pages answer every item they keep once, newest first.
 */
t.test('several streams, two on one network and one in ranges of another size, page every item once, newest first', async t => {
  const WBTC         = '0xe85dc543813b8c2cfeaac371517b925a166a9293';
  const WBTC_REWARDS = '0x2222222222222222222222222222222222222222';
  const WETH_MARKET  = '0xa17581a9e3356d9a858b789d68b4d866e593ae94';
  const fixture = loadRegistrySnapshotFixture();
  const snapshot: RegistrySnapshotV1 = {
    ...fixture,
    networks: fixture.networks.map(network => ({
      ...network,
      markets: network.markets.map(market => ({
        ...market,
        capabilities: { ...market.capabilities, transactionHistory: true },
        contracts:    market.contracts.comet === WBTC ? { ...market.contracts, rewards: WBTC_REWARDS } : market.contracts,
      })),
    })),
  };
  const wbtcFirst = 21_820_087;
  const latest = {
    'ethereum-mainnet': MAINNET_LATEST,
    'base-mainnet':     FIRST['base-mainnet'] + 12 * BASE + 3_000_000,
    'scroll-mainnet':   FIRST['scroll-mainnet'] + 30 * RANGE['scroll-mainnet'] + 100_000,
  };
  const grid = (network: Network, ranges: number, first = FIRST[network]) => first + ranges * RANGE[network];
  const wbtc = (block: number, n = 0): Item => ({ network: 'ethereum-mainnet', block, n, logs: [ { market: WBTC } ] });
  const items: Item[] = [
    { network: 'ethereum-mainnet', block: grid('ethereum-mainnet', 5) },
    { network: 'ethereum-mainnet', block: grid('ethereum-mainnet', 5) + 1 },
    { network: 'ethereum-mainnet', block: 22_400_000, n: 0, logs: [ { account: 'second' } ] },
    { network: 'ethereum-mainnet', block: 22_400_000, n: 1 },
    { network: 'ethereum-mainnet', block: 22_100_000, logs: [ {}, { market: WETH_MARKET, account: 'first' } ] },
    { network: 'ethereum-mainnet', block: 21_700_000, logs: [ { market: WETH_MARKET } ] },
    { network: 'ethereum-mainnet', block: 22_800_000, n: 0 },
    wbtc(22_800_000, 1),
    wbtc(grid('ethereum-mainnet', 1, wbtcFirst)),
    wbtc(grid('ethereum-mainnet', 1, wbtcFirst) + 1),
    wbtc(wbtcFirst),
    { network: 'base-mainnet', block: grid('base-mainnet', 7) },
    { network: 'base-mainnet', block: grid('base-mainnet', 7) + 1 },
    { network: 'base-mainnet', block: latest['base-mainnet'] },
    { network: 'scroll-mainnet', block: grid('scroll-mainnet', 20) },
    { network: 'scroll-mainnet', block: grid('scroll-mainnet', 20) + 1 },
    { network: 'scroll-mainnet', block: FIRST['scroll-mainnet'] },
  ];
  const history = { latest, items };
  const byHash = new Map(items.map(item => [ hashOf(item), item ]));
  // the items that log mainnet's USDC market, which a filter to that market keeps
  const usdc = (item: Item) => item.network === 'ethereum-mainnet'
    && (item.logs ?? [ {} ]).some(log => (log.market ?? MARKET['ethereum-mainnet']) === MARKET['ethereum-mainnet']);

  for (const [ name, query, kept, what ] of [
    [ 'streams', 'limit=2', items, 'with no filter' ],
    [ 'usdc', `limit=2&markets[]=1_${MARKET['ethereum-mainnet']}`, items.filter(usdc), 'with mainnet\'s USDC market alone' ],
  ] as const) {
    const { pages } = await walk(t, name, history, query, { snapshot });
    const answered = pages.flatMap(page => page.items);
    t.same([ ...answered ].sort(), kept.map(hashOf).sort(), `${what}, the pages answer every item kept, once each`);
    const order = answered.map(hash => byHash.get(hash)!);
    t.ok(order.every((item, index) => index === 0 || (true
      && timestampOf(history, order[index - 1]!.network, order[index - 1]!.block) >= timestampOf(history, item.network, item.block)
      && (order[index - 1]!.network !== item.network || order[index - 1]!.block >= item.block)
    )), 'newest first', { answered });
    t.ok(pages.every(page => page.status === 200 && page.items.length <= 2), 'none answers more than the limit');
    t.same(pages.map(page => page.done), pages.map((_, index) => index === pages.length - 1), 'and only the last is done');
  }
});

/*
 * A transaction signed without a chain ID has one hash on every network that
 * includes it. Here Base and mainnet each hold one such transaction of the
 * account, in a block of their own, as the newest item of their newest range,
 * which holds an older item too. The first page answers the two, at limit 2,
 * and the cursor of each stream stops at the transaction. Before, the page
 * kept the hash of an item's block by its transaction alone, so one of the
 * cursors named the other network's block, and the next page, finding its
 * item in a block of another hash, asked the client to start over. Now each
 * cursor names its own network's block, and the next page goes on past it.
 */
t.test('cursors that stop at one transaction on two networks name each its own block, and the next page goes on past it', async t => {
  const latest = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + 2 * BASE + 9_000_000 };
  const shared = '0x5a4e000000000000000000000000000000000000000000000000000000000001';
  const onBase:    Item = { network: 'base-mainnet', block: latest['base-mainnet'] - 100, hash: shared };
  const onMainnet: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 1_000, hash: shared };
  const olderOnMainnet: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 10_000 };
  const olderOnBase:    Item = { network: 'base-mainnet', block: latest['base-mainnet'] - 1_000_000 };
  const history = { latest, items: [ onBase, onMainnet, olderOnMainnet, olderOnBase ] };

  const { pages, env } = await walk(t, 'shared', history, 'limit=2');
  t.ok(pages.every(page => page.status === 200), 'every page is answered', { statuses: pages.map(page => page.status), first: pages.find(page => page.status !== 200)?.items });
  t.same(pages[0]!.items, [ shared, shared ], 'the first page answers the transaction on both networks');
  t.same(pages.flatMap(page => page.items), [ shared, shared, hashOf(olderOnMainnet), hashOf(olderOnBase) ], 'and the pages answer every item once, newest first');

  const kept = await env.kv_mainnet.get(pages[0]!.cursor, 'json') as { cursors: Record<string, { network: Network, transactionHash: string, itemBlockHash?: string | null }> };
  const named = (network: Network) => Object.values(kept.cursors).find(cursor => cursor.network === network)!;
  t.same([ named('ethereum-mainnet').transactionHash, named('ethereum-mainnet').itemBlockHash ], [ shared, logsOf(onMainnet)[0]!.blockHash ],
    'the first page\'s mainnet cursor names the transaction in mainnet\'s block');
  t.same([ named('base-mainnet').transactionHash, named('base-mainnet').itemBlockHash ], [ shared, logsOf(onBase)[0]!.blockHash ],
    'and its Base cursor in Base\'s');

  /*
   * The transaction where the filter drops it, as the account sent it, while
   * the filter keeps the older items, which another address sent, Base's
   * newer than mainnet's. At limit 1 the first page answers Base's, and
   * mainnet, which holds its own to answer, keeps its cursor at the
   * transaction, where the filter dropped it. Mainnet's newest item, sent by
   * the account too, is dropped before the page reads Base's range: before,
   * Base's block then stood for the transaction when mainnet dropped it, and
   * the next page asked the client to start over.
   */
  const newerOnMainnet: Item = { network: 'ethereum-mainnet', block: MAINNET_LATEST - 500 };
  const otherOnMainnet: Item = { ...olderOnMainnet, from: OTHER };
  const otherOnBase:    Item = { network: 'base-mainnet', block: latest['base-mainnet'] - 1_000, from: OTHER };
  const filtered = { latest, items: [ newerOnMainnet, onMainnet, otherOnMainnet, onBase, otherOnBase ] };
  const dropped = await walk(t, 'shared-dropped', filtered, 'limit=1&initiated_by[]=other');
  t.ok(dropped.pages.every(page => page.status === 200), 'where the filter drops the transaction, every page is answered too',
    { statuses: dropped.pages.map(page => page.status), first: dropped.pages.find(page => page.status !== 200)?.items });
  t.same(dropped.pages.flatMap(page => page.items), [ hashOf(otherOnBase), hashOf(otherOnMainnet) ], 'and the pages answer the items it keeps, once, newest first');
  const keptDropped = await dropped.env.kv_mainnet.get(dropped.pages[0]!.cursor, 'json') as typeof kept;
  const stopped = Object.values(keptDropped.cursors).find(cursor => cursor.network === 'ethereum-mainnet')!;
  t.same([ stopped.transactionHash, stopped.itemBlockHash ], [ shared, logsOf(onMainnet)[0]!.blockHash ],
    'the first page\'s mainnet cursor stops at the transaction the filter dropped, in mainnet\'s block');
});

/*
 * An initiator filter that drops the items a page enriches, with the next
 * page served by a node that refuses every call that spans more than 10,000
 * blocks, as QuickNode does: the first page stops at an item the filter
 * dropped, among the items of mainnet's newest range, so its cursor names
 * that item and its block, and the next, refused that range, goes on in the
 * finer range that holds the item. No page finds in KV the ranges the page
 * before it read.
 */
t.test('a cursor at an item the filter dropped goes on in the finer range that holds it', async t => {
  const latest = { 'ethereum-mainnet': MAINNET_LATEST, 'base-mainnet': FIRST['base-mainnet'] + 55_000_000 };
  const items: Item[] = [
    ...Array.from({ length: 55 }, (_, index): Item => ({ network: 'ethereum-mainnet', block: 22_900_000 - index * 10 })),
    ...Array.from({ length: 5 }, (_, index): Item => ({ network: 'ethereum-mainnet', block: 22_800_000 - index * 10, from: OTHER })),
  ];
  const span = (page: number) => page === 2 ? { 'ethereum-mainnet': 10_000 } : undefined;
  const { pages, asked, env } = await walk(t, 'filter-refused', { latest, items, span }, 'limit=15&initiated_by[]=other', {
    between: async (_, { kv_mainnet }) => {
      const { keys } = await kv_mainnet.list({ prefix: 'rawTransactionHistoryItems' });
      await Promise.all(keys.map(({ name }) => kv_mainnet.delete(name)));
    },
  });

  const kept = await env.kv_mainnet.get(pages[0]!.cursor, 'json') as { cursors: Record<string, { network: Network, transactionHash: string, itemBlock?: number | null }> };
  const stopped = Object.values(kept.cursors).find(cursor => cursor.network === 'ethereum-mainnet')!;
  t.same([ stopped.transactionHash, stopped.itemBlock ], [ hashOf(items[50]!), items[50]!.block ],
    'the first page stops at an item the filter dropped, and its cursor names that item\'s block');
  const [ resumed ] = rangesAsked(asked, 2, 'ethereum-mainnet');
  t.ok(resumed !== undefined && resumed[1] - resumed[0] + 1 > 10_000, 'the next page asks first for the range the cursor stopped in, which the node refuses', { resumed });
  t.ok(pages.every(page => page.status === 200), 'every page is answered', { statuses: pages.map(page => page.status), first: pages.find(page => page.status !== 200)?.items });
  t.same(pages.flatMap(page => page.items), items.slice(55).map(hashOf), 'and the pages answer the five the filter keeps, once, newest first');
  t.equal(pages[pages.length - 1]!.done, true, 'the last done');
});
