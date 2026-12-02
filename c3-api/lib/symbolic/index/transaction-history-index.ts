import * as Index from '../index.js';
import * as Eth from '../../eth-constants.js';
import * as Fallible from '../../fallible/fallible.js';

import * as KnownNetwork from '../../well-known/networks/network.js';

/*
 * The block the ranges of a group of contracts are counted from: the earliest
 * creation among them. A block is a point of the index only as counted from
 * this one, so a position kept as a block keeps its meaning only while this
 * block stays where it was.
 */
function firstBlockOf({ marketContracts, rewardsContract }: {
  marketContracts: Eth.Contract[],
  rewardsContract: Eth.Contract,
}): Eth.BlockNumber {
  const contracts = [...marketContracts, rewardsContract];
  // Find the earliest creation across all contracts
  const earliestCreation = contracts.reduce((earliest, contract) => {
    if (contract.creation.block.number < earliest.block.number) {
      return contract.creation;
    } else {
      return earliest;
    }
  }, contracts[0].creation);
  return earliestCreation.block.number;
}

/*
 * The blocks one range of a network's history spans: about three to four
 * weeks, or more where a network had a larger range already. The size sets
 * what reading a history costs: a page reads a bounded number of ranges, the
 * newest range is read from the node again on every page that reads it,
 * since no page caches it (CONFIRMATIONS), and a node refuses a range for its
 * size: the logs it holds, or the blocks it spans.
 *
 * The sizes are written out, not computed from block times: the ranges are a
 * grid that cached ranges and cursors are kept against, while block times
 * drift. A new size moves the grid. The key of rawTransactionHistoryItems
 * names the size, so a range cached in another size is never read as one of
 * this size, and the cursors kept with the old size, which name it, are
 * ended. The block times below are as measured in October 2026, but Base's,
 * which its Denim upgrade set to 0.2 s on 2026-11-05.
 *
 * Mantle, Ronin, Unichain, Linea and Scroll serve no history yet. Their node
 * reads at most 10,000 blocks a call, so they need ranges split, or another
 * source, before they do: a first page without `markets[]` reads every
 * stream, so one whose ranges the node refuses fails the history of every
 * account.
 */
const STRIDES: { [N in KnownNetwork.Name]: number } = {
  'ethereum-mainnet': 1_000_000,  // 12 s: about 20 weeks
  'polygon-mainnet':  2_000_000,  // 1.5 s: about 5 weeks
  'arbitrum-mainnet': 10_000_000, // 0.28 s: about 5 weeks
  'optimism-mainnet': 1_000_000,  // 2 s: about 23 days
  'base-mainnet':     10_000_000, // 0.2 s since 2026-11-05: about 23 days (231 at the 2 s before)
  'mantle-mainnet':   1_000_000,  // 2 s: about 23 days
  'ronin-mainnet':    1_000_000,  // 2 s: about 23 days
  'unichain-mainnet': 2_000_000,  // 1 s: about 23 days
  'linea-mainnet':    250_000,    // 8.5 to 9.3 s: about 25 days
  'scroll-mainnet':   250_000,    // 7.7 to 8.1 s: about 23 days
  // testnets, whose history is never served
  'ethereum-sepolia': 50_000,
  'polygon-mumbai':   50_000,
  'arbitrum-goerli':  50_000,
  'optimism-goerli':  50_000,
  'base-goerli':      50_000,
  'base-sepolia':     50_000,
  'linea-goerli':     50_000,
};

function strideOf(network: KnownNetwork.Name): number {
  return STRIDES[network];
}

/*
 * The blocks of about fifteen minutes of a network's history, at the block
 * times above: no page caches a range that ends fewer blocks than this below
 * the head its pagination started from, since a reorg can still change it,
 * and KV would keep the range as it was for good. A reorg that deep is very
 * unlikely on every network here, and on Ethereum it is more than the 64
 * slots of two epochs, after which a block can be final.
 */
const CONFIRMATIONS: { [N in KnownNetwork.Name]: number } = {
  'ethereum-mainnet': 75,     // 12 s: 15 minutes
  'polygon-mainnet':  600,    // 1.5 s: 15 minutes
  'arbitrum-mainnet': 3_200,  // 0.28 s: about 15 minutes
  'optimism-mainnet': 450,    // 2 s: 15 minutes
  'base-mainnet':     4_500,  // 0.2 s: 15 minutes
  'mantle-mainnet':   450,    // 2 s: 15 minutes
  'ronin-mainnet':    450,    // 2 s: 15 minutes
  'unichain-mainnet': 900,    // 1 s: 15 minutes
  'linea-mainnet':    100,    // 8.5 to 9.3 s: about 15 minutes
  'scroll-mainnet':   115,    // 7.7 to 8.1 s: about 15 minutes
  // testnets, whose history is never served: as their mainnets
  'ethereum-sepolia': 75,
  'polygon-mumbai':   600,
  'arbitrum-goerli':  3_200,
  'optimism-goerli':  450,
  'base-goerli':      4_500,
  'base-sepolia':     4_500,
  'linea-goerli':     100,
};

function confirmationsOf(network: KnownNetwork.Name): number {
  return CONFIRMATIONS[network];
}

/*
 * Whether a range that ends at a block may be cached, in a pagination that
 * started at `head`, the latest block its first page read: only once it ends
 * at least the network's confirmations below that head. The newest range,
 * which ends at the head itself, never is. So is an item in a block, as the
 * history enriches it.
 */
function isSettled(network: KnownNetwork.Name, end: Eth.BlockNumber, head: Eth.BlockNumber): boolean {
  return head - end >= confirmationsOf(network);
}

/*
 * The blocks a range of a network's history spans at a level: its stride at
 * level 0, and a tenth of it at each level below, so every range end of a
 * level is a range end of the levels below it too, and ten ranges of a level
 * span one range of the level above. A range the node refuses for its size,
 * or whose answer is longer than its reader takes, is read again as the ten
 * of the level below (the transaction history's reader), down to the last
 * level whose ranges are a whole number of blocks: one block on Ethereum,
 * Optimism, Arbitrum and Base, two on Polygon. One refused there, or whose
 * answer is still longer than its reader takes, fails the page. The oldest
 * range of a level also holds the stream's first block (rangeStartOf), so
 * the oldest of the finest level spans two blocks, three on Polygon.
 *
 * The levels go on below the 2,000 blocks a provider answers whatever they
 * hold (Alchemy): the reader's own limit on an answer refuses ranges a
 * provider answers, and their logs, read in shorter ranges, fit within it.
 * A range refused for its size is read again by one rule, whichever refused
 * it.
 */
function strideAt(network: KnownNetwork.Name, level: number): number {
  return strideOf(network) / 10 ** level;
}

function finestLevelOf(network: KnownNetwork.Name): number {
  let level = 0;
  while (Number.isInteger(strideAt(network, level + 1))) {
    level += 1;
  }
  return level;
}

type TransactionHistoryContext = {
  accountAddress: Eth.Address,
  network: KnownNetwork.Name,
  blockNumber: Eth.BlockNumber,
  marketContracts: Eth.Contract[],
  rewardsContract: Eth.Contract,
  // the blocks the range spans, when it is a finer one (strideAt): the network's stride otherwise
  stride?: number | undefined,
};

// Index helper for getting transaction history
const TransactionHistoryIndex = Index.BlockNumberRange<TransactionHistoryContext>({
  start: firstBlockOf,
  stride: ({ network, stride }) => stride ?? strideOf(network),
});

/*
 * The block the range below the one that ends at `blockNumber` ends at, or
 * null when the range that ends there is the oldest, which starts at the
 * first block (rangeStartOf): read from the newest range down, a history is
 * read to its first block once this is null.
 */
function precedingRangeEnd(context: TransactionHistoryContext): Eth.BlockNumber | null {
  const preceding = TransactionHistoryIndex.preceding(context);
  return Fallible.isFailure(preceding) || preceding.blockNumber <= firstBlockOf(context)
    ? null
    : preceding.blockNumber;
}

/*
 * The block the range that ends at `blockNumber` starts at: the block after
 * the end of the range below it, so the block a range ends at is read by
 * that range alone, and an item there is answered once. The oldest range
 * starts at the first block itself, which no range below it reads.
 */
function rangeStartOf(context: TransactionHistoryContext): Eth.BlockNumber {
  const below = precedingRangeEnd(context);
  return below === null ? firstBlockOf(context) : below + 1;
}

/*
 * Whether a block ends a range at a level, as counted from the first block:
 * a reader of finer ranges goes back to the level above at such a block.
 */
function endsRangeAt(context: Omit<TransactionHistoryContext, 'stride'>, level: number): boolean {
  return TransactionHistoryIndex.includes({ ...context, stride: strideAt(context.network, level) });
}

/*
 * A place in a stream's history, read from the newest range down: the range
 * to read next, by the block it ends at and its level (strideAt).
 */
type RangePosition = { blockNumber: Eth.BlockNumber, level: number };

/*
 * The range read after the one at a position: the range below it at the
 * same level, and at the level above once that range ends a range of the
 * level above, since the finer ranges a range was read as end where it
 * starts; null once the range at the position starts at the first block.
 */
function precedingPosition(
  context: Omit<TransactionHistoryContext, 'blockNumber' | 'stride'>,
  { blockNumber, level }: RangePosition,
): RangePosition | null {
  const below = precedingRangeEnd({ ...context, blockNumber, stride: strideAt(context.network, level) });
  if (below === null) {
    return null;
  }
  let above = level;
  while (above > 0 && endsRangeAt({ ...context, blockNumber: below }, above - 1)) {
    above -= 1;
  }
  return { blockNumber: below, level: above };
}

/*
 * The level a refused range is read at next, from the same block: the first
 * level below it whose range there starts later, and so spans fewer blocks.
 * A range younger than the finer stride spans the same blocks at the level
 * below, which would be refused the same way, and is skipped. Null when no
 * level down to the finest spans fewer blocks.
 */
function refinedLevel(
  context: Omit<TransactionHistoryContext, 'blockNumber' | 'stride'>,
  { blockNumber, level }: RangePosition,
): number | null {
  const start = rangeStartOf({ ...context, blockNumber, stride: strideAt(context.network, level) });
  for (let finer = level + 1; finer <= finestLevelOf(context.network); finer += 1) {
    if (rangeStartOf({ ...context, blockNumber, stride: strideAt(context.network, finer) }) > start) {
      return finer;
    }
  }
  return null;
}

/*
 * The range of a finer level that holds a block of a range, among the ranges
 * of that level the range is read as from its end: the one that ends at the
 * first range end of that level at or after the block, as counted from the
 * first block, and no later than the range's own end, which the newest range
 * has at the latest block, off the grid. The first block itself is held by
 * the oldest range of the level, which ends a stride above it (rangeStartOf).
 * Null when the range does not hold the block.
 */
function finerRangeHolding(
  context: Omit<TransactionHistoryContext, 'blockNumber' | 'stride'>,
  { blockNumber: end, level }: RangePosition,
  finer: number,
  block: Eth.BlockNumber,
): RangePosition | null {
  if (block > end || block < rangeStartOf({ ...context, blockNumber: end, stride: strideAt(context.network, level) })) {
    return null;
  }
  const first  = firstBlockOf(context);
  const stride = strideAt(context.network, finer);
  return { blockNumber: Math.min(end, first + Math.max(1, Math.ceil((block - first) / stride)) * stride), level: finer };
}

export type { RangePosition };

export {
  TransactionHistoryIndex,
  confirmationsOf,
  endsRangeAt,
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
};
