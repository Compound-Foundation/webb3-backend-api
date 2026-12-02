import * as Eth      from '../../eth-constants.js';
import * as jsonRpc  from '../../json-rpc.js';
import { sha256    } from '../../hash.js';
import { BigFixnum } from '../../bigfixnum.js';

import {
  ItemTypes,
  TransactionHistoryItem,
  RawTransactionHistoryItem,
} from '../../model/transaction-history/item.js';

import {
  EventTypes,
  ActionTypes,
  ActionTypeForEventType,
  TransactionHistoryAction,
  RawTransactionHistoryAction,
} from '../../model/transaction-history/action.js';

import * as Key     from '../../symbolic/key.js';
import * as Redex   from '../../symbolic/redex.js';
import * as Index   from '../../symbolic/index.js';
import * as Compute from '../../symbolic/computation.js';

import * as KnownNetwork from '../../well-known/networks/network.js';

import type * as evm   from '../evm.js';
import type * as comet from '../comet.js';

import type { RegistryLookup } from '../../model/registry-lookup.js';

type EnrichTransactionHistoryItem = Compute.Spec<{
  name: 'enrichTransactionHistoryItem',
  expects: {
    apiHost:        string,
    nodeHost:       string,
    nodeKey:        string,
    network:        KnownNetwork.Name,
    accountAddress: Eth.Address,
    item:           RawTransactionHistoryItem,
    // the one registry version this request resolves markets against
    catalog:        RegistryLookup,
    // set for an item too near the head its pagination started from (isSettled): a reorg can still move its transaction to a block of another time, and its block and the balances at it are asked of the network's top-ranked provider alone, as its range was, its block the one its log names
    unsettled?:     boolean,
  },
  depends: [
    evm.EthGetBlock,
    comet.BalanceOf,
    comet.BorrowBalanceOf,
  ],
  returns: TransactionHistoryItem,
}>;

/*
 * Whether a transaction went through a Bulker: the contract that batches
 * several market operations into one transaction, which is what makes an item
 * a bulk item rather than several unrelated actions.
 *
 * Each market names its current bulker in the registry, so a market added on
 * a new network is recognized without a code change. A market names only the
 * one it uses now, though, and history reaches back past bulker upgrades: a
 * transaction sent through mainnet's first Bulker is still a bulk
 * transaction. The bulkers the constants list are the ones earlier history
 * went through, so they keep counting.
 */
function isBulker(address: Eth.Address | null, network: KnownNetwork.Name, catalog: RegistryLookup) {
  if (address === null) {
    return false;
  }
  const bulker = address.toLowerCase();
  if (catalog.marketsOn(network).some(({ market }) => market.contracts.bulker === bulker)) {
    return true;
  }
  const known = (Eth.wellKnownContractsByNetwork[network] as Record<string, Record<string, unknown>> | undefined)?.['Bulker'];
  return known !== undefined && bulker in known;
}

function isLiquidate(actions: RawTransactionHistoryAction[]) {
  return !!actions.find(({ eventType }) => eventType === EventTypes.AbsorbDebt)
      && !!actions.find(({ eventType }) => eventType === EventTypes.AbsorbCollateral);
}

function onlyDefiSaverActions(actions: RawTransactionHistoryAction[]) {
  return actions.every(({ defiSaverAddress }) => defiSaverAddress !== Eth.NullAddress);
}

function onlyMigratorActions(actions: RawTransactionHistoryAction[]) {
  return actions.every(({ migratorAddress }) => migratorAddress !== Eth.NullAddress);
}

const { implement, pipe1, pipe, value, join } = Compute.Functor<EnrichTransactionHistoryItem>({});

const enrichTransactionHistoryItem = implement({
  /*
   * 7: keyed by what history reads, so a change to a feed or an exception
   * keeps the items; 8: an item is kept only once it settles, and none kept
   * before is read, since one could be in a block near the head that a reorg
   * has since replaced, at the same height, with a block of another time
   */
  version: 8,
  // every item but one too near the head, which is enriched anew on every page that answers it, until it settles; it is no part of the key
  index: Index.Make<EnrichTransactionHistoryItem['expects']>({
    covers:   ()      => true,
    includes: context => context.unsettled !== true,
    project:  point   => point,
  }),
  async key(name, { network, accountAddress, item: { blockHash: _blockHash, ...item }, catalog }) {
    return Key.toKey(name, {
      network,
      accountAddress,
      // the enriched item carries what the version says about the markets of its network that history reads
      registry: catalog.historyKeyFor(network),
      // without the block's hash, which the enriched item does not carry, so a settled item has one key whether its raw item names the hash or comes from a range kept before items named it
      itemHash: await sha256(Key.toKey('', item)),
    });
  },
  compute({ apiHost, nodeHost, nodeKey, network, item: rawItem, catalog, unsettled }, debug) {
    const pin = unsettled === true ? { singleProvider: true as const } : {};
    return pipe1([
      {
        ethGetBlock: {
          apiHost,
          nodeHost,
          nodeKey,
          network,
          blockReference: rawItem.blockNumber,
          showTransactionDetails: true,
          ...pin,
        },
      },
      block => join([
        rawItem.actions.map(rawAction => (
          enrichAction(
            apiHost,
            nodeHost,
            nodeKey,
            rawAction,
            { pipe, value },
            { network, block, catalog, pin }
          )
        )),
        (enrichedActions): TransactionHistoryItem => {
          /*
           * An item near the head names the hash of its block, as its log
           * does: a block of another hash at that height is of another
           * chain, read across a reorg or from a provider whose chain
           * differs near the head, and its time and its transactions are not
           * the item's. The page fails, to be asked again.
           */
          if (unsettled === true && rawItem.blockHash !== undefined && block.hash !== undefined && block.hash !== rawItem.blockHash) {
            const message = `ethGetBlock: block ${rawItem.blockNumber} is ${block.hash}, not ${rawItem.blockHash}, the block of the item's log`;
            debug.error(message, { transaction: rawItem.transactionHash });
            throw new jsonRpc.NotServed(message);
          }
          if (!Eth.Block.hasTransactionDetails(block)) {
            const message = `invariant violated: missing transaction details`;
            debug.error(message, { block });
            throw new Error(message);
          }
          const transaction = block.transactions.find(
            ({ hash }) => hash === rawItem.transactionHash
          );
          if (!transaction) {
            const message = `invariant violated: transaction not found in block`;
            debug.error(message, { block, transaction: rawItem.transactionHash });
            throw new Error(message);
          }
          const actions = enrichedActions.flat();
          const itemType = (
            (actions.length < 2)                  ? ItemTypes.Unit
            : isBulker(transaction.to, network, catalog) ? ItemTypes.Bulk
            : isLiquidate(actions)                ? ItemTypes.Liquidation
            : ItemTypes.Multi
          );
          // If all actions are defi saver actions, then the transaction initiatedBy field will be replaced with the defi saver address
          // If all actions are migrator actions, then the transaction initiatedBy field will be replaced with the migrator address
          const initiatedBy = (
              onlyDefiSaverActions(actions) ? { address: actions[0].defiSaverAddress }
            : onlyMigratorActions(actions)  ? { address: actions[0].migratorAddress  }
            : { address: transaction.from }
          );
          return {
            itemType,
            actions,
            initiatedBy,
            timestamp:       block.timestamp,
            network:         rawItem.network,
            transactionHash: rawItem.transactionHash,
            blockNumber:     rawItem.blockNumber,
          };
        }
      ])
    ]);
  }
});

/*
 * REFACTOR?(jordan): this can be refactored into an independent
 * computation to split complexity and responsibility a little better.
 */
function enrichAction
  (
    apiHost: string,
    nodeHost: string, 
    nodeKey: string,
    rawAction: RawTransactionHistoryAction,
    { pipe, value }: Pick<Redex.Factories<EnrichTransactionHistoryItem['depends']>, 'pipe' | 'value'>,
    { network, block: { number: blockNumber }, catalog, pin }: {
      network:        KnownNetwork.Name,
      block:          Eth.Block,
      catalog:        RegistryLookup,
      // asked of a single provider, for an item near the head
      pin:            { singleProvider?: true },
    }
  )
  : Redex.Redex<EnrichTransactionHistoryItem['depends'], TransactionHistoryAction[]>
{
  const { eventType } = rawAction;
  // Read balanceOf and borrowBalanceOf from the previous block
  // If read the current block the Comet state has already been updated, which is too late.
  if (eventType === EventTypes.Supply || eventType === EventTypes.Withdraw) {
    const resolved = catalog.marketAt(network, rawAction.contract.address);
    if (resolved === null) {
      throw new Error(`invariant violated: Supply or Withdraw from non-Comet contract`);
    }
    const contract = resolved.comet;
    return pipe([
      {
        balanceOf: { apiHost, nodeHost, nodeKey, network, contract, address: rawAction.account.address, blockNumber, ...pin },
        borrowBalanceOf: { apiHost, nodeHost, nodeKey, network, contract, address: rawAction.account.address, blockNumber, ...pin },
      },
      ({ balanceOf: supplyBalance, borrowBalanceOf: borrowBalance }) => {
        const borrowing = borrowBalance.gt(supplyBalance);
        const supplying = supplyBalance.gt(borrowBalance);
        const epsilon   = BigFixnum.from({
          value: 1,
          decimals: contract.base.asset.decimals,
        });
        // if they`re equal, then neither borrowing nor supplying is true
        switch (eventType) {
          case EventTypes.Supply: {
            // if, after a supply, you're not supplying, it was a repay
            if (!supplying)
              return [{ ...rawAction, actionType: ActionTypes.Repay }];
            // otherwise, if you're supplying, part of it may be a repay
            const netRepay = rawAction.amount.sub(supplyBalance);
            // if the netRepay is <= epsilon, it's just a supply
            if (netRepay.lte(epsilon)) {
              return [{ ...rawAction, actionType: ActionTypes.Supply }];
            }
            // but if the netRepay is > epsilon, it's both
            return [
              { ...rawAction, actionType: ActionTypes.Repay,  amount: netRepay      },
              { ...rawAction, actionType: ActionTypes.Supply, amount: supplyBalance },
            ];
          }
          case EventTypes.Withdraw: {
            // if not borrowing after a withdraw, it's just a withdraw
            if (!borrowing) {
              return [{ ...rawAction, actionType: ActionTypes.Withdraw }];
            }
            // otherwise, if you're borrowing, part of it may be withdraw
            const netWithdraw = rawAction.amount.sub(borrowBalance);
            // if the netWithdraw is <= epsilon, it's just a borrow
            if (netWithdraw.lte(epsilon)) {
              return [{ ...rawAction, actionType: ActionTypes.Borrow }];
            }
            // but if the netWithdraw is > epsilon, it's both
            return [
              { ...rawAction, actionType: ActionTypes.Withdraw, amount: netWithdraw   },
              { ...rawAction, actionType: ActionTypes.Borrow,   amount: borrowBalance },
            ];
          }
        }
      }
    ]);
  } else if (eventType === EventTypes.AbsorbDebt) {
    // AbsorbDebt need to spin additional supply as Liquidation refund if after absorb debt user position became supplying
    const resolved = catalog.marketAt(network, rawAction.contract.address);
    if (resolved === null) {
      throw new Error(`invariant violated: AbsorbDebt from non-Comet contract`);
    }
    const contract = resolved.comet;
    return pipe([
      {
        balanceOf: { apiHost, nodeHost, nodeKey, network, contract, address: rawAction.account.address, blockNumber, ...pin },
        borrowBalanceOf: { apiHost, nodeHost, nodeKey, network, contract, address: rawAction.account.address, blockNumber, ...pin },
      },
      ({ balanceOf: supplyBalance, borrowBalanceOf: borrowBalance }) => {
        const supplying = supplyBalance.gt(borrowBalance);
        if (supplying) {
          return [
            { ...rawAction, actionType: ActionTypeForEventType[eventType], amount: rawAction.amount.sub(supplyBalance) }, 
            { ...rawAction, actionType: ActionTypes.Refund, eventType: EventTypes.Supply, amount: supplyBalance }
          ];
        } else {
          return [{ ...rawAction, actionType: ActionTypeForEventType[eventType] }];
        }
      }
    ]);
  } else {
    return value([{ ...rawAction, actionType: ActionTypeForEventType[eventType] }]);
  }
}

export {
  EnrichTransactionHistoryItem,
  enrichTransactionHistoryItem,
  isBulker,
};
