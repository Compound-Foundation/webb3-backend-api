import t from 'tap';

import { enrichTransactionHistoryItem } from '../../../../lib/computations/account/enrich-transaction-history-items.js';

import '../../../../shim/node-self.js';

/*
 * A raw item names the hash of its block, which a history cursor keeps to
 * tell a reorg. The enriched item does not carry it, so the key the item is
 * enriched under leaves it out: a settled item has one key, whether its raw
 * item was read from the node or from a range KV kept before raw items named
 * the hash. An item near the head, whose block a reorg can still replace, is
 * not kept enriched at all.
 */
t.test('the hash of an item\'s block is no part of the key it is enriched under', async t => {
  const catalog = { historyKeyFor: () => 'history-key' } as unknown as Parameters<typeof enrichTransactionHistoryItem.key>[1]['catalog'];
  const item = { network: 'base-mainnet' as const, blockNumber: 7, transactionHash: '0x1111111111111111111111111111111111111111111111111111111111111111', actions: [] };
  const key = (named: typeof item & { blockHash?: string }) => enrichTransactionHistoryItem.key('enrichTransactionHistoryItem', {
    network: 'base-mainnet', accountAddress: '0x2222222222222222222222222222222222222222', item: named, catalog,
  } as unknown as Parameters<typeof enrichTransactionHistoryItem.key>[1]);

  const without = await key(item);
  t.equal(await key({ ...item, blockHash: '0x3333333333333333333333333333333333333333333333333333333333333333' }), without, 'an item that names its block\'s hash has the key it had without it');
  t.not(await key({ ...item, blockNumber: 8 }), without, 'while one in another block has another');
});
