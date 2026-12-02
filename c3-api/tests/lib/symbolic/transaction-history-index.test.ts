import t from 'tap';

import { defaultAbiCoder } from '@ethersproject/abi';

import * as Eth from '../../../lib/eth-constants.js';
import * as cometModel from '../../../lib/model/comet.js';

import * as Compute   from '../../../lib/symbolic/computation.js';
import * as Evaluator from '../../../lib/symbolic/evaluator.js';
import * as Cache     from '../../../lib/symbolic/cache.js';
import { BigNumber }  from '../../../lib/bignumber.js';
import { BigFixnum }  from '../../../lib/bigfixnum.js';
import {
  TransactionHistoryIndex,
  confirmationsOf,
  finerRangeHolding,
  finestLevelOf,
  firstBlockOf,
  isSettled,
  precedingPosition,
  precedingRangeEnd,
  rangeStartOf,
  refinedLevel,
  strideAt,
  strideOf,
  type RangePosition,
} from '../../../lib/symbolic/index/transaction-history-index.js';
import * as KnownNetwork from '../../../lib/well-known/networks/network.js';

import type { EthGetLogs } from '../../../lib/computations/evm/eth-get-logs.js';
import { logsBuilt, rawTransactionHistoryItems, type RawTransactionHistoryItems } from '../../../lib/computations/account/raw-transaction-history-items.js';
import type { RegistrySnapshotV1 } from '../../../lib/model/comet-registry.js';

import { catalogOf } from '../../../src/registry/catalog.js';
import { streamEventsOf } from '../../../src/transaction-history-handler/streams.js';

import { MemoryKv } from '../../util/kv.js';
import { loadRegistrySnapshotFixture } from '../../util/registry-fixture.js';

/*
 * The ranges a history is read in: their size by network, and how the
 * ranges of one stream, read from the newest down, cover its blocks.
 */
const ACCOUNT = '0x420f253087044b8bcf028dd89f8fe83ba6275e84' as const;

/*
 * The fixture with Base's AERO market reading history too: mainnet's stream,
 * counted from 15,331,586, and Base's, from 20,852,405.
 */
const fixture = loadRegistrySnapshotFixture();
const snapshot: RegistrySnapshotV1 = {
  ...fixture,
  networks: fixture.networks.map(network => network.chainId !== 8453 ? network : {
    ...network,
    markets: network.markets.map(market => ({ ...market, capabilities: { ...market.capabilities, transactionHistory: true } })),
  }),
};
const catalog = catalogOf(snapshot);

// every network the API knows, which `satisfies` keeps complete
const NETWORKS = Object.keys({
  'ethereum-mainnet': 0, 'polygon-mainnet': 0, 'arbitrum-mainnet': 0, 'optimism-mainnet': 0, 'base-mainnet': 0,
  'mantle-mainnet': 0, 'ronin-mainnet': 0, 'unichain-mainnet': 0, 'linea-mainnet': 0, 'scroll-mainnet': 0,
  'ethereum-sepolia': 0, 'polygon-mumbai': 0, 'arbitrum-goerli': 0, 'optimism-goerli': 0, 'base-goerli': 0,
  'base-sepolia': 0, 'linea-goerli': 0,
} satisfies { [N in KnownNetwork.Name]: 0 }) as KnownNetwork.Name[];

// the context a stream's ranges are read in, at a block
function streamOf(network: 'ethereum-mainnet' | 'base-mainnet') {
  const stream = streamEventsOf(catalog).find(candidate => candidate.network === network)!;
  const marketContracts = stream.marketContractAddresses.map(address => catalog.marketAt(network, address)!.comet);
  return {
    stream,
    context: (blockNumber: number) => ({
      apiHost:         '',
      nodeHost:        '',
      nodeKey:         '',
      network,
      accountAddress:  ACCOUNT,
      proxyAddresses:  [],
      marketContracts,
      rewardsContract: marketContracts[0]!.rewards!.contract,
      catalog,
      blockNumber,
    }),
  };
}

/*
 * The ranges of logs rawTransactionHistoryItems asks the node for, read from
 * `latest` down as the history route walks them: for each range, newest
 * first, the blocks each of its reads asks for.
 */
async function rangesRead(network: 'ethereum-mainnet' | 'base-mainnet', latest: number): Promise<Array<Array<[ number, number ]>>> {
  const { context } = streamOf(network);
  let asked: Array<[ number, number ]> = [];
  const ethGetLogs = Compute.Functor<EthGetLogs>({}).implement({
    version: 1,
    compute: ({ blockRange }) => {
      asked.push(blockRange);
      return [];
    },
  });
  const { evaluate, pull1 } = Evaluator.instantiate<RawTransactionHistoryItems, RawTransactionHistoryItems | EthGetLogs>(
    { rawTransactionHistoryItems, ethGetLogs },
    { cache: new Cache.WorkersKv(MemoryKv({}), [ BigNumber.JsonReviver, BigFixnum.JsonReviver ]), flags: { evaluatorAlgorithm: 'recursive' } },
  );
  const ranges: Array<Array<[ number, number ]>> = [];
  for (let end: number | null = latest; end !== null; end = precedingRangeEnd(context(end))) {
    asked = [];
    await evaluate(pull1({ rawTransactionHistoryItems: context(end) }));
    ranges.push(asked);
  }
  return ranges;
}

for (const [ network, latest, what ] of [
  [ 'ethereum-mainnet', 23_456_789, 'mainnet\'s stream' ],
  [ 'base-mainnet',     20_852_405 + 123_456_789, 'a Base stream of more than ten ranges' ],
  [ 'base-mainnet',     20_852_405 + 120_000_000, 'a Base stream whose latest block ends a range' ],
] as const) {
  t.test(`the ranges of ${what} cover its blocks once each, from its first block to the latest`, async t => {
    const { stream } = streamOf(network);
    const first  = stream.firstBlock;
    const stride = stream.stride;
    t.equal(first, firstBlockOf(streamOf(network).context(latest)), 'the stream is counted from its first block');
    t.equal(stride, TransactionHistoryIndex.stride(streamOf(network).context(latest)), 'in ranges of its network\'s size');

    const reads = await rangesRead(network, latest);
    t.ok(reads.every(read => read.length === 2 && read[0]![0] === read[1]![0] && read[0]![1] === read[1]![1]),
      'each range is read in two reads of the same blocks');
    const ranges = reads.map(([ read ]) => read!);
    t.equal(ranges.length, Math.ceil((latest - first) / stride), 'as many ranges as the blocks above the first one fill');
    t.equal(ranges[0]![1], latest, 'the newest ends at the latest block');
    t.equal(ranges[ranges.length - 1]![0], first, 'the oldest starts at the first block');
    const gaps = ranges.slice(0, -1).map(([ from ], index) => from - ranges[index + 1]![1]);
    t.same(gaps, gaps.map(() => 1), 'each starts one block above where the range below it ends');
    const widths = ranges.map(([ from, to ]) => to - from + 1);
    t.ok(widths.every((width, index) => width >= 1 && width <= stride + (index === ranges.length - 1 ? 1 : 0)),
      'none is wider than a range, but the oldest, which holds the first block too');
    t.notOk(ranges.some(([ from, to ]) => from === first && to === first), 'none is the first block alone');
  });
}

/*
 * A range is cached under the block it ends at, and a block ends another
 * range in ranges of another size: so the key names the size too, and a range
 * cached in one size is never read as a range of another.
 */
t.test('a range is cached under its size as well as its end block', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const name = Compute.versionedName('rawTransactionHistoryItems', rawTransactionHistoryItems.version);
  t.match(await rawTransactionHistoryItems.key(name, context(20_852_405 + 30_000_000)), new RegExp(`;stride:${stream.stride}[;)]`), 'the key names the size');
});

t.test('a stream younger than one range is read in one range, from its first block to the latest', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const latest = stream.firstBlock + 123;
  t.equal(precedingRangeEnd(context(latest)), null, 'there is no range below it');
  t.same(await rangesRead('base-mainnet', latest), [ [ [ stream.firstBlock, latest ], [ stream.firstBlock, latest ] ] ]);
});

/*
 * A range refused for its size is read again as the ten ranges of the level
 * below, each a tenth of its size, down to the last level whose ranges are a
 * whole number of blocks: one block on the networks whose history is served,
 * but two on Polygon.
 */
t.test('every network has finer levels, each a tenth of the one above, down to the last of a whole number of blocks', async t => {
  for (const network of NETWORKS) {
    const finest = finestLevelOf(network);
    const strides = Array.from({ length: finest + 1 }, (_, level) => strideAt(network, level));
    t.ok(finest > 0, `${network} has a finer level`);
    t.equal(strides[0], strideOf(network), `${network}: level 0 is the network's own size`);
    t.ok(strides.every((stride, level) => Number.isInteger(stride) && (level === 0 || stride * 10 === strides[level - 1])),
      `${network}: each level a whole tenth of the one above`, { strides });
    t.notOk(Number.isInteger(strideAt(network, finest + 1)), `${network}: down to the last level whose ranges are a whole number of blocks`, { strides });
  }
  const served = [ 'ethereum-mainnet', 'polygon-mainnet', 'arbitrum-mainnet', 'optimism-mainnet', 'base-mainnet' ] as const;
  t.same(served.map(network => strideAt(network, finestLevelOf(network))), [ 1, 2, 1, 1, 1 ],
    'the networks whose history is served read down to ranges of one block, but Polygon, of two');
  t.equal(finestLevelOf('base-mainnet'), 7, 'Base in seven levels below its own');
});

// the blocks each range spans from a position down to where the walk stops, newest first, with its level
function walkFrom(
  network: 'ethereum-mainnet' | 'base-mainnet',
  start: RangePosition,
  stop: (position: RangePosition) => boolean,
): Array<{ from: number, to: number, level: number }> {
  const { context } = streamOf(network);
  const ranges: Array<{ from: number, to: number, level: number }> = [];
  for (let position: RangePosition | null = start; position !== null && !stop(position); position = precedingPosition(context(0), position)) {
    const from = rangeStartOf({ ...context(position.blockNumber), stride: strideAt(network, position.level) });
    ranges.push({ from, to: position.blockNumber, level: position.level });
  }
  return ranges;
}

// the ranges below cover [from, to] once each, newest first
function covers(ranges: Array<{ from: number, to: number }>, from: number, to: number): boolean {
  return ranges.length > 0
    && ranges[0]!.to === to
    && ranges[ranges.length - 1]!.from === from
    && ranges.every((range, index) => range.from <= range.to && (index === 0 || range.to === ranges[index - 1]!.from - 1));
}

for (const [ network, end, what ] of [
  [ 'base-mainnet',     20_852_405 + 7 * 10_000_000, 'a Base range in the middle of its stream' ],
  [ 'base-mainnet',     20_852_405 + 7 * 10_000_000 + 4_321_987, 'Base\'s newest range, which ends at the latest block' ],
  [ 'ethereum-mainnet', 15_331_586 + 5 * 1_000_000, 'a mainnet range' ],
] as const) {
  t.test(`${what}, read as finer ranges, is read once over, and the reading goes back to its level below it`, async t => {
    const { context } = streamOf(network);
    const start = rangeStartOf(context(end));
    const below = precedingRangeEnd(context(end));
    const fine  = walkFrom(network, { blockNumber: end, level: 1 }, position => position.level === 0);
    t.ok(fine.every(range => range.level === 1), 'every finer range is of the level below');
    t.ok(fine.length <= 10 && fine.length >= 1, 'at most ten of them', { count: fine.length });
    t.ok(covers(fine, start, end), 'they cover the range once each, newest first', { start, end, fine });
    t.same(precedingPosition(context(0), { blockNumber: fine[fine.length - 1]!.to, level: 1 }), below === null ? null : { blockNumber: below, level: 0 },
      'and the range read after the last of them is the range below, at its own level');
  });
}

t.test('a finer range read as finer ranges still goes back to each level where its own ranges started', async t => {
  const { context } = streamOf('base-mainnet');
  const end = 20_852_405 + 7 * 10_000_000;
  // the second finer range of the level-0 range is itself read in ranges of level 2
  const second = end - strideAt('base-mainnet', 1);
  const ranges = walkFrom('base-mainnet', { blockNumber: end, level: 1 }, position => position.level === 0);
  t.equal(ranges[1]!.to, second, 'the walk passes the second finer range');
  const split = [
    ranges[0]!,
    ...walkFrom('base-mainnet', { blockNumber: second, level: 2 }, position => position.level < 2),
  ];
  const rest = walkFrom('base-mainnet', precedingPosition(context(0), { blockNumber: split[split.length - 1]!.to, level: 2 })!, position => position.level === 0);
  t.ok(split.slice(1).every(range => range.level === 2) && split.length === 11, 'the second is read as ten ranges of level 2');
  t.ok(rest.every(range => range.level === 1), 'after which the walk is back at level 1');
  t.ok(covers([ ...split, ...rest ], rangeStartOf(context(end)), end), 'and the whole range is still read once over');
});

t.test('the oldest range, read as finer ranges, ends the stream at its first block', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const end = stream.firstBlock + 10_000_000;
  t.equal(precedingRangeEnd(context(end)), null, 'it is the oldest range');
  const fine = walkFrom('base-mainnet', { blockNumber: end, level: 1 }, () => false);
  t.ok(covers(fine, stream.firstBlock, end), 'its finer ranges cover it, from the first block', { fine });
  t.ok(fine.every(range => range.level === 1) && fine.length === 10, 'ten of them, and none below the first block');
});

t.test('a range of the network\'s own size is cached under the same key whether or not its size is named', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const name = Compute.versionedName('rawTransactionHistoryItems', rawTransactionHistoryItems.version);
  const end = 20_852_405 + 30_000_000;
  t.equal(await rawTransactionHistoryItems.key(name, { ...context(end), stride: stream.stride }), await rawTransactionHistoryItems.key(name, context(end)),
    'the size the network has is the key it had');
  t.match(await rawTransactionHistoryItems.key(name, { ...context(end), stride: strideAt('base-mainnet', 1) }), new RegExp(`;stride:${strideAt('base-mainnet', 1)}[;)]`),
    'and a finer range\'s key names its own size');
  t.ok(TransactionHistoryIndex.includes({ ...context(end - strideAt('base-mainnet', 1)), stride: strideAt('base-mainnet', 1) }),
    'a finer range ends on its own grid, which is cached');
  t.notOk(TransactionHistoryIndex.includes({ ...context(end + 123), stride: strideAt('base-mainnet', 1) }),
    'and one that ends at the latest block is not');
});

/*
 * A refused range is read again from the same block at the first level whose
 * range there spans fewer blocks. Base's newest range, 400,000 blocks above a
 * range end of level 0, spans the same blocks at level 1, whose ranges are a
 * million blocks: so it is read at level 2.
 */
t.test('a refused range is read at the first level below whose range spans fewer blocks', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const end = stream.firstBlock + 3 * 10_000_000;
  const ranges = context(0);
  t.equal(refinedLevel(ranges, { blockNumber: end, level: 0 }), 1, 'a range of level 0 is read at level 1');
  t.equal(refinedLevel(ranges, { blockNumber: end + 400_000, level: 0 }), 2, 'the newest range younger than a range of level 1 is read at level 2');
  t.equal(refinedLevel(ranges, { blockNumber: end, level: 4 }), 5, 'a range of 1,000 blocks is read as ranges of 100');
  t.equal(refinedLevel(ranges, { blockNumber: end, level: finestLevelOf('base-mainnet') }), null, 'a range of the finest level, one block, has none below');
  t.equal(refinedLevel(ranges, { blockNumber: stream.firstBlock + 1, level: 0 }), null, 'nor has a stream no longer than its oldest range of the finest level, whose every level spans the same blocks');
});

/*
 * A refused range that a resumed cursor stopped in is read again from the
 * finer range that holds the item the cursor stopped at: of the finer ranges
 * the range is read as, the one whose blocks hold the item's block. Every
 * block of the range is in one of them, and a block outside it in none.
 */
t.test('the finer range that holds a block of a refused range is the one of its finer ranges whose blocks hold it', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const ranges = context(0);
  const first  = stream.firstBlock;
  const end    = first + 7 * 10_000_000;
  for (const [ refused, what ] of [
    [ { blockNumber: end, level: 0 },                'a range in the middle of the stream' ],
    [ { blockNumber: end + 4_321_987, level: 0 },    'the newest range, which ends at the latest block' ],
    [ { blockNumber: end + 400_000, level: 0 },      'the newest range, younger than a range of level 1' ],
    [ { blockNumber: first + 10_000_000, level: 0 }, 'the oldest range, which holds the first block too' ],
    [ { blockNumber: end - 3_000, level: 4 },        'a range of 1,000 blocks' ],
  ] as const) {
    const finer = refinedLevel(ranges, refused)!;
    const start = rangeStartOf({ ...context(refused.blockNumber), stride: strideAt('base-mainnet', refused.level) });
    const fine  = walkFrom('base-mainnet', { blockNumber: refused.blockNumber, level: finer }, position => position.level < finer);
    t.ok(covers(fine, start, refused.blockNumber), `${what}: its finer ranges cover it`, { start, fine });
    // the first two and the last two blocks of each finer range
    const blocks = [ ...new Set(fine.flatMap(({ from, to }) => [ from, from + 1, to - 1, to ]).filter(block => block >= start && block <= refused.blockNumber)) ];
    t.same(
      blocks.map(block => finerRangeHolding(ranges, refused, finer, block)),
      blocks.map(block => ({ blockNumber: fine.find(({ from, to }) => from <= block && block <= to)!.to, level: finer })),
      `${what}: each block is in the finer range whose blocks hold it`,
    );
    t.same([ finerRangeHolding(ranges, refused, finer, start - 1), finerRangeHolding(ranges, refused, finer, refused.blockNumber + 1) ], [ null, null ],
      `${what}: and a block below it or above it is in none`);
  }
  t.same(finerRangeHolding(ranges, { blockNumber: end, level: 0 }, 1, end - 1_234_567), { blockNumber: end - 1_000_000, level: 1 },
    'a block is in the finer range that ends at the first range end of its level at or after it');
  t.same(finerRangeHolding(ranges, { blockNumber: first + 10_000_000, level: 0 }, 1, first), { blockNumber: first + 1_000_000, level: 1 },
    'and the first block is in the oldest finer range, which ends a stride of its level above it');
});

/*
 * The items of a range, read through a fake node that answers each of its
 * two reads with the same three SupplyCollateral logs of the account, and
 * counts the reads.
 */
const SUPPLY_COLLATERAL = Eth.Event.Coder.fromSignatures([ cometModel.events.SupplyCollateral ]).topics.SupplyCollateral;
const topicOf = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

async function itemsOf(cache: Cache.WorkersKv, context: RawTransactionHistoryItems['expects']) {
  let reads = 0;
  const ethGetLogs = Compute.Functor<EthGetLogs>({}).implement({
    version: 1,
    compute: ({ blockRange: [ , to ] }) => {
      reads += 1;
      return [ 1, 2, 3 ].map((n): Eth.Event.Log => ({
        address:          context.marketContracts[0]!.address.toLowerCase(),
        topics:           [ SUPPLY_COLLATERAL, topicOf(ACCOUNT), topicOf(ACCOUNT), topicOf('0x4200000000000000000000000000000000000006') ],
        data:             defaultAbiCoder.encode([ 'uint256' ], [ '1000000000000000000' ]),
        blockNumber:      Eth.Hex.fromNumber(to - n),
        blockHash:        `0x${(to - n).toString(16).padStart(64, '0')}`,
        transactionHash:  `0x${(to - n).toString(16).padStart(64, '0')}`,
        transactionIndex: '0x0',
        logIndex:         '0x0',
        removed:          false,
      }));
    },
  });
  const { evaluate, pull1 } = Evaluator.instantiate<RawTransactionHistoryItems, RawTransactionHistoryItems | EthGetLogs>(
    { rawTransactionHistoryItems, ethGetLogs },
    { cache, flags: { evaluatorAlgorithm: 'recursive' } },
  );
  const range = await evaluate(pull1({ rawTransactionHistoryItems: context }));
  return { items: range.items, logs: range.logs, reads, built: logsBuilt(range) };
}

t.test('a range keeps the count of its logs, which counts as built only where they were built', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const cache = new Cache.WorkersKv(MemoryKv({}), [ BigNumber.JsonReviver, BigFixnum.JsonReviver ]);
  const end = stream.firstBlock + 3 * 10_000_000;
  const built  = await itemsOf(cache, context(end));
  t.same([ built.items.length, built.logs, built.reads, built.built ], [ 3, 6, 2, 6 ], 'three items, from the three logs of each of the two reads, built here');
  const cached = await itemsOf(cache, context(end));
  t.same([ cached.items, cached.logs, cached.reads, cached.built ], [ built.items, 6, 0, 0 ], 'read again, the same items and the count of their logs come from the cache, built from no log here');
});

/*
 * No page caches a range that ends fewer than its network's confirmations
 * below the head its pagination started from, since a reorg can still change
 * it: about fifteen minutes of blocks, and on Ethereum at least the 64
 * slots of two epochs, after which a block can be final.
 */
t.test('every network has its confirmations, about fifteen minutes of blocks, and Ethereum at least two epochs', async t => {
  for (const network of NETWORKS) {
    t.ok(Number.isInteger(confirmationsOf(network)) && confirmationsOf(network) > 0, `${network} has its confirmations`, { confirmations: confirmationsOf(network) });
  }
  t.ok(confirmationsOf('ethereum-mainnet') >= 64, 'Ethereum at least the 64 blocks of two epochs');
  // the seconds between two blocks of each network whose history is served, as the comment of the strides gives them
  const seconds = { 'ethereum-mainnet': 12, 'polygon-mainnet': 1.5, 'arbitrum-mainnet': 0.28, 'optimism-mainnet': 2, 'base-mainnet': 0.2 } as const;
  for (const [ network, time ] of Object.entries(seconds) as Array<[ keyof typeof seconds, number ]>) {
    const minutes = confirmationsOf(network) * time / 60;
    t.ok(minutes >= 14.5 && minutes <= 16, `${network}: about fifteen minutes`, { minutes });
  }
});

t.test('a range may be cached only once it ends at least its network\'s confirmations below the head', async t => {
  const head = 23_456_789;
  for (const network of [ 'ethereum-mainnet', 'base-mainnet' ] as const) {
    const depth = confirmationsOf(network);
    t.same([ head, head - 1, head - depth + 1, head - depth, head - depth - 1 ].map(end => isSettled(network, end, head)), [ false, false, false, true, true ],
      `${network}: neither the newest range, which ends at the head, nor one that ends fewer than ${depth} blocks below it; one that ends ${depth} or more below it`);
  }
});

t.test('a range that ends too near the head is not cached, even where it ends on its grid', async t => {
  const { stream, context } = streamOf('base-mainnet');
  const cache = new Cache.WorkersKv(MemoryKv({}), [ BigNumber.JsonReviver, BigFixnum.JsonReviver ]);
  const end = stream.firstBlock + 3 * 10_000_000;
  const first  = await itemsOf(cache, { ...context(end), unsettled: true });
  const second = await itemsOf(cache, { ...context(end), unsettled: true });
  t.same([ first.reads, second.reads ], [ 2, 2 ], 'it is read from the node each time');
  const settled = await itemsOf(cache, context(end));
  const again   = await itemsOf(cache, context(end));
  t.same([ settled.reads, again.reads ], [ 2, 0 ], 'while the same range, once settled, is cached, and read back');
  const name = Compute.versionedName('rawTransactionHistoryItems', rawTransactionHistoryItems.version);
  t.equal(await rawTransactionHistoryItems.key(name, { ...context(end), unsettled: true }), await rawTransactionHistoryItems.key(name, context(end)),
    'and whether it is settled is no part of its key');
});
