import * as Eth      from '../../eth-constants.js';
import * as Key      from '../../symbolic/key.js';
import * as Compute  from '../../symbolic/computation.js';
import * as Index    from '../../symbolic/index.js';
import * as Fallible from '../../fallible/fallible.js';

import * as KnownNetwork from '../../well-known/networks/network.js';

import type { RegistryComet } from '../../model/comet-registry.js';

import type { PriceError } from '../comet/get-price.js';

import type { SupplyRewardsApr } from './supply-rewards-apr.js';
import type { BorrowRewardsApr } from './borrow-rewards-apr.js';
import type { SupplyRewardsRatePerSecond } from './supply-rewards-rate-per-second.js';
import type { BorrowRewardsRatePerSecond } from './borrow-rewards-rate-per-second.js';

type RewardsSummary = Compute.Spec<{
  name: 'rewardsSummary',
  depends: [
    SupplyRewardsApr,
    BorrowRewardsApr,
    SupplyRewardsRatePerSecond,
    BorrowRewardsRatePerSecond,
  ],
  expects: {
    apiHost: string,
    nodeHost: string,
    nodeKey: string,
    block:    Eth.Block,
    contract: RegistryComet,
    network:  KnownNetwork.Name,
    // the feed the version states for the token the market pays
    rewardsTokenPriceFeed: {
      address:  Eth.Address,
      decimals: number,
    },
  },
  // a price the rates are measured in that reverts leaves nothing to report
  returns: (
    | {
        status: 'success',
        supplyRewardsApr: string,
        borrowRewardsApr: string,
        supplyRewardsRatePerSecond: string,
        borrowRewardsRatePerSecond: string,
      }
    | PriceError
  ),
}>;

const { implement, pipe } = Compute.Functor<RewardsSummary>({});
const rewardsSummary = implement({
  /*
   * 6: a side whose principal is at baseMinForRewards has its rate
   * (rewards-apr.ts). 5: where the feed the registry version names reverts,
   * its APRs read the base price from the one the Comet names.
   */
  version: 6,
  /*
   * Since RewardsSummary['expects'] is just MarketDaySummary['expects']
   * but with an added rewardsTokenPriceFeed address, we can also reuse
   * the MarketDaySummary index logic for deterministically selecting one
   * block to compute for each day.
   */
  index: Index.HourlyBlockIndex,
  /*
   * Key the computation by just block number, omit the timestamp.
   * TODO(jordan): attach a `key()` function to Eth.Block.
   */
  key(name, { block, ...context }) {
    return Key.toKey(name, { block: block.number, ...context });
  },
  compute(context) {
    /*
     * Project the input context onto the nearest indexed point, then
     * compute the rewards summary at that block. This ensures that a
     * rewards summary always computes the same block for the same day.
     */
    const { apiHost, nodeHost, nodeKey, contract, network, block, rewardsTokenPriceFeed } = (
      Fallible.must(this.index.project(context))
    );
    return pipe([
      {
        supplyRewardsApr: { apiHost, nodeHost, nodeKey, blockNumber: block.number, contract, network, rewardsTokenPriceFeed },
        borrowRewardsApr: { apiHost, nodeHost, nodeKey, blockNumber: block.number, contract, network, rewardsTokenPriceFeed },
        supplyRewardsRatePerSecond: { apiHost, nodeHost, nodeKey, blockNumber: block.number, contract, network },
        borrowRewardsRatePerSecond: { apiHost, nodeHost, nodeKey, blockNumber: block.number, contract, network },
      },
      ({
        supplyRewardsApr,
        borrowRewardsApr,
        supplyRewardsRatePerSecond,
        borrowRewardsRatePerSecond,
      }): RewardsSummary['returns'] => {
        if (supplyRewardsApr.status === 'error') {
          return supplyRewardsApr;
        }
        if (borrowRewardsApr.status === 'error') {
          return borrowRewardsApr;
        }
        return {
          status: 'success',
          supplyRewardsApr: supplyRewardsApr.apr.toString(),
          borrowRewardsApr: borrowRewardsApr.apr.toString(),
          supplyRewardsRatePerSecond: supplyRewardsRatePerSecond.toString(),
          borrowRewardsRatePerSecond: borrowRewardsRatePerSecond.toString(),
        };
      },
    ]);
  },
});

export {
  RewardsSummary,
  rewardsSummary,
};
