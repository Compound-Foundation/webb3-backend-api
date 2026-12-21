import { defaultAbiCoder } from '@ethersproject/abi';

import C3Api from '../../../entrypoint.js';

import * as Eth from '../../../lib/eth-constants.js';
import * as jsonRpc from '../../../lib/json-rpc.js';
import * as cometModel from '../../../lib/model/comet.js';
import { MAX_ANSWER_BYTES } from '../../../lib/computations/account/raw-transaction-history-items.js';

import { makeTestEnv } from '../../util/test-env.js';
import { activeRegistryDatabase } from '../../util/registry-database.js';
import { loadRegistrySnapshotFixture } from '../../util/registry-fixture.js';

import '../../../shim/node-self.js';

/*
 * The history of a very active account, paged in this process, for
 * dense-history.test.ts, which runs it with a small heap. DENSE_SHAPE says
 * where the account's logs are:
 * - `newest`: Base's newest range of ten million blocks holds 60,000 of them;
 * - `quiet-then-dense`: Base's three newest ranges hold none, and the ten
 *   below them about 9,000 each, fewer than the node refuses;
 * - `two-streams`: Base's newest range and mainnet's newest each hold 60,000;
 * - `near-cap`: on Base and on mainnet, every range one level down holds just
 *   under what the API reads of an answer (MAX_ANSWER_BYTES), so every range
 *   of the level above fails, and each of its ranges is read whole;
 * - `second-read`: transfers to the account every thousand blocks of Base,
 *   which only a range's second read, of logs that name it second, answers;
 * - `cascade`: Base's newest 100,000 blocks hold 20,000 logs, refused at four
 *   levels, and every range below them a few hundred, which the node answers;
 * - `mints`: every Base range holds a mint of the market to the account every
 *   thirty blocks, which makes no item, as for an address named only by mints
 *   and burns;
 * - `holder`: mainnet's second of eleven ranges holds five items, and Base,
 *   quiet, is read back to its first block beside it;
 * - `drops`: a mint and a burn every thirty blocks of Base, and in one range
 *   of 10,000 blocks in twenty a third more mints, too many for one answer:
 *   that range is refused, and the ones loaded ahead of it, which the node
 *   answers, are dropped.
 * The node answers a read with the logs whose topics its filter names, as a
 * provider does, refuses one of more than 10,000, and takes DENSE_DELAY_MS
 * to answer, none unless named. Logs are made from block numbers as the API
 * reads them (body), so the process holds what the API holds. It prints one
 * line of JSON: what each page answered, how many logs the node answered in
 * answers the API read whole and the longest of those, the most reads it
 * answered at once, and the most heap the walk used above where it started.
 * With DENSE_PAGES=0 it prints how much heap the process holds once it has
 * loaded, before it pages.
 */
const ACCOUNT = '0x420f253087044b8bcf028dd89f8fe83ba6275e84';
const OTHER   = '0x1111111111111111111111111111111111111111';
const WETH    = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

const MARKET = { 'base-mainnet': '0x784efeb622244d2348d4f2522f8860b96fbece89', 'ethereum-mainnet': '0xc3d688b66703497daa19211eedff47f25384cdc3' } as const;
type Network = keyof typeof MARKET;
const FIRST:  Record<Network, number> = { 'base-mainnet': 20_852_405, 'ethereum-mainnet': 15_331_586 };
const STRIDE: Record<Network, number> = { 'base-mainnet': 10_000_000, 'ethereum-mainnet': 1_000_000 };
const SHAPE  = process.env.DENSE_SHAPE ?? 'newest';
const LATEST: Record<Network, number> = {
  'base-mainnet':     FIRST['base-mainnet'] + ([ 'quiet-then-dense', 'near-cap', 'mints', 'drops', 'holder' ].includes(SHAPE) ? 13 : 2) * STRIDE['base-mainnet'] + 9_000_000,
  'ethereum-mainnet': SHAPE === 'holder' ? 26_000_000 : 23_000_000,
};
const CAP = 10_000;
const DELAY_MS = Number(process.env.DENSE_DELAY_MS ?? 0);

/*
 * Where the account's logs are: blocks from `from` to `to`, one log every
 * `spacing`, of a kind: a supply of collateral from the account to itself,
 * which both reads of a range answer; a mint to it or a transfer to it from
 * another account, which the second answers; a burn from it, which the first
 * answers.
 */
type Segment = { network: Network, from: number, to: number, spacing: number, kind: 'supply' | 'mint' | 'burn' | 'transfer' };

const SUPPLY_COLLATERAL = Eth.Event.Coder.fromSignatures([ cometModel.events.SupplyCollateral ]).topics.SupplyCollateral;
const TRANSFER          = Eth.Event.Coder.fromSignatures([ cometModel.events.Transfer ]).topics.Transfer;
const topicOf = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
const AMOUNT  = defaultAbiCoder.encode([ 'uint256' ], [ '1000000000000000000' ]);

function topicsOf(kind: Segment['kind']): string[] {
  switch (kind) {
    case 'supply':   return [ SUPPLY_COLLATERAL, topicOf(ACCOUNT), topicOf(ACCOUNT), topicOf(WETH) ];
    case 'mint':     return [ TRANSFER, topicOf(Eth.NullAddress), topicOf(ACCOUNT) ];
    case 'burn':     return [ TRANSFER, topicOf(ACCOUNT), topicOf(Eth.NullAddress) ];
    case 'transfer': return [ TRANSFER, topicOf(OTHER), topicOf(ACCOUNT) ];
  }
}

function logAt(segment: Segment, block: number) {
  return {
    address:          MARKET[segment.network],
    topics:           topicsOf(segment.kind),
    data:             AMOUNT,
    blockNumber:      Eth.Hex.fromNumber(block),
    blockHash:        `0x${block.toString(16).padStart(64, '0')}`,
    transactionHash:  `0x${block.toString(16).padStart(64, '0')}`,
    transactionIndex: '0x0',
    logIndex:         segment.kind === 'burn' ? '0x1' : '0x0',
    removed:          false,
  };
}

// whether a read's filter of topics, each null, one topic or a list of them, names a log's topics
function matches(filter: Array<string | string[] | null> | undefined, topics: string[]): boolean {
  return (filter ?? []).every((condition, index) => condition === null
    || (Array.isArray(condition) ? condition : [ condition ]).some(topic => topic.toLowerCase() === topics[index]?.toLowerCase()));
}

function newest(network: Network, logs: number): Segment {
  const from = LATEST[network] - ((LATEST[network] - FIRST[network]) % STRIDE[network]) + 1;
  return { network, from, to: LATEST[network], spacing: Math.floor((LATEST[network] - from + 1) / logs), kind: 'supply' };
}

// as many logs in each range one level down as an answer of just under MAX_ANSWER_BYTES holds
function nearCap(network: Network): Segment {
  const segment: Segment = { network, from: FIRST[network] + 1, to: LATEST[network], spacing: 0, kind: 'supply' };
  const logs = Math.floor(0.97 * MAX_ANSWER_BYTES / (JSON.stringify(logAt(segment, LATEST[network])).length + 1));
  return { ...segment, spacing: Math.ceil(STRIDE[network] / 10 / logs) };
}

// a mint and a burn every thirty blocks of Base, and a third more mints in one range of 10,000 blocks in twenty, over the newest three million blocks
function drops(): Segment[] {
  const from = LATEST['base-mainnet'] - 3_000_000 + 1;
  const spikes = Array.from({ length: 15 }, (_, index): Segment => {
    const end = LATEST['base-mainnet'] - 50_000 - index * 200_000;
    return { network: 'base-mainnet', from: end - 9_999, to: end, spacing: 90, kind: 'mint' };
  });
  return [
    { network: 'base-mainnet', from, to: LATEST['base-mainnet'], spacing: 30, kind: 'mint' },
    { network: 'base-mainnet', from, to: LATEST['base-mainnet'], spacing: 30, kind: 'burn' },
    ...spikes,
  ];
}

const SEGMENTS: Segment[] = {
  'newest':           () => [ newest('base-mainnet', 60_000) ],
  'quiet-then-dense': () => [ { network: 'base-mainnet', from: FIRST['base-mainnet'] + 1 * STRIDE['base-mainnet'] + 1, to: FIRST['base-mainnet'] + 11 * STRIDE['base-mainnet'], spacing: 1_111, kind: 'supply' } ],
  'two-streams':      () => [ newest('base-mainnet', 60_000), newest('ethereum-mainnet', 60_000) ],
  'near-cap':         () => [ nearCap('base-mainnet'), nearCap('ethereum-mainnet') ],
  'second-read':      () => [ { network: 'base-mainnet', from: FIRST['base-mainnet'], to: LATEST['base-mainnet'], spacing: 1_000, kind: 'transfer' } ],
  'cascade':          () => [
    { network: 'base-mainnet', from: LATEST['base-mainnet'] - 99_999, to: LATEST['base-mainnet'], spacing: 5, kind: 'supply' },
    { network: 'base-mainnet', from: FIRST['base-mainnet'], to: LATEST['base-mainnet'] - 100_000, spacing: 33_333, kind: 'supply' },
  ],
  'mints':            () => [ { network: 'base-mainnet', from: FIRST['base-mainnet'], to: LATEST['base-mainnet'], spacing: 30, kind: 'mint' } ],
  'holder':           () => [ { network: 'ethereum-mainnet', from: 25_000_000, to: 25_004_000, spacing: 1_000, kind: 'supply' } ],
  'drops':            drops,
}[SHAPE]!() as Segment[];

// the blocks of a segment in [from, to] that hold a log
function inSegment(segment: Segment, from: number, to: number): { first: number, count: number } {
  const low  = Math.max(from, segment.from);
  const high = Math.min(to, segment.to);
  const first = segment.from + Math.ceil(Math.max(0, low - segment.from) / segment.spacing) * segment.spacing;
  return { first, count: low > high || first > high ? 0 : Math.floor((high - first) / segment.spacing) + 1 };
}

let logsAnswered = 0;
// the longest answer of logs the API read to its end, in bytes
let longestAnswerRead = 0;
// the reads of logs the node is answering, and the most it answered at once, in all and on each network
let readsAnswering = 0;
let mostReadsAnswering = 0;
const readsOn: Record<string, number> = {};
const mostReadsOn: Record<string, number> = {};

type Call = { id: number, method: string, params: any[] };

// what the node answers a call: a result, an error, or the logs of the parts of segments a read names
type Answer = { result: unknown } | { error: jsonRpc.Error } | { logs: Array<{ segment: Segment, first: number, count: number }> };

function answer(network: Network, { method, params }: Call): Answer {
  switch (method) {
    case 'eth_getBlockByNumber': {
      const number = params[0] === 'latest' ? LATEST[network] : parseInt(params[0], 16);
      return { result: {
        number:       Eth.Hex.fromNumber(number),
        timestamp:    Eth.Hex.fromNumber(1_800_000_000 - (LATEST[network] - number)),
        transactions: params[0] === 'latest' ? [] : [ { hash: `0x${number.toString(16).padStart(64, '0')}`, from: ACCOUNT, to: MARKET[network] } ],
      } };
    }
    case 'eth_getLogs': {
      const [ from, to ] = [ parseInt(params[0].fromBlock, 16), parseInt(params[0].toBlock, 16) ];
      const parts = SEGMENTS
        .filter(segment => segment.network === network && matches(params[0].topics, topicsOf(segment.kind)))
        .map(segment => ({ segment, ...inSegment(segment, from, to) }));
      if (parts.reduce((sum, part) => sum + part.count, 0) > CAP) {
        return { error: jsonRpc.RESPONSE_TOO_LARGE };
      }
      return { logs: parts };
    }
    case 'eth_call': return { result: defaultAbiCoder.encode([ 'address', 'address[]' ], [ Eth.NullAddress, [] ]) };
    default: throw new Error(`the node is not asked ${method}`);
  }
}

/*
 * The node's answer to a batch, made as it is read, as a provider's answer
 * reaches a Worker: an answer the API stops reading past MAX_ANSWER_BYTES is
 * never made whole. A piece is made only when the API asks to read on, and an
 * answer's last piece ends its chunk, so an answer counts as read to its end
 * only once the API reads on past it: its logs are the ones the API builds
 * items from (logsAnswered).
 */
function body(network: Network, calls: Call[]): ReadableStream {
  const pieces = (function* (): Generator<{ text: string, ends?: true }> {
    yield { text: '[' };
    for (const [ index, call ] of calls.entries()) {
      const answered = answer(network, call);
      yield { text: `${index === 0 ? '' : ','}{"jsonrpc":"2.0","id":${JSON.stringify(call.id)},` };
      if (!('logs' in answered)) {
        yield { text: `${JSON.stringify(answered).slice(1, -1)}}` };
        continue;
      }
      yield { text: '"result":[' };
      let made = 0;
      let bytes = 0;
      for (const { segment, first, count } of answered.logs) {
        for (let index = 0; index < count; index++) {
          const log = `${made++ === 0 ? '' : ','}${JSON.stringify(logAt(segment, first + index * segment.spacing))}`;
          bytes += log.length;
          yield { text: log };
        }
      }
      yield { text: ']}', ends: true };
      logsAnswered += made;
      longestAnswerRead = Math.max(longestAnswerRead, bytes + 2);
    }
    yield { text: ']' };
  })();
  const encoder = new TextEncoder();
  // nothing is made ahead of what is read: a high-water mark of 0 (workers-types 3.x types it as a bigint, which Node does not take)
  return new ReadableStream({
    pull(controller) {
      let chunk = '';
      for (;;) {
        const next = pieces.next();
        if (next.done) {
          if (chunk.length > 0) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
          return;
        }
        chunk += next.value.text;
        if (next.value.ends || chunk.length >= 1 << 16) {
          controller.enqueue(encoder.encode(chunk));
          return;
        }
      }
    },
  }, { highWaterMark: 0 } as unknown as ConstructorParameters<typeof ReadableStream>[1]);
}

globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
  const request = new Request(input, init);
  const [ , network ] = new URL(request.url).pathname.split('/') as [ string, Network ];
  const calls = await request.json() as Call[];
  const reads = calls.filter(call => call.method === 'eth_getLogs').length;
  readsAnswering += reads;
  readsOn[network] = (readsOn[network] ?? 0) + reads;
  mostReadsAnswering = Math.max(mostReadsAnswering, readsAnswering);
  mostReadsOn[network] = Math.max(mostReadsOn[network] ?? 0, readsOn[network]!);
  if (reads > 0 && DELAY_MS > 0) {
    await new Promise(resolve => setTimeout(resolve, DELAY_MS));
  }
  readsAnswering -= reads;
  readsOn[network] -= reads;
  return new Response(body(network, calls));
}) as typeof globalThis.fetch;

const fixture = loadRegistrySnapshotFixture();
const registry = await activeRegistryDatabase({ snapshot: {
  ...fixture,
  networks: fixture.networks.map(network => network.chainId !== 8453 ? network : {
    ...network,
    markets: network.markets.map(market => ({ ...market, capabilities: { ...market.capabilities, transactionHistory: true } })),
  }),
} });
const env = makeTestEnv({ MEMORY_CACHE_SEED: 'dense-history', APP_DB: registry.db, FLAGS_ETH_COMPUTATION_INDEX_BIAS: 'default' });

let peak = 0;
const gc = (globalThis as { gc?: () => void }).gc;
gc?.();
const base = process.memoryUsage().heapUsed;
const PAGES = Number(process.env.DENSE_PAGES ?? 3);
if (PAGES === 0) {
  await registry.dispose();
  process.stdout.write(`${JSON.stringify({ loadedMB: base / 2 ** 20 })}\n`);
  process.exit(0);
}
const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().heapUsed - base); }, 5);

// the fixture's streams are read whole; the others, Base's alone
const markets = [ 'two-streams', 'near-cap', 'holder' ].includes(SHAPE) ? '' : `&markets[]=8453_${MARKET['base-mainnet']}`;
const pages: Array<{ status: number, items: number, done: boolean }> = [];
let cursor: string | undefined;
for (let page = 1; page <= PAGES; page++) {
  const url = `https://api.test.local/account/${ACCOUNT}/transaction_history?limit=15${markets}${cursor === undefined ? '' : `&cursor=${cursor}`}`;
  const response = await C3Api.fetch(new Request(url), env);
  if (response.status !== 200) {
    pages.push({ status: response.status, items: 0, done: false });
    break;
  }
  const body = await response.json() as { cursor: string, done: boolean, items: unknown[] };
  pages.push({ status: 200, items: body.items.length, done: body.done });
  cursor = body.cursor;
}
// what the pages read ahead of what they answered settles too
await new Promise(resolve => setTimeout(resolve, 200));
clearInterval(sampler);
await registry.dispose();
process.stdout.write(`${JSON.stringify({ pages, logsAnswered, longestAnswerRead, mostReadsAnswering, mostReadsOn, peakMB: Math.round(peak / 2 ** 20) })}\n`);
