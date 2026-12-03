import * as Eth      from '../../lib/eth-constants.js';
import * as Flags    from '../../lib/flags.js';
import * as Debug    from '../../lib/debug-log.js';
import * as Fallible from '../../lib/fallible/fallible.js';
import { sha256    } from '../../lib/hash.js';
import { BigNumber } from '../../lib/bignumber.js';
import { BigFixnum } from '../../lib/bigfixnum.js';

import * as KnownNetwork  from '../../lib/well-known/networks/network.js';

import { ApiError } from '../http/errors.js';
import { numberOf } from '../registry/config.js';
import { refuseTestnet } from '../testnets.js';

import * as governanceModel from '../../lib/model/governance.js';

import {
  TransactionHistoryItem,
  RawTransactionHistoryItem,
} from '../../lib/model/transaction-history/item.js';

import {
  ActionTypes,
  TransactionHistoryAction,
  RawTransactionHistoryAction,
} from '../../lib/model/transaction-history/action.js';

import {
  TransactionHistoryResponse,
  formatTransactionHistoryResponse,
} from '../../lib/model/transaction-history/history.js';

import { finerRangeHolding, isSettled, precedingPosition, refinedLevel, strideAt, type RangePosition } from '../../lib/symbolic/index/transaction-history-index.js';
import * as Evaluator     from '../../lib/symbolic/evaluator.js';
import { WorkersKvCache } from '../../lib/symbolic/cache.js';

import * as evm       from '../../lib/computations/evm.js';
import * as comet     from '../../lib/computations/comet.js';
import * as account   from '../../lib/computations/account.js';
import * as defisaver from '../../lib/computations/defisaver.js';
import { isLogsTooLarge } from '../../lib/computations/evm/eth-get-logs.js';
import { notServed } from '../../lib/computations/evm/rpc.js';
import * as jsonRpc from '../../lib/json-rpc.js';
import { logsBuilt, type RawTransactionHistoryRange } from '../../lib/computations/account/raw-transaction-history-items.js';

import { Env } from '../../entrypoint.js';

import type { TransactionHistoryRouteData } from '../router.js';

import { contractsOf, filterCanKeepItemsOf, readsSameStreams, streamEventsOf, streamKeyOf, type StreamEvent } from './streams.js';

// Default max items setting for transaction history query
const MAX_ITEMS_LIMIT = 15;
// The maximum number of transaction history items to process and enrich
// If this threshold is reaches before having MAX_ITEMS_LIMIT items, it will end the process prior to MAX_ITEMS_LIMIT items to avoid "too many API requests" error

// Estimation of the max item to enrich before reaching 1000 requests limit
// Testing in some accounts to estimate the max number of items to enrich before reaching 1000 requests limit
// TODO: Once quota monitor features is implemented, this can be removed and solely rely on remaining quota
const MAX_ENRICH_TRANSACTION_HISTORY_ITEMS = 50;

/*
 * Parallel batch size for parallel enriching process, and the most ranges a
 * stream keeps loading: those it drops at a refusal load on beside them,
 * within MAX_RANGES_AHEAD.
 */
const PARALLEL_BATCH_SIZE = 10;

/*
 * The ranges a page loads ahead at once, across its streams, besides the one
 * each stream reads next. A range holds at most about 1.6 MB while it loads
 * (rawTransactionHistoryItems, MAX_ANSWER_BYTES), so the ranges a page loads
 * hold at most about 16 MB, and 1.6 MB more for each of its streams. A range
 * that has loaded holds only its items, and no longer counts.
 */
const MAX_RANGES_AHEAD = 10;

/*
 * The logs a page builds items from, across its ranges. Building takes about
 * 80 µs a log, so a page whose ranges hold logs that make no item it keeps,
 * as when a filter drops them or an address is named only by mints and
 * burns, stops after a few seconds, with `done: false`, rather than run past
 * the time an invocation has.
 */
const MAX_LOGS_PER_PAGE = 50_000;

/*
 * The logs a range taken at a finer level holds, at and above which its
 * stream lines up the ranges after it at that level, past the range ends of
 * the level above (nextAfter): the range there, ten times as long, would
 * most likely be refused again. About a tenth of what the two answers of a
 * range hold at most.
 */
const DENSE_RANGE_LOGS = 80;

/*
 * The ranges of logs one page loads, across its streams, whether KV holds
 * them or the node is asked for them: the first range of each stream it reads
 * whatever the budget, and more only while it has loaded fewer than this. A
 * stream is read on toward its next item however long it has been quiet, so
 * a quiet history costs ranges, not items, and this is what bounds them. A
 * range costs at most one KV read, one KV write and two calls to the node,
 * so a page stays inside the KV operations an invocation may make, with its
 * enrichment beside it (README, "Workers Plan"). A range the node refuses
 * for its size, or whose answer is longer than MAX_ANSWER_BYTES, is read
 * again as finer ranges from the same block (refinedLevel), or, the range a
 * resumed cursor stopped in, from the finer one that holds its item, and each
 * of them, as the refused one, counts as a range here: no call is outside the
 * budget. It also covers every stream served in November 2026 read back to
 * its first block, about 130 to 145 ranges, which grow by about 60 a year:
 * until about the end of 2027, the first page of an account without history
 * is done while Alchemy serves Ethereum. While its QuickNode fallback stands
 * in, Ethereum is read in ranges of 10,000 blocks, the most QuickNode reads
 * at once, and such a page may not be done. An environment may lower it
 * (rangesPerPageOf).
 */
const MAX_LOG_RANGES_PER_PAGE = 200;

/*
 * The ranges a page loads as an environment sets them, in
 * TRANSACTION_HISTORY_RANGES_PER_PAGE: a whole number from 1 to
 * MAX_LOG_RANGES_PER_PAGE, which it is when unset or blank, and when set to
 * anything else, which is logged. An environment can lower the budget, not
 * raise it past what KV allows an invocation. A page whose streams reach
 * neither an item nor their first blocks within it answers nothing and is
 * not done, as every first page of an account without history does without
 * `markets[]` below what MAX_LOG_RANGES_PER_PAGE covers, even once KV holds
 * its ranges: they count as well.
 */
function rangesPerPageOf(value: unknown, debug: Debug.Logger): number {
  const ranges = numberOf(value, { minimum: 1, maximum: MAX_LOG_RANGES_PER_PAGE });
  if (ranges === null) {
    debug.warn(`TRANSACTION_HISTORY_RANGES_PER_PAGE takes a whole number from 1 to ${MAX_LOG_RANGES_PER_PAGE}, not ${String(value).trim()}: a page reads ${MAX_LOG_RANGES_PER_PAGE} ranges`);
  }
  return ranges ?? MAX_LOG_RANGES_PER_PAGE;
}

/*
 * A range of a stream's logs as it loads: the block it ends at and its level,
 * which a cursor keeps, its items, and whether it has loaded
 */
type LoadingRange = { end: Eth.BlockNumber, level: number, range: Promise<RawTransactionHistoryRange>, settled: boolean };

// A range that starts loading, marked once it has loaded or failed
function loadingRange(end: Eth.BlockNumber, level: number, range: Promise<RawTransactionHistoryRange>): LoadingRange {
  const loading: LoadingRange = { end, level, range: observed(range), settled: false };
  range.then(() => { loading.settled = true; }, () => { loading.settled = true; });
  return loading;
}

/*
 * An item of a stream, with the range it was read in: the block that ends it,
 * its level, and the hash of the item's block as the range names it, for the
 * cursor that stops at the item (Cursor.itemBlockHash), null where it names
 * none. The hash goes along with the item, as the enriched item does not
 * carry it and its transaction cannot stand for it: a transaction signed
 * without a chain ID has one hash on every network that includes it, each in
 * a block of its own.
 */
type InRange<Item> = { rangeEnd: Eth.BlockNumber, rangeLevel: number, blockHash: string | null, item: Item };

/*
 * A promise a page starts ahead of what it answers, observed from the start:
 * a page loads ranges, enriches items and reads latest blocks before it
 * needs them, and returns once it holds `limit` items, or fails at the first
 * one it awaits that failed, but for a range refused for its size above the
 * finest level, which it reads again as finer ranges. One it never
 * awaits must not reject unobserved,
 * while one it awaits still fails the page through the route's error
 * handling: the promise returned is the one given, not the catch's. The
 * evaluator observes its cache reads so (lib/symbolic/evaluator/workingset.ts).
 */
function observed<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

interface Cursor {
  network: KnownNetwork.Name;
  blockNumber: number;
  marketContractAddresses: Eth.Address[];
  rewardsContractAddress: Eth.Address;
  transactionHash: Eth.TransactionHash;
  /*
   * The level of the range that ends at `blockNumber` (strideAt): above 0
   * while the stream reads a range refused for its size as finer ranges,
   * or reads on at a finer level past dense ones (stay), so the next page
   * goes on at that level.
   */
  level: number;
  // no page reads the stream again: it is read back to its first block, or the filter drops its items whole
  ended: boolean;
  /*
   * The level the stream lined up its ranges no coarser than when the page
   * ended (stayAt): the next page lines up its ranges no coarser either,
   * until it takes a range that is not dense; its first range is read at
   * `level`, which can be coarser.
   */
  stay: number;
  /*
   * The block of the item `transactionHash` names: when the node refuses the
   * range the cursor stopped in for its size, the next page reads it again
   * from the finer range that holds this block. Null while it names no item,
   * and in a cursor kept before cursors named it (StoredCursor), which is
   * ended when the node refuses its range.
   */
  itemBlock: Eth.BlockNumber | null;
  /*
   * The head the stream's pagination started from: the latest block of its
   * network that the first page read. No page of the pagination caches a
   * range that ends fewer than the network's confirmations below it
   * (isSettled), since a reorg can still change it. A cursor kept before
   * cursors named it has its own `blockNumber` stand in for it
   * (StoredCursor), which is no later than the head it was read from: that
   * pagination leaves only a few more ranges uncached. A stream the first
   * page reads no latest block for keeps 0, and so caches nothing.
   */
  head: Eth.BlockNumber;
  /*
   * The hash of the block of the item `transactionHash` names, as the range
   * it was read in named it: when a later page finds the item in a block of
   * another hash, a reorg replaced that block, and may have moved items the
   * client has past it, so the client starts over. Null while it names no
   * item, where the range named no hash (cached before items named it), and
   * in a cursor kept before cursors named it.
   */
  itemBlockHash: string | null;
  /*
   * The hash of `head`, as the first page read it: every page, once it has
   * read, asks the node for the block at that height, and when it has
   * another hash, a reorg replaced it, and with it any block between it and
   * the blocks a reorg can no longer reach. It can have moved, dropped or
   * added items the pages read there, in any range, so the client starts
   * over (headsStand). Null where the node named no hash, and in a cursor
   * kept before cursors named it, which pages on unchecked.
   */
  headHash: string | null;
};

type CursorPayload = {
  /*
   * The registry version this page was read against. A cursor is meaningful
   * for as long as the streams are read as it read them: the same streams
   * from the same first blocks, which the version's markets define, in ranges
   * of the same size, which strideOf defines.
   */
  registryVersionId: string;
  /*
   * The account the cursor is for, in lowercase. Its positions are where
   * that account's history was read to, and say nothing of another's, which
   * can hold items in the ranges they have passed: a cursor sent for another
   * account is refused.
   */
  account: string;
  profilesByAddress: { [key: Eth.Address]: governanceModel.Profile };
  filter: {
    markets: string[];
    actions: string[];
    initiatedBy: string[];

    // Parsed from markets input, which will be used to filter out events
    contractAddresses: string[];
    networks: string[];
  };
  streamEvents: StreamEvent[];
  // keyed by stream, not by network: one network can have several streams
  cursors: { [key: string]: Cursor };
};

/*
 * A cursor as KV holds it. KV keeps cursors without an expiry, and a client
 * may keep one across visits, so a cursor issued before the registry, which
 * carries no version, can still be sent, and so can one kept before its
 * streams named their first blocks, or the size of their ranges.
 */
type StoredCursor = Omit<CursorPayload, 'registryVersionId' | 'account' | 'streamEvents' | 'cursors'> & {
  registryVersionId?: string;
  // a cursor kept before cursors named their account leaves it out, and is not checked: the cursors it leads to name the account it is sent for
  account?: string;
  streamEvents: Array<Omit<StreamEvent, 'firstBlock' | 'stride'> & { firstBlock?: Eth.BlockNumber, stride?: number }>;
  /*
   * a cursor kept before every stream named whether it had ended leaves
   * `ended` out of one that had not, one kept before finer ranges were read,
   * `level` and `stay`: its ranges are of level 0, one kept before cursors
   * named the block of their item, `itemBlock`, one kept before cursors
   * named the head of their pagination, `head`, one kept before cursors
   * named the hash of their item's block, `itemBlockHash`, and one kept
   * before cursors named the hash of their head, `headHash`
   */
  cursors: { [key: string]: Omit<Cursor, 'ended' | 'level' | 'stay' | 'itemBlock' | 'head' | 'itemBlockHash' | 'headHash'> & { ended?: boolean, level?: number, stay?: number, itemBlock?: Eth.BlockNumber | null, head?: Eth.BlockNumber, itemBlockHash?: string | null, headHash?: string | null } };
};

function namesRanges(payload: StoredCursor): payload is StoredCursor & { streamEvents: StreamEvent[] } {
  return payload.streamEvents.every(stream => typeof stream.firstBlock === 'number' && typeof stream.stride === 'number');
}

/*
 * What a cursor is named by: the hex SHA-256 of what it holds, the only form
 * the history has handed out. A value of any other form names no cursor and
 * is not looked up, since KV refuses some keys outright, such as '', '.' and
 * '..', and the request would fail with that.
 */
const CURSOR_ID = /^[0-9a-f]{64}$/;

interface Context {
  env: Env;
  debug: Debug.Logger;
  flags: Flags.SomeFlags;
}

type Dependencies = (
  | evm.EvmRpc
  | evm.EthGetBlock
  | account.RawTransactionHistoryItems
  | account.EnrichTransactionHistoryItem
  | defisaver.GetAllProxies
);

function Api({ env, debug, flags = {} }: Context) {
  return Evaluator.instantiate<Dependencies>({
    ...evm.applyIndexBias(
      Flags.defaults(flags).ethComputationIndexBias,
      evm,
    ),
    ...comet,
    ...account,
    ...defisaver,
  }, {
    flags,
    debug,
    cache: new WorkersKvCache(env[`kv_mainnet`], [
      BigNumber.JsonReviver,
      BigFixnum.JsonReviver,
    ], debug),
  });
}

function GetAllMigratorsAddresses(): Eth.Address[] {
  const migrators: Eth.Address[] = [];
  migrators.push(Eth.wellKnownContractsByNetwork['ethereum-mainnet']['CompoundMigrator']['V1'].address);
  migrators.push(Eth.wellKnownContractsByNetwork['ethereum-mainnet']['CompoundMigrator']['V2'].address);
  return migrators;
}

// Retrieve a DFSProxyRegistry contract for each network
function getDefiSaverProxyRegistryContract(): { [key: string]: Eth.Contract }{
  const proxyRegistryContract: { [key: string]: Eth.Contract } = {};
  proxyRegistryContract['ethereum-mainnet'] = Eth.wellKnownContractsByNetwork['ethereum-mainnet']['DFSProxyRegistry']['default'];
  return proxyRegistryContract;
}

// Filter to apply before history items get enriched, if filter it before we can save some API calls in enrichment
// Return true if it pass the filter, otherwise false to discard
function filterRawTransactionHistoryItem(
  networks: string[],
  contractAddresses: string[],
  rawHistoryItem: RawTransactionHistoryItem,
) {
  // Filter items by networks
  if (networks.length > 0 && !networks.includes(rawHistoryItem.network)) {
    return false;
  }

  // Filter each actions in items by markets
  if (contractAddresses.length > 0) {
    let rawTransactionHistoryActions: RawTransactionHistoryAction[] = rawHistoryItem.actions;
    rawHistoryItem.actions = rawTransactionHistoryActions.filter((historyAction) => {
      return contractAddresses.filter((contractAddress) => {
        return contractAddress.toLowerCase() === historyAction.contract.address.toLowerCase();
      }).length > 0;
    });
    // Drop the whole item if there is no action left
    if (rawHistoryItem.actions.length === 0) {
      return false;
    }
  }

  return true;
}

/*
 * The values of one of the history's list filters, `markets[]`, `actions[]`
 * or `initiated_by[]`, from every time the request repeats the parameter,
 * each split on commas: `actions[]=Borrow&actions[]=Supply`, the form most
 * clients send an array in, names the same two actions as
 * `actions[]=Borrow,Supply`. A value is trimmed, empty values are dropped,
 * and a value named more than once counts once, so a cursor's filter
 * compares as the same list however a page splits, repeats or pads it. A
 * filter that takes only certain values, `takes`, reads each in any case and
 * keeps it as `takes` spells it, the spelling items are filtered by, so the
 * case of an action or an initiator does not change a cursor's filter
 * either; `unknown` is the first value it does not take.
 */
function filterValuesOf(queryParams: URL['searchParams'], name: string, takes?: readonly string[]): { values: string[], unknown?: string } {
  const values: string[] = [];
  for (const sent of queryParams.getAll(name).flatMap(param => param.split(','))) {
    const trimmed = sent.trim();
    if (trimmed === '') {
      continue;
    }
    const value = takes === undefined ? trimmed : takes.find(known => known.toLowerCase() === trimmed.toLowerCase());
    if (value === undefined) {
      return { values, unknown: trimmed };
    }
    if (!values.includes(value)) {
      values.push(value);
    }
  }
  return { values };
}

// Filter to apply history item
// Return true if the item pass the filter, otherwise false to discard
function filterTransactionHistoryItem(
  accountAddress: Eth.Address,
  actions: string[],
  initiatedBy: string[],
  historyItem: TransactionHistoryItem,
) {
  // Filter items by initiated by
  if (initiatedBy !== undefined && initiatedBy.length > 0) {
    let passedFilter = false;
    if (initiatedBy.includes('me')) {
      passedFilter = passedFilter || historyItem.initiatedBy.address === accountAddress;
    }
    if (initiatedBy.includes('other')) {
      passedFilter = passedFilter || historyItem.initiatedBy.address !== accountAddress;
    }
    if (!passedFilter) {
      return false;
    }
  }

  // Filter each actions in items by actions
  if (actions !== undefined && actions.length > 0) {
    let transactionHistoryActions: TransactionHistoryAction[] = historyItem.actions;
    historyItem.actions = transactionHistoryActions.filter((historyAction) => {
      return actions.includes(historyAction.actionType);
    });
    // Drop the whole item if there is no action left
    if (historyItem.actions.length === 0) {
      return false;
    }
  }
  return true;
}

async function getTransactionHistory(
  { apiHost, nodeHost, nodeKey, accountAddress, queryParams, registry }: TransactionHistoryRouteData,
  context: Context,
): Promise<Response> {
  // ****************** HELPER FUNCTIONS ******************
  const { evaluate, pull1 } = Api(context);
  // the ranges of logs a page of this request may load (MAX_LOG_RANGES_PER_PAGE)
  const rangesPerPage = rangesPerPageOf(context.env.TRANSACTION_HISTORY_RANGES_PER_PAGE, context.debug);
  /*
   * Cursors are kept in the namespace history is cached in, but they are not
   * a cache: a value KV cannot read or keep is computed again, and a cursor
   * cannot be. So a cursor KV cannot read or keep fails the request, as it
   * always has, rather than being answered as invalid, or handed out without
   * being kept.
   */
  const cursorStore = new WorkersKvCache(context.env[`kv_mainnet`], [
    BigNumber.JsonReviver,
    BigFixnum.JsonReviver,
  ], context.debug);

  /*
   * A cursor's id is the digest of what it holds, the account among it: the
   * same page asked twice, in whatever case the account is named, keeps one
   * cursor, and two accounts never share one. KV refuses the second write of
   * a key within a second with 429: what it refuses then is the same cursor,
   * written a moment before, and the page is answered with it.
   */
  async function keepCursor(id: string, payload: CursorPayload): Promise<void> {
    try {
      await cursorStore.write(id, payload);
    } catch (error) {
      if (!(error instanceof Error && /^KV PUT failed: 429\b/.test(error.message))) {
        throw error;
      }
      context.debug.warn(`history cursor written twice in a second: ${error.message}: ${id}`);
    }
  }

  // An item enriched, cached unless it is too near the head its pagination started from (isSettled)
  async function enrichRawTransactionHistoryItem(
    accountAddress: Eth.Address,
    network: KnownNetwork.Name,
    rawItem: RawTransactionHistoryItem,
    head: Eth.BlockNumber,
  ) {
    return evaluate(pull1({
      enrichTransactionHistoryItem: {
        apiHost,
        nodeHost,
        nodeKey,
        network,
        accountAddress,
        item: rawItem,
        catalog,
        ...(isSettled(network, rawItem.blockNumber, head) ? {} : { unsettled: true }),
      }
    }));
  }

  async function loadTransactionHistoryItems(
    accountAddress: Eth.Address,
    cursorPayload: CursorPayload,
    itemsLimit: number,
    latestBlockPromises: { [key: string]: Promise<Eth.Block & { hash?: string }> },
  ): Promise<[TransactionHistoryResponse, Eth.Address[]]> {
    const { filter, streamEvents, cursors } = cursorPayload;
    const { actions, initiatedBy, contractAddresses, networks } = filter;
    // Merge sort across trxHistItemsQueuesByMarket by blockNumber
    const mergedItems = [];
    // The ranges each stream loads in parallel, newest first
    const rawItemsLoadingBatch: { [key: string]: LoadingRange[] } = {};
    // Each queue is sorted with block number, but it won't be enrich until the last moment
    const rawItemsQueue: { [key: string]: InRange<RawTransactionHistoryItem>[] } = {};
    // Immediate item queue which contains enriched items, so we can merge it with different network items via timestamp
    const immediateEnrichedItem: { [key: string]: InRange<TransactionHistoryItem> } = {};
    // Batch promises run in parallel
    const enrichingBatch: { [key: string]: InRange<Promise<TransactionHistoryItem>>[] } = {};

    /*
     * The range each stream loads next, or null once the range it loaded last
     * starts at its first block, below which it has nothing.
     */
    const nextPosition: { [key: string]: RangePosition | null } = {};
    /*
     * The level no coarser than which each stream lines up its next ranges
     * (nextAfter): its cursor's stay, or a dense range's (DENSE_RANGE_LOGS),
     * until it takes a range that is not dense. A range already started or
     * lined up keeps its level, and a page's first range is read at its
     * cursor's level.
     */
    const stayAt: { [key: string]: number } = {};
    // The streams that have taken a range on this page: the others load only the range they read next
    const tookRange = new Set<string>();
    // The level of the range each stream took last on this page, answered or refused (climbsIn)
    const takenLevel: { [key: string]: number } = {};
    // The logs this page has built items from, across its ranges (MAX_LOGS_PER_PAGE)
    let logsBuiltOnPage = 0;
    // The ranges dropped at a refusal that are still loading: they count as loaded ahead until they settle
    let rangesDropped = 0;
    /*
     * The item a resumed stream's cursor stopped at, with its block, and the
     * block the range it was read in ends at, or, once the node refuses that
     * range for its size, the finer range that holds it (finerRangeHolding):
     * the first range the stream takes there holds it, and only the items
     * older than it are left to answer.
     */
    const resumeAt: { [key: string]: { end: Eth.BlockNumber, transactionHash: Eth.TransactionHash, itemBlock: Eth.BlockNumber | null, itemBlockHash: string | null } } = {};
    // The ranges this page has loaded, across its streams (rangesPerPage)
    let rangesLoaded = 0;
    let enrichedItemCount = 0;

    /*
     * The contracts of every stream, resolved once. They are fixed for the
     * whole request, while the merge loop below revisits every stream on every
     * item it emits.
     */
    const streamContracts = new Map(
      streamEvents.map(stream => [ streamKeyOf(stream), contractsOf(catalog, stream) ]),
    );

    // DefiSaver proxy registry contract
    const defiSaverProxyRegistryContract = getDefiSaverProxyRegistryContract();

    // Proxies that associate with account address in each network
    const defiSaverProxies: { [key: string]: Promise<Eth.Address[]> } = {};

    /*
     * The items of the range of a stream that ends at a block, at a level:
     * not cached while it ends too near the head the stream's pagination
     * started from (isSettled), on any page of it.
     */
    function loadRange(stream: StreamEvent, { blockNumber: end, level }: RangePosition): Promise<RawTransactionHistoryRange> {
      const { marketContracts, rewardsContract } = streamContracts.get(streamKeyOf(stream))!;
      const settled = isSettled(stream.network, end, cursors[streamKeyOf(stream)].head);
      return defiSaverProxies[stream.network].then(proxies => evaluate(pull1({
        rawTransactionHistoryItems: {
          apiHost,
          nodeHost,
          nodeKey,
          accountAddress,
          proxyAddresses: [ ...proxies ],
          network: stream.network,
          marketContracts,
          rewardsContract,
          catalog,
          blockNumber: end,
          stride: strideAt(stream.network, level),
          ...(settled ? {} : { unsettled: true }),
        },
      })));
    }

    // What a stream's ranges are counted in: the account, the network and the contracts it reads
    function rangesOf(stream: StreamEvent) {
      const { marketContracts, rewardsContract } = streamContracts.get(streamKeyOf(stream))!;
      return { accountAddress, network: stream.network, marketContracts, rewardsContract };
    }

    /*
     * The range read after the one at a position, or null below the stream's
     * oldest range: at no level above the one the stream stays at, whose
     * ranges tile the ranges of the levels above.
     */
    function nextAfter(stream: StreamEvent, position: RangePosition): RangePosition | null {
      const next = precedingPosition(rangesOf(stream), position);
      return next === null ? null : { ...next, level: Math.max(next.level, stayAt[streamKeyOf(stream)] ?? 0) };
    }

    // The ranges the page's streams are still loading past the one each reads next, the ones dropped at a refusal included
    function rangesAhead(): number {
      return rangesDropped + Object.values(rawItemsLoadingBatch).reduce((count, batch) => count + batch.slice(1).filter(loading => !loading.settled).length, 0);
    }

    // Whether the page may load another range: its budgets of ranges and of logs last
    function mayLoad(): boolean {
      return rangesLoaded < rangesPerPage && logsBuiltOnPage < MAX_LOGS_PER_PAGE;
    }

    /*
     * Whether a stream has lined up a range of a coarser level than the one
     * before it, which it has not taken yet: past the end of finer ranges it
     * goes back up to a coarser level (nextAfter), where the node may refuse
     * it as it refused the range read as those finer ones. A refusal drops
     * every range lined up past it, while their requests are out, and the
     * stream reads their blocks again once it has read the refused range in
     * finer ones: so nothing is lined up past such a range until it is taken.
     * A page waits for each such range before it loads past it, a round trip
     * for each level it goes back up, even where the node answers it.
     */
    function climbsIn(streamId: string): boolean {
      return rawItemsLoadingBatch[streamId].some((loading, index, batch) => (
        loading.level < (index === 0 ? takenLevel[streamId] ?? loading.level : batch[index - 1].level)
      ));
    }

    /*
     * Fill/Refill the ranges a stream loads, while the page's budgets last:
     * the range it reads next, and, once it has taken a range on this page,
     * more while the page loads fewer than MAX_RANGES_AHEAD ahead across its
     * streams, but none past a range that goes back up to a coarser level
     * until it is taken (climbsIn). A stream that holds an item to answer
     * loads none: it may not need another range on this page, and one loaded
     * ahead that the node refuses would be asked again on every page.
     */
    function loadRanges(stream: StreamEvent): void {
      const streamId = streamKeyOf(stream);
      if (holds(streamId)) {
        return;
      }
      while (true
        && rawItemsLoadingBatch[streamId].length < PARALLEL_BATCH_SIZE
        && (rawItemsLoadingBatch[streamId].length === 0 || (tookRange.has(streamId) && rangesAhead() < MAX_RANGES_AHEAD))
        && !climbsIn(streamId)
        && mayLoad()
      ) {
        const position = nextPosition[streamId];
        if (position === null) {
          break;
        }
        rawItemsLoadingBatch[streamId].push(loadingRange(position.blockNumber, position.level, loadRange(stream, position)));
        nextPosition[streamId] = nextAfter(stream, position);
        rangesLoaded += 1;
      }
    }

    // Whether a stream holds an item it has read but not answered
    function holds(streamId: string): boolean {
      return false
        || immediateEnrichedItem[streamId] !== undefined
        || rawItemsQueue[streamId].length > 0
        || enrichingBatch[streamId].length > 0;
    }

    // Whether a stream has nothing left to read or to answer
    function ended(streamId: string): boolean {
      return !holds(streamId) && rawItemsLoadingBatch[streamId].length === 0 && nextPosition[streamId] === null;
    }

    // Moves a stream's position to a range, before any of its items, unless it is in that range already
    function moveTo(streamId: string, { blockNumber: end, level }: RangePosition): void {
      if (end !== cursors[streamId].blockNumber || level !== cursors[streamId].level) {
        cursors[streamId] = { ...cursors[streamId], blockNumber: end, level, transactionHash: '0x0', itemBlock: null, itemBlockHash: null };
      }
    }

    /*
     * The answer to a page that can no longer tell which items the client
     * has: a resumed cursor that cannot go on in the range it stopped in, or
     * any page, a first one too, whose pagination's head a reorg replaced
     * (headStands). The client restarts pagination without a cursor; a page
     * asked without one names the version that answers it as the cursor's.
     */
    function rangesChanged(): ApiError {
      return new ApiError(
        'REGISTRY_VERSION_CHANGED',
        'the ranges of this history changed; restart pagination without a cursor',
        { cursorRegistryVersionId: resumedFrom ?? catalog.versionId, registryVersionId: catalog.versionId },
      );
    }

    // Whether a stream can still read on toward its next item within the page's budgets
    function canProgress(streamId: string): boolean {
      return enrichedItemCount <= MAX_ENRICH_TRANSACTION_HISTORY_ITEMS && (false
        || rawItemsQueue[streamId].length > 0
        || enrichingBatch[streamId].length > 0
        || rawItemsLoadingBatch[streamId].length > 0
        || (nextPosition[streamId] !== null && mayLoad())
      );
    }

    /*
     * Whether the head a pagination started from is still the chain's block
     * at its height (Cursor.headHash), asked of the node past every cache,
     * and of the network's top-ranked provider alone, as the head itself,
     * the ranges near it, the items near it and the account's DeFi Saver
     * proxies are (singleProvider). A reorg at or below the head replaces it,
     * and the client starts over. A node with no block there fails the page, the
     * first one too: whether it is behind the node that answered the head or
     * a reorg left the chain shorter than the head, what the page read there
     * cannot be told to stand, and the client asks again.
     */
    async function headStands(network: KnownNetwork.Name, head: Eth.BlockNumber, headHash: string): Promise<void> {
      const method = 'eth_getBlockByNumber';
      const [ response ] = await evaluate(pull1({ evmRpc: {
        frame: { apiHost, nodeHost, nodeKey, network, singleProvider: true },
        items: [ { method, params: [ Eth.Hex.fromNumber(head), false ] } ],
      } }));
      if (response?.error !== undefined) {
        throw notServed(method, response.error);
      }
      const hash = (response?.result as { hash?: unknown } | null | undefined)?.hash;
      if (typeof hash !== 'string') {
        throw new jsonRpc.NotServed(`${method}: no block at ${head}, the head of the pagination`);
      }
      if (hash !== headHash) {
        throw rangesChanged();
      }
    }
    /*
     * Whether every head the pagination started from still stands, asked
     * once the page has read, so that it answers nothing read across a
     * reorg, whether the reorg came before the page or while it read: once
     * for each network the pagination reads, all at once, even one whose
     * streams it has read to their first blocks, where a reorg can have
     * dropped items the client has, and the history would end with them. A
     * head whose hash the node did not name is not checked.
     */
    async function headsStand(): Promise<void> {
      const checks: { [network: string]: Promise<void> } = {};
      for (const stream of streamEvents) {
        const cursor = cursors[streamKeyOf(stream)];
        if (cursor !== undefined && cursor.headHash !== null) {
          checks[stream.network] ??= observed(headStands(stream.network, cursor.head, cursor.headHash));
        }
      }
      await Promise.all(Object.values(checks));
    }

    // Initialize queues on first run
    for (const stream of streamEvents) {
      const { network } = stream;
      const streamId = streamKeyOf(stream);
      const cursor = cursors[streamId];
      if (cursor === undefined) {
        throw new Error('Cursor is undefined, cursor may failed on initialization');
      }
      rawItemsLoadingBatch[streamId] = [];
      rawItemsQueue[streamId] = [];
      enrichingBatch[streamId] = [];
      nextPosition[streamId] = null;
      // a stream read back to its first block has nothing left to read, and one whose items the filter drops whole nothing to answer
      if (cursor.ended || !filterCanKeepItemsOf(networks, contractAddresses, stream)) {
        continue;
      }

      // The block the stream is read from: the latest block on a first page, and where its cursor stopped after that
      const latest = latestBlockPromises[network] !== undefined ? await latestBlockPromises[network] : null;
      const startBlockNumber = latest !== null ? latest.number : cursor.blockNumber;
      cursors[streamId] = {
        ...cursor,
        blockNumber: startBlockNumber,
        // the latest block is the head of the pagination a first page starts, which every page after it keeps, with its hash
        head:     latest !== null ? startBlockNumber : cursor.head,
        headHash: latest !== null ? latest.hash ?? null : cursor.headHash,
      };

      // Promise to get all proxy addresses
      // Each network find all proxies associate with the account address, and save in defiSaverProxies map
      if (defiSaverProxies[network] === undefined) {
        defiSaverProxies[network] = defiSaverProxyRegistryContract[network] !== undefined ?
          evaluate(pull1({
            getAllProxies: {
              apiHost,
              nodeHost,
              nodeKey,
              network,
              contract: defiSaverProxyRegistryContract[network],
              address: accountAddress,
              blockNumber: startBlockNumber,
              // of the provider the head came from, as on a first page it is read at the head, which another provider can lack yet
              singleProvider: true,
            },
          })) : Promise.resolve([]);
      }

      // The first range the stream loads, whatever the budget: where its cursor stopped, at the cursor's level
      const start = { blockNumber: startBlockNumber, level: cursor.level };
      resumeAt[streamId] = { end: startBlockNumber, transactionHash: cursor.transactionHash, itemBlock: cursor.itemBlock, itemBlockHash: cursor.itemBlockHash };
      // the level the stream read no coarser than when the cursor was handed out
      stayAt[streamId] = cursor.stay;
      rawItemsLoadingBatch[streamId].push(loadingRange(start.blockNumber, start.level, loadRange(stream, start)));
      rangesLoaded += 1;
      nextPosition[streamId] = nextAfter(stream, start);
    }

    while (mergedItems.length < itemsLimit && enrichedItemCount <= MAX_ENRICH_TRANSACTION_HISTORY_ITEMS) {
      for (const stream of streamEvents) {
        const { network } = stream;
        const streamId = streamKeyOf(stream);
        if (ended(streamId)) {
          continue;
        }

        // Immediate item is undefined, need to load more items from raw queue and enrich it
        let reachedEnd = false;
        while (true
          && immediateEnrichedItem[streamId] === undefined
          && !reachedEnd
          && enrichedItemCount <= MAX_ENRICH_TRANSACTION_HISTORY_ITEMS
        ) {
          loadRanges(stream);

          // If rawItemsQueue is empty, load more raw items
          if (rawItemsQueue[streamId].length === 0) {
            const moreRawTransactionHistory: InRange<RawTransactionHistoryItem>[] = [];
            while (moreRawTransactionHistory.length < 1 && rawItemsLoadingBatch[streamId].length > 0) {
              const { end, level, range: loading } = rawItemsLoadingBatch[streamId].shift()!;
              tookRange.add(streamId);
              takenLevel[streamId] = level;
              let range: RawTransactionHistoryRange;
              try {
                range = await loading;
              } catch (error) {
                if (!isLogsTooLarge(error)) {
                  throw error;
                }
                /*
                 * A range refused for its size is read again as the ranges
                 * of a level below, from the same block (refinedLevel), down
                 * to the finest. The ranges loaded ahead of it, all older, are
                 * loaded again after them: they hold no item newer than what
                 * the finer ranges hold. Nothing stops them loading, so they
                 * count as loaded ahead until they settle, and the logs they
                 * build count against the page's.
                 */
                const finer = refinedLevel(rangesOf(stream), { blockNumber: end, level });
                /*
                 * The range a resumed cursor stopped in, which the node
                 * answered for the page that handed the cursor out and
                 * refuses now, is read from the finer range that holds the
                 * item the cursor stopped at, past that item, as the range
                 * itself would have been: the finer ranges above that one
                 * hold only items the client has. The cursor moves to that
                 * range, still at its item, so a page that stops before
                 * taking it goes on there, and if the node refuses that range
                 * too, it is read the same way a level below. A cursor kept
                 * before cursors named the block of their item could have
                 * stopped in any of the finer ranges, and is ended, as is one
                 * whose item this range does not hold: the client starts
                 * over, once.
                 */
                const resumed = resumeAt[streamId];
                let from = end;
                if (resumed !== undefined && resumed.end === end && resumed.transactionHash !== '0x0') {
                  if (resumed.itemBlock === null) {
                    throw rangesChanged();
                  }
                  if (finer !== null) {
                    const holding = finerRangeHolding(rangesOf(stream), { blockNumber: end, level }, finer, resumed.itemBlock);
                    if (holding === null) {
                      throw rangesChanged();
                    }
                    from = holding.blockNumber;
                    resumeAt[streamId] = { ...resumed, end: from };
                    cursors[streamId] = { ...cursors[streamId], blockNumber: from, level: finer };
                  }
                }
                if (finer === null) {
                  throw error;
                }
                for (const { range: dropped } of rawItemsLoadingBatch[streamId]) {
                  rangesDropped += 1;
                  dropped
                    .then(built => { logsBuiltOnPage += logsBuilt(built); }, () => {})
                    .finally(() => { rangesDropped -= 1; });
                }
                rawItemsLoadingBatch[streamId] = [];
                nextPosition[streamId] = { blockNumber: from, level: finer };
                loadRanges(stream);
                continue;
              }
              logsBuiltOnPage += logsBuilt(range);
              // a dense range keeps its stream at its level, read from the node or from the cache, and one that is not lets it go back up
              stayAt[streamId] = range.logs >= DENSE_RANGE_LOGS ? level : 0;
              let rawItems = range.items;
              // the range a resumed cursor stopped in: only the items older than the one it stopped at
              const resumed = resumeAt[streamId];
              if (resumed !== undefined && resumed.end === end) {
                if (resumed.transactionHash !== '0x0') {
                  const offset = rawItems.findIndex(item => item.transactionHash === resumed.transactionHash);
                  /*
                   * The item the cursor stopped at is not in its range any
                   * more: a reorg near the head dropped it since the page
                   * that handed the cursor out, and which of the range's
                   * items the client has can no longer be told. Answering
                   * the range whole would answer some of them again, so the
                   * client starts over, once.
                   */
                  if (offset === -1) {
                    throw rangesChanged();
                  }
                  /*
                   * The item is there, but in a block of another hash: a
                   * reorg replaced its block, and may have moved items the
                   * client has to below it, where they would be answered
                   * again. So the client starts over too.
                   */
                  const { blockHash } = rawItems[offset]!;
                  if (resumed.itemBlockHash !== null && blockHash !== undefined && blockHash !== resumed.itemBlockHash) {
                    throw rangesChanged();
                  }
                  rawItems = rawItems.slice(0, offset);
                }
                delete resumeAt[streamId];
              }
              moreRawTransactionHistory.push(...rawItems.map(item => ({ rangeEnd: end, rangeLevel: level, blockHash: item.blockHash ?? null, item })));
            }
            // Every range it was loading is taken: the other streams are read before this one loads more
            if (rawItemsLoadingBatch[streamId].length === 0) {
              reachedEnd = true;
            }
            rawItemsQueue[streamId] = moreRawTransactionHistory;
          }

          // Fill/Refill up to PARALLEL_BATCH_SIZE items into enrichingBatch to process in parallel
          while (enrichingBatch[streamId].length < PARALLEL_BATCH_SIZE && rawItemsQueue[streamId].length > 0) {
            const { rangeEnd, rangeLevel, blockHash, item: rawItem } = rawItemsQueue[streamId].pop()!;
            if (filterRawTransactionHistoryItem(networks, contractAddresses, rawItem)) {
              enrichingBatch[streamId].push({
                rangeEnd,
                rangeLevel,
                blockHash,
                item: observed(enrichRawTransactionHistoryItem(accountAddress, network, rawItem, cursors[streamId].head)),
              });
            }
          }

          // Pull 1 item from enrichingBatch and filter the enriched item into immediateEnrichedItem
          const enriching = enrichingBatch[streamId].shift();
          if (enriching !== undefined) {
            const enrichedItem = await enriching.item;
            enrichedItemCount += 1;
            /*
             * The first item taken from a range moves the stream's position
             * to that range, before any of its items: every range above it
             * was answered or filtered out to its last item.
             */
            moveTo(streamId, { blockNumber: enriching.rangeEnd, level: enriching.rangeLevel });
            if (filterTransactionHistoryItem(accountAddress, actions, initiatedBy, enrichedItem)) {
              immediateEnrichedItem[streamId] = { ...enriching, item: enrichedItem };
            } else {
              // Update cursor transaction hash, so next time we can start from the next item
              cursors[streamId] = {
                ...cursors[streamId],
                transactionHash: enrichedItem.transactionHash,
                itemBlock: enrichedItem.blockNumber,
                itemBlockHash: enriching.blockHash,
              };
            }
          }
        }
      }

      /*
       * Nothing is answered while a stream without an item can still read on
       * toward its next one, which may be newer than every item the other
       * streams hold: so items come newest first across the streams. Once the
       * page's budget is spent, the streams that hold an item answer it, and
       * a stream cut short goes on from where it stopped on the next page.
       */
      if (streamEvents.map(streamKeyOf).some(streamId => immediateEnrichedItem[streamId] === undefined && canProgress(streamId))) {
        continue;
      }

      // Compare immediate items by timestamp
      let maxTimestamp = Number.MIN_SAFE_INTEGER;
      let maxTimestampItem: InRange<TransactionHistoryItem> | undefined = undefined;
      let maxTimestampStream: string | undefined = undefined;
      for (const stream of streamEvents) {
        const streamId = streamKeyOf(stream);
        const immediate = immediateEnrichedItem[streamId];
        if (immediate !== undefined && immediate.item.timestamp > maxTimestamp) {
          maxTimestamp = immediate.item.timestamp;
          maxTimestampItem = immediate;
          maxTimestampStream = streamId;
        }
      }

      if (maxTimestampItem === undefined || maxTimestampStream === undefined) {
        // No more items to answer on this page
        break;
      }

      // Add max item cadidate to mergedTrxHistItems
      mergedItems.push(maxTimestampItem.item);

      // Delete immediate item
      delete immediateEnrichedItem[maxTimestampStream];

      // Update cursor
      cursors[maxTimestampStream] = {
        ...cursors[maxTimestampStream],
        transactionHash: maxTimestampItem.item.transactionHash,
        itemBlock: maxTimestampItem.item.blockNumber,
        itemBlockHash: maxTimestampItem.blockHash,
      };
    }

    /*
     * Where each stream that holds nothing it has read but not answered goes
     * on from: the first range it has not taken, or nowhere, once it has none
     * left. Every range it took was answered or filtered out to its last item,
     * or held nothing, and the next page need not read them again.
     */
    for (const stream of streamEvents) {
      const streamId = streamKeyOf(stream);
      // the level it lines up its ranges no coarser than goes on with it
      if (stayAt[streamId] !== undefined) {
        cursors[streamId] = { ...cursors[streamId], stay: stayAt[streamId] };
      }
      if (holds(streamId)) {
        continue;
      }
      const loading = rawItemsLoadingBatch[streamId][0];
      const next = loading === undefined ? nextPosition[streamId] : { blockNumber: loading.end, level: loading.level };
      if (next === null) {
        cursors[streamId] = { ...cursors[streamId], ended: true };
      } else {
        moveTo(streamId, next);
      }
    }

    // The page answers only once every head its pagination started from still stands (headsStand)
    await headsStand();

    // The history is done only once every stream it can answer from is read back to its first block
    const done = streamEvents.every(stream => ended(streamKeyOf(stream)));

    // Upsert cursor info before return
    const cursorHash = await sha256(JSON.stringify(cursorPayload));
    await keepCursor(cursorHash, cursorPayload);

    let transactionHistoryResponse: TransactionHistoryResponse = {
      done,
      cursor: cursorHash,
      itemCount: mergedItems.length,
      itemLimit: itemsLimit,
      items: mergedItems,
    };

    const proxyAddresses = (await Promise.all(Object.values(defiSaverProxies))).flat();
    return [transactionHistoryResponse, proxyAddresses];
  }

  function populateDefiSaverProxyProfiles(
    governanceProfiles: { [key: `0x${string}`]: governanceModel.Profile; },
    proxyAddresses: `0x${string}`[]
  ) {
    const profilesWithDefiSaverProxy = Object.assign({}, governanceProfiles);
    for (const proxyAddress of proxyAddresses) {
      const proxyAddressKey = proxyAddress.toLowerCase() as `0x${string}`;
      if (profilesWithDefiSaverProxy[proxyAddressKey] === undefined) {
        profilesWithDefiSaverProxy[proxyAddressKey] = {
          address: proxyAddress,
          image_url: null,
          display_name: `DeFi Saver`,
        };
      }
    }

    // Insert DefiSaver Bot Profile info
    const defiSaverBotAddress = Eth.DefiSaverBotAddresses['ethereum-mainnet'];
    const botAddressKey = defiSaverBotAddress.toLowerCase() as `0x${string}`;
    profilesWithDefiSaverProxy[botAddressKey] = {
      address: defiSaverBotAddress,
      image_url: null,
      display_name: `DeFi Saver`,
    };

    for (const migratorAddress of GetAllMigratorsAddresses()) {
      const migratorAddressKey = migratorAddress.toLowerCase() as `0x${string}`;
      if (profilesWithDefiSaverProxy[migratorAddressKey] === undefined) {
        profilesWithDefiSaverProxy[migratorAddressKey] = {
          address: migratorAddress,
          image_url: null,
          display_name: `Compound V3 Position Migrator`,
        };
      }
    }
    return profilesWithDefiSaverProxy;
    // Insert Compound Migrator Profile info
  }

  // ***************************** END OF HELPER FUNCTIONS *****************************
  // Get all parameters cursor, limit and filters markets, actions, initiated_by
  const cursor = queryParams.get('cursor');
  // Default limit is MAX_ITMES_LIMIT
  const limit = parseInt(queryParams.get('limit') ?? MAX_ITEMS_LIMIT.toString());
  const { values: markets } = filterValuesOf(queryParams, 'markets[]');
  const { values: actions, unknown: unknownAction } = filterValuesOf(queryParams, 'actions[]', Object.values(ActionTypes));
  const { values: initiatedBy, unknown: unknownInitiator } = filterValuesOf(queryParams, 'initiated_by[]', [ 'me', 'other' ]);
  // a value a filter does not take, which would keep no item, is refused by name, as a market is below
  if (unknownAction !== undefined) {
    return new Response(`Invalid action ${unknownAction}`, { status: 400 });
  }
  if (unknownInitiator !== undefined) {
    return new Response(`Invalid initiated by ${unknownInitiator}`, { status: 400 });
  }

  // Max to be MAX_ITEMS_LIMIT items
  const itemsLimit = Math.min(limit, MAX_ITEMS_LIMIT);

  // Parse and validate markets input
  const parsedMarkets = markets.map((market) => {
    const [networkParam, address] = market.split('_');
    return { networkParam, address };
  });

  /*
   * What the request names is checked before the registry is read, as the
   * market routes check theirs: a market on a network this API does not
   * know, or named by what is no address, is refused whatever the registry
   * holds, and so is a market of a testnet, which the registry never imports.
   */
  const namedMarkets: Array<{ network: KnownNetwork.Name, address: Eth.Address }> = [];
  for (const { networkParam, address } of parsedMarkets) {
    const chainId = parseInt(networkParam);

    if (isNaN(chainId)) {
      // If network is a number, it is a network id
      return new Response(`Invalid network id ${networkParam}`, { status: 400 });
    }

    const network = KnownNetwork.lookup({ chainId });
    if (Fallible.isFailure(network)) {
      return new Response(`Invalid network id ${networkParam}`, { status: 400 });
    }
    const networkAlias = KnownNetwork.canonicalNameOf(network);
    // a market of a testnet is refused as the market routes refuse its network
    refuseTestnet(networkAlias);

    if (!Eth.parseAddress(address)) {
      return new Response(`Invalid address ${address}`, { status: 400 });
    }
    namedMarkets.push({ network: networkAlias, address });
  }
  // a cursor of another form than the history hands out names none (CURSOR_ID), and is refused the same way
  if (cursor !== null && !CURSOR_ID.test(cursor)) {
    return new Response('Cursor is invalid', { status: 400 });
  }

  // the one registry version this request resolves its markets against
  const catalog = await registry.load();

  /*
   * The streams this version serves, which a cursor holds a position in
   * whatever `markets[]` keeps, while a page reads only those it can keep an
   * item of (filterCanKeepItemsOf). A market is only addressable when the
   * active version describes it and says its history is served.
   */
  const streamEvents = streamEventsOf(catalog);

  /*
   * A cursor holds a position in each stream it reads: a block and a
   * transaction in the logs of those contracts. The block ends one of the
   * ranges the stream is read in, which are counted from its first block,
   * in a size its network sets. The positions stay true for as long as the
   * same streams are read from the same first blocks in ranges of the same
   * size, so a rollback, a re-import of the same markets, or a new label on
   * one leaves pagination going; what each page says about its items is the
   * version that answered that page, which the headers name. A version that
   * reads other streams, or counts one from another block, as a corrected
   * creation block can, leaves the positions meaning nothing: resumed, the
   * cursor would answer again what it has answered. So does a release that
   * sizes a network's ranges anew, under any version, which is why the
   * streams are compared for a cursor of the version that answers too. The
   * client is told to start over.
   *
   * A cursor issued before the registry names no version, and keeps its
   * positions by network rather than by stream. It is ended as one of
   * another version is, whatever it reads, and the client starts over. So is
   * one kept before its streams named their first blocks and the size of
   * their ranges, by its own version too, so that every cursor that goes on
   * names them.
   *
   * The cursor is judged before the request's markets are resolved against
   * this version: they were resolved against the version that issued it,
   * and a market whose history this version no longer serves is a change of
   * streams like any other. The client is told to start over, not that a
   * market it was paging through is invalid; the page that starts over says
   * that.
   */
  let resumed: CursorPayload | null = null;
  // the version a resumed cursor was issued against, which a 409 names
  let resumedFrom: string | null = null;
  // the account a cursor of this request is for, in lowercase whatever case the request names it in (CursorPayload.account)
  const cursorAccount = accountAddress.toLowerCase();
  if (cursor !== null) {
    const storedPayload = await cursorStore.read<StoredCursor>(cursor);
    if (storedPayload === null) {
      return new Response('Cursor is invalid', { status: 400 });
    }
    // a cursor sent for another account is refused before its version is judged: whatever the version, its positions say nothing of that account's history
    if (storedPayload.account !== undefined && storedPayload.account !== cursorAccount) {
      return new Response('Cursor is for another account', { status: 400 });
    }
    if (typeof storedPayload.registryVersionId !== 'string' || !namesRanges(storedPayload)
      || !readsSameStreams(storedPayload, streamEvents)) {
      throw new ApiError(
        'REGISTRY_VERSION_CHANGED',
        'the markets of the registry changed; restart pagination without a cursor',
        {
          cursorRegistryVersionId: storedPayload.registryVersionId ?? null,
          registryVersionId:       catalog.versionId,
        },
      );
    }
    /*
     * read into the order a new cursor has, which the cursor's id is a digest
     * of; a cursor kept before cursors named their head has its own block
     * stand in for it (Cursor), and one kept before cursors named their
     * account takes the account it is sent for
     */
    const cursors = Object.entries(storedPayload.cursors).map(([ id, { ended, level, stay, itemBlock, head, itemBlockHash, headHash, ...kept } ]): [ string, Cursor ] => [ id, { ...kept, ended: ended === true, level: level ?? 0, stay: stay ?? level ?? 0, itemBlock: itemBlock ?? null, head: head ?? kept.blockNumber, itemBlockHash: itemBlockHash ?? null, headHash: headHash ?? null } ]);
    const { registryVersionId: _issuedAgainst, account: _account, ...stored } = storedPayload;
    resumed = { registryVersionId: catalog.versionId, account: cursorAccount, ...stored, cursors: Object.fromEntries(cursors) };
    resumedFrom = storedPayload.registryVersionId;
  }

  const contractAddresses: string[] = [];
  const networks: string[] = [];
  if (namedMarkets.length > 0) {
    for (const { network: networkAlias, address } of namedMarkets) {
      if (!networks.includes(networkAlias)) networks.push(networkAlias);

      /*
       * A market is filterable only if some stream actually reads it. The
       * capability alone is not enough: a market the version describes
       * without the rewards contract its stream is grouped by has no logs
       * fetched for it, and answering 200 with an empty page would be
       * indistinguishable from a market nobody has used.
       */
      const market = catalog.marketAt(networkAlias, address);
      const stream = market === null ? undefined : streamEvents.find(candidate => (
        candidate.network === networkAlias
          && candidate.marketContractAddresses.includes(market.market.contracts.comet)
      ));
      if (market === null || stream === undefined) {
        return new Response(`Invalid market address ${address}`, { status: 400 });
      }
      contractAddresses.push(address);
      // Push rewards contract address to contractAddresses if it is not already there
      // TODO: contract addresses used in api seems are mixing between with upper case and all lower case ones, should be consistent
      // For now, we use filter and compare both in lower case for comparison
      const rewardsAddress = stream.rewardsContractAddress;
      if (contractAddresses.filter((a) => a.toLowerCase() === rewardsAddress.toLowerCase()).length === 0) {
        contractAddresses.push(rewardsAddress);
      }
    }
  } else {
    // Default to every market the version serves history for
    streamEvents.forEach((m) => {
      if (!networks.includes(m.network)) networks.push(m.network);
      m.marketContractAddresses.forEach((contractAddress) => {
        contractAddresses.push(contractAddress);
      });
      contractAddresses.push(m.rewardsContractAddress);
    });
  }

  if (resumed === null) {
    let profilesByAddress: { [_ in Eth.Address]: governanceModel.Profile } = {};
    // No cursor provided, use provided filters
    // Iterate over all markets and get transaction history items
    // Initializing cursor
    const cursorPayload: CursorPayload = {
      registryVersionId: catalog.versionId,
      account: cursorAccount,
      profilesByAddress,
      filter: {
        markets: markets,
        actions: actions ?? [],
        initiatedBy: initiatedBy ?? [],
        contractAddresses,
        networks
      },
      streamEvents: streamEvents,
      cursors: {},
    };

    // Populate cursor info
    const latestBlocks: {[key: string]: Promise<Eth.Block & { hash?: string }>} = {};
    streamEvents.map((m) => {
      cursorPayload.cursors[streamKeyOf(m)] = {
        network: m.network,
        marketContractAddresses: m.marketContractAddresses,
        rewardsContractAddress: m.rewardsContractAddress,
        transactionHash: '0x0',
        blockNumber: 0,
        ended: false,
        level: 0,
        stay: 0,
        itemBlock: null,
        head: 0,
        itemBlockHash: null,
        headHash: null,
      };
      // one latest block per network the page reads a stream of, however many streams it has, of the provider the head check asks (singleProvider)
      if (filterCanKeepItemsOf(networks, contractAddresses, m)) {
        latestBlocks[m.network] ??= observed(evaluate(pull1({ ethGetBlock: { apiHost, nodeHost, nodeKey, blockReference: 'latest', network: m.network, singleProvider: true } })));
      }
    });

    const [ transactionHistoryResponse, defiSaverProxies ] = await (
      loadTransactionHistoryItems(
        accountAddress,
        cursorPayload,
        itemsLimit,
        latestBlocks
      )
    );
    return new Response(JSON.stringify(
      formatTransactionHistoryResponse(
        transactionHistoryResponse,
        populateDefiSaverProxyProfiles(
          profilesByAddress,
          defiSaverProxies
        )
      )
    ), { status: 200 });
  } else {
    // Validate cursor and match if the provided filters are the same
    if (resumed.filter.markets.length !== markets.length) {
      return new Response('Cursor is having different markets filter', { status: 400 });
    } else {
      for (const m of resumed.filter.markets) {
        if (!markets.includes(m)) {
          return new Response('Cursor is having different markets filter', { status: 400 });
        }
      }
    }

    if (resumed.filter.actions.length !== (actions?.length ?? 0)) {
      return new Response('Cursor is having different actions filter', { status: 400 });
    } else {
      for (const a of resumed.filter.actions) {
        if (!actions?.includes(a)) {
          return new Response('Cursor is having different actions filter', { status: 400 });
        }
      }
    }

    if (resumed.filter.initiatedBy.length !== (initiatedBy?.length ?? 0)) {
      return new Response('Cursor is having different initiated by filter', { status: 400 });
    } else {
      for (const i of resumed.filter.initiatedBy) {
        if (!initiatedBy?.includes(i)) {
          return new Response('Cursor is having different initiated by filter', { status: 400 });
        }
      }
    }

    // every stream of a cursor resumes from its own position
    const [ transactionHistoryResponse, defiSaverProxies ] = await (
      loadTransactionHistoryItems(
        accountAddress,
        resumed,
        itemsLimit,
        {}
      )
    );
    // Manually add DefiSaver to profilesByAddress
    return new Response(JSON.stringify(
      formatTransactionHistoryResponse(
        transactionHistoryResponse,
        populateDefiSaverProxyProfiles(
          resumed.profilesByAddress,
          defiSaverProxies
        )
      )
    ), { status: 200 });
  }
}

export type {
  Context,
  CursorPayload,
  Dependencies,
};

export {
  MAX_LOG_RANGES_PER_PAGE,
  getTransactionHistory,
};
