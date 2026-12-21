import t from 'tap';

import * as Eth from '../../../lib/eth-constants.js';
import * as Fallible from '../../../lib/fallible/fallible.js';

import type { MarketV1, NetworkV1, PriceExceptionV1, RegistrySnapshotV1 } from '../../../lib/model/comet-registry.js';
import type { RawTransactionHistoryItem } from '../../../lib/model/transaction-history/item.js';

import { BigFixnum } from '../../../lib/bigfixnum.js';
import { BigNumber } from '../../../lib/bignumber.js';
import { enrichTransactionHistoryItem, isBulker } from '../../../lib/computations/account/enrich-transaction-history-items.js';
import { rawTransactionHistoryItems, tokenSymbol } from '../../../lib/computations/account/raw-transaction-history-items.js';
import { accountRewards } from '../../../lib/computations/account/account-rewards.js';
import { baseAssetLabel, marketRewards } from '../../../lib/computations/market/market-rewards.js';
import { convertsRewardPriceToUsd, usdBasePriceFeedFor } from '../../../lib/computations/rewards/base-price-feed.js';
import type * as account from '../../../lib/computations/account.js';
import type * as comet from '../../../lib/computations/comet.js';
import type * as market from '../../../lib/computations/market.js';
import type * as rewards from '../../../lib/computations/rewards.js';
import { lookupInWellKnown, withRegistryContracts } from '../../../lib/well-known/contracts/utils.js';
import { Comet, ContractTypeTag, ERC20, PriceFeed, TokenLike } from '../../../lib/well-known/contracts/types.js';
import * as KnownNetwork from '../../../lib/well-known/networks/network.js';
import * as Constant from '../../../lib/constants.js';
import * as Compute from '../../../lib/symbolic/computation.js';
import * as Evaluator from '../../../lib/symbolic/evaluator.js';
import { MemoryCache } from '../../../lib/symbolic/cache.js';
import * as evm from '../../../lib/computations/evm.js';
import * as governance from '../../../lib/computations/governance.js';

import { catalogOf } from '../../../src/registry/catalog.js';
import type { Catalog } from '../../../src/registry/catalog.js';
import { describeRegistryTargets, knownGovernanceContracts } from '../../../src/governance-handlers/proposals.js';
import { getProposalVoteReceipts, type VoteReceiptsResponseData } from '../../../src/governance-handlers/proposal-vote-receipts.js';
import { describeContractCallForHumans, contractForLocation } from '../../../lib/well-known/contracts/utils.js';
import { setConfigurationFunctionArgTypes } from '../../../lib/well-known/signatures.js';
import { defaultAbiCoder } from '@ethersproject/abi';
import { rewardGroups, rewardsInclusion, rewardsSummary } from '../../../src/account-handlers/rewards.js';
import type { MarketRouteData } from '../../../src/router.js';
import { streamEventsOf, streamKeyOf } from '../../../src/transaction-history-handler/cursor.js';

import { consoleLines } from '../../util/console.js';
import { evaluatorOver, stub } from '../../util/evaluator.js';
import { fixtureCatalog, loadRegistrySnapshotFixture } from '../../util/registry-fixture.js';
import { fakeNode } from '../../util/fake-node.js';

import '../../../shim/node-self.js';

/*
 * What the backend consumers now read out of one registry version instead of
 * out of the static constants: which markets to enumerate, which streams to
 * read, which feed a reward APR is measured against, and what a proposal
 * target is called.
 */
const snapshot = loadRegistrySnapshotFixture();
const catalog  = fixtureCatalog();

const MAINNET = 'ethereum-mainnet' as const;
const SCROLL  = 'scroll-mainnet' as const;
const USDC    = '0xc3d688b66703497daa19211eedff47f25384cdc3';
const WETH    = '0xa17581a9e3356d9a858b789d68b4d866e593ae94';
const USDT    = '0x3afdc9bca9213a35503b077a6072f3d0d5ab0840';
const WBTC    = '0xe85dc543813b8c2cfeaac371517b925a166a9293';

function withMarket(key: string, change: (market: MarketV1) => MarketV1): RegistrySnapshotV1 {
  return {
    ...snapshot,
    networks: snapshot.networks.map(network => ({
      ...network,
      markets: network.markets.map(market => market.deploymentKey === key ? change(market) : market),
    })),
  };
}

/*
 * One Sleuth query reads the reward configs of every market it is handed from
 * a single CometRewards. Batching markets that do not share one would read
 * each market's configuration from the wrong contract and quietly report zero
 * rewards, so the grouping is what keeps that query correct.
 */
t.test('account rewards are grouped by the rewards contract that holds them', async t => {
  const groups = rewardGroups(catalog, [ MAINNET, SCROLL ]);

  t.equal(groups.length, 1, 'the fixture has one rewards contract with claimable markets');
  t.equal(groups[0]!.network, MAINNET, 'scroll states that account rewards are not claimable');
  t.equal(groups[0]!.contracts.length, 4, 'and every mainnet market of the fixture is in one group');

  for (const group of groups) {
    const rewards = new Set(group.contracts.map(comet => comet.rewards?.contract.address.toLowerCase()));
    t.equal(rewards.size, 1, 'each group reads from exactly one CometRewards');
  }

  const split = catalogOf(withMarket('weth', market => ({
    ...market,
    contracts: { ...market.contracts, rewards: '0x2222222222222222222222222222222222222222' },
  })));
  const groupsOf = rewardGroups(split, [ MAINNET ]);
  t.equal(groupsOf.length, 2, 'a market with its own rewards contract is queried on its own');
  t.same(groupsOf.map(group => group.contracts.length).sort(), [ 1, 3 ]);

  const none = rewardGroups(catalogOf(withMarket('usdc', market => ({
    ...market,
    capabilities: { ...market.capabilities, accountRewards: false },
  }))), [ MAINNET ]);
  t.equal(none[0]!.contracts.length, 3, 'a market whose account rewards are off is left out');
});

/*
 * The rewards contract says, at the latest block, which token it pays for a
 * market; what an account is owed is read, scaled, priced and labelled as the
 * token the version describes. They are read only where the two are one.
 */
t.test('an account\'s rewards are read only in the token the version describes', async t => {
  const usdc  = catalog.marketAt(MAINNET, USDC)!.comet;
  const COMP  = '0xc00e94Cb662C3520282E6f5717214004A7f26888';
  const OTHER = '0x2222222222222222222222222222222222222222';

  t.equal(rewardsInclusion(usdc, Eth.NullAddress), 'none', 'a market the contract pays nothing for is left out');
  t.equal(rewardsInclusion(usdc, COMP as never), 'read', 'one that pays the token the version describes is read');

  const warnings = consoleLines(t, [ 'warn' ]);
  const mismatch = rewardsInclusion(usdc, OTHER as never);
  rewardsInclusion(usdc, OTHER as never);
  t.same(mismatch, {
    chainId: 1,
    comet:   { address: usdc.address },
    status:  'error',
    message: `the rewards contract pays ${OTHER}, not the COMP the registry version describes`,
  }, 'one that pays another token is answered as a market whose rewards cannot be valued');
  t.equal(warnings.length, 1, 'and named in the log once a minute, however often it is asked for');
  t.match(warnings[0], /^reward token differs from the registry: 0xc3d688B66703497DAA19211EEdff47f25384cdc3 on ethereum-mainnet pays 0x2{40}/);
});

/*
 * The route over every market of the fixture's one rewards contract: a market
 * the contract pays nothing for is left out, one it pays the described token
 * for is read, and one it pays another token for is answered as an error.
 */
t.test('the account rewards route reconciles each market\'s reward token with the version', async t => {
  const OTHER = '0x2222222222222222222222222222222222222222';
  const COMP  = '0xc00e94Cb662C3520282E6f5717214004A7f26888';
  const paid: Record<string, string> = { [USDC]: COMP, [WETH]: OTHER, [USDT]: Eth.NullAddress, [WBTC]: COMP };
  const read: string[] = [];
  const evaluator = evaluatorOver({
    ethGetBlock:            stub(() => ({ number: 23_500_000, timestamp: 1_790_000_000 })),
    // every other market of the fixture, Base's, is paid nothing here
    getRewardConfigsSleuth: stub(({ cometMarkets }) => cometMarkets.map((comet: any) => ({
      cometAddress: comet.address,
      rewardConfig: { rewardToken: paid[comet.address.toLowerCase()] ?? Eth.NullAddress, rescaleFactor: 1, shouldUpscale: true },
    }))),
    accountRewards:         stub(({ contract }) => {
      read.push(contract.address.toLowerCase());
      const amount = BigFixnum.from({ value: 1 });
      return { status: 'success', chainId: 1, comet: { address: contract.address }, amountOwed: amount, walletBalance: amount, supplyBalance: amount, borrowBalance: amount };
    }),
  });

  t.capture(console, 'warn');
  const answer = await (await rewardsSummary(
    { apiHost: '', nodeHost: '', nodeKey: '', account: '0x1111111111111111111111111111111111111111', catalog },
    { evaluator } as never,
  )).json() as Array<{ comet: { address: string }, status: string, message?: string }>;

  t.same(read.sort(), [ USDC, WBTC ].sort(), 'the amounts of the markets paying the token the version describes are read');
  t.same(answer.map(entry => [ entry.comet.address.toLowerCase(), entry.status ]).sort(), [
    [ USDC, 'success' ], [ WBTC, 'success' ], [ WETH, 'error' ],
  ].sort(), 'the market paying another token is an error, and the one paying nothing is left out');
  t.match(answer.find(entry => entry.status === 'error'), { chain_id: 1, message: /pays 0x2{40}, not the COMP/ },
    'in the envelope of a market whose rewards cannot be valued, naming the token it pays');
});

t.test('transaction history streams are the markets the version serves history for', async t => {
  const streams = streamEventsOf(catalog);

  t.equal(streams.length, 1, 'the fixture serves history for one group of markets');
  t.equal(streams[0]!.network, MAINNET);
  t.same(streams[0]!.marketContractAddresses.sort(), [ USDC, WETH, USDT ].sort(),
    'only the markets whose transaction history the version serves: not wbtc');
  t.equal(streams[0]!.rewardsContractAddress, '0x1b0e765f6224c21223aea2af16c1c46e38885a40');

  const enabled = streamEventsOf(catalogOf(withMarket('wbtc', market => ({
    ...market,
    capabilities: { ...market.capabilities, transactionHistory: true },
  }))));
  t.equal(enabled[0]!.marketContractAddresses.length, 4,
    'enabling a market in the version makes its history reachable, with no code change');
  t.ok(enabled[0]!.marketContractAddresses.includes(WBTC));

  const separate = streamEventsOf(catalogOf(withMarket('weth', market => ({
    ...market,
    contracts: { ...market.contracts, rewards: '0x2222222222222222222222222222222222222222' },
  }))));
  t.equal(separate.length, 2, 'markets with different rewards contracts are read as separate streams');
  t.equal(new Set(separate.map(streamKeyOf)).size, 2, 'and are keyed apart');
});

/*
 * A rewards APR is a ratio, so the reward price and the market value have to
 * be measured in the same unit. The registry states both units; these four
 * markets used to be listed by name in each APR computation.
 */
t.test('the base price feed of a rewards APR follows the unit of the reward feed', async t => {
  const usdc = catalog.marketAt(MAINNET, USDC)!.comet;
  const weth = catalog.marketAt(MAINNET, WETH)!.comet;
  const wbtc = catalog.marketAt(MAINNET, WBTC)!.comet;

  t.equal(usdBasePriceFeedFor(usdc), null, 'a USD-quoted market needs no conversion');
  t.equal(usdBasePriceFeedFor(weth), null, 'nor does one whose reward feed is quoted in its base asset');
  // which feed that is, the APR's own test reads (rewards-apr.test.ts)
  t.not(usdBasePriceFeedFor(wbtc), null, 'a USD reward feed against a base-quoted market converts through the USD feed');
});

/*
 * The rewards of a market name its base asset as the review does. On chain,
 * Tether's USDT now calls itself USD₮0 and bridged USDC plain USDC, which
 * would give two markets of one network the same label on the rewards page.
 */
t.test('the rewards of a market name its base asset as the review does', async t => {
  const renamed = catalogOf(withMarket('usdt', market => ({
    ...market,
    baseAsset: { ...market.baseAsset, token: { ...market.baseAsset.token, symbol: 'USD₮0', name: 'USD₮0' } },
  }))).marketAt(MAINNET, USDT)!.comet;

  t.equal(renamed.base.asset.symbol, 'USD₮0', 'the token carries its on-chain symbol');
  t.same(baseAssetLabel(renamed), { symbol: 'USDT', description: 'Tether' },
    'the rewards carry the market\'s reviewed name and the base asset\'s reviewed name');
});

/*
 * An account's rewards are cached for five minutes of blocks, and carry the
 * labels of each market's rewards. A version that only relabels a market
 * keeps every computation that reads no label; the rewards of an account
 * answered after it is activated carry its labels, not the ones cached a
 * moment before, whose market digest is the same.
 */
t.test('the rewards of an account carry the labels of the version that answers', async t => {
  const relabelled = catalogOf({
    ...withMarket('usdc', market => ({
      ...market,
      displayName: 'USDC (main)',
      baseAsset:   { ...market.baseAsset, displayName: 'Circle USD' },
    })),
    registryVersion: { ...snapshot.registryVersion, id: '00000000-0000-4000-8000-0000000000cc', checksum: 'c'.repeat(64) },
  });
  t.equal(relabelled.marketAt(MAINNET, USDC)!.comet.key(), catalog.marketAt(MAINNET, USDC)!.comet.key(),
    'the relabelled market keeps its digest');

  // one cache for both versions, as KV is one for every request
  const cache = new MemoryCache({}, [ BigNumber.JsonReviver, BigFixnum.JsonReviver ]);
  const stub  = (value: unknown) => Compute.Functor<any>({}).implement({ version: 0, compute: () => value });
  const rate  = { status: 'success' as const, apr: BigFixnum.from({ value: 0 }) };
  const rewardsOf = async (version: Catalog) => {
    const { evaluate, pull1 } = Evaluator.instantiate<any>({
      accountRewards,
      marketRewards,
      baseBorrowMin:    stub(BigFixnum.from({ value: 100 })),
      supplyRewardsApr: stub(rate),
      borrowRewardsApr: stub(rate),
      getPrice:         stub({ status: 'success', price: BigFixnum.from({ value: 50 }) }),
      balanceOf:        stub(BigFixnum.from({ value: 1 })),
      borrowBalanceOf:  stub(BigFixnum.from({ value: 0 })),
      erc20Balance:     stub(BigFixnum.from({ value: 0 })),
      getRewardOwed:    stub(BigFixnum.from({ value: 2 })),
    }, { cache });
    // the latest block, as the route projects it
    const origin = {
      apiHost: '', nodeHost: '', nodeKey: '', network: MAINNET, contract: version.marketAt(MAINNET, USDC)!.comet,
      account: '0x1111111111111111111111111111111111111111' as const, block: { number: 23_000_000, timestamp: 1_760_000_000 },
    };
    return evaluate(pull1({ accountRewards: Fallible.must(accountRewards.index.project(origin)) }));
  };

  t.match(await rewardsOf(catalog), { status: 'success', baseAsset: { symbol: 'USDC', description: 'USD Coin' } },
    'an account\'s rewards name a market as its version does');
  t.match(await rewardsOf(relabelled), { status: 'success', baseAsset: { symbol: 'USDC (main)', description: 'Circle USD' } },
    'and as the version that relabels it does, once it is active, at the same block');
});

/*
 * The computations take one kind of market: a Comet the request's catalog
 * materialized, whose description they read for its units, its labels, its
 * reward feed and the exceptions of its network. A Comet as the constants
 * type one has none of that to read, and the compiler refuses it: to every
 * computation that reads the description, to every one that hands its
 * market to one that does, and to the market routes, which hand them theirs.
 * Each refusal below is a type error the build expects, so loosening one of
 * those types, or the type the constants' `Comet` key gives a Comet, fails
 * the build, not a request.
 */
t.test('a computation takes only a Comet the registry materialized', async t => {
  const usdc = catalog.marketAt(MAINNET, USDC)!.comet;
  t.equal(usdc.registry.market.deploymentKey, 'usdc', 'a Comet of the catalog carries the description of its market');
  t.equal(usdc.registry.versionId, catalog.versionId, 'as the version it was materialized from describes it');

  // what a computation takes as its market, and what a function of a market takes
  const marketOf   = <Spec extends { expects: { contract: unknown } }>(contract: Spec['expects']['contract']) => contract;
  const argumentOf = <Fn extends (contract: never) => unknown>(contract: Parameters<Fn>[0]) => contract;
  const routedTo   = (contract: MarketRouteData['contract']) => contract;

  const taken = [
    marketOf<comet.AssetPrice>(usdc),
    marketOf<comet.BasePrice>(usdc),
    marketOf<comet.BaseUsdPrice>(usdc),
    marketOf<comet.CometBasePrice>(usdc),
    marketOf<market.Collaterals>(usdc),
    marketOf<market.MarketSummary>(usdc),
    marketOf<market.MarketDaySummary>(usdc),
    marketOf<market.MarketMinutelySummary>(usdc),
    marketOf<market.MarketLatestSummary>(usdc),
    marketOf<market.HistoricalMarketDaySummaries>(usdc),
    marketOf<market.MarketRewards>(usdc),
    marketOf<rewards.SupplyRewardsApr>(usdc),
    marketOf<rewards.BorrowRewardsApr>(usdc),
    marketOf<rewards.RewardsSummary>(usdc),
    marketOf<account.AccountRewards>(usdc),
    argumentOf<typeof usdBasePriceFeedFor>(usdc),
    argumentOf<typeof convertsRewardPriceToUsd>(usdc),
    argumentOf<typeof baseAssetLabel>(usdc),
    routedTo(usdc),
  ];
  t.ok(taken.every(contract => contract === usdc), 'every one of them takes a Comet of the catalog');

  /*
   * The same market as a Comet of the constants: of the type their `Comet` key
   * gives one, and without a description. No mainnet's constants hold a Comet
   * any more, and the testnets' leave with their files, so the test makes its
   * own; the refusals hold for as long as the key types what it holds.
   */
  type ConstantComet = NonNullable<(typeof Eth.wellKnownContractsByNetwork)[typeof MAINNET]['Comet']>[string];
  const constant: ConstantComet = Comet({
    network: MAINNET,
    address: usdc.address,
    aliases: [ 'cUSDCv3' ] as const,
    block:   usdc.creation.block,
    base:    usdc.base,
    rewards: usdc.rewards!,
  });
  // @ts-expect-error the price of a collateral is read at the scale the version states
  marketOf<comet.AssetPrice>(constant);
  // @ts-expect-error the base price through the feed the version names
  marketOf<comet.BasePrice>(constant);
  // @ts-expect-error and its USD price through the feed the version's quote calls for
  marketOf<comet.BaseUsdPrice>(constant);
  // @ts-expect-error and through the feed the Comet names for it, at the scale its version states
  marketOf<comet.CometBasePrice>(constant);
  // @ts-expect-error and every collateral of a market is the version's, priced as it says
  marketOf<market.Collaterals>(constant);
  // @ts-expect-error so a market summary prices with its version
  marketOf<market.MarketSummary>(constant);
  // @ts-expect-error and so do the summaries made of it
  marketOf<market.MarketDaySummary>(constant);
  // @ts-expect-error
  marketOf<market.MarketMinutelySummary>(constant);
  // @ts-expect-error and the summary of the latest block reports it so
  marketOf<market.MarketLatestSummary>(constant);
  // @ts-expect-error
  marketOf<market.HistoricalMarketDaySummaries>(constant);
  // @ts-expect-error the rewards of a market are labelled and priced as its version says
  marketOf<market.MarketRewards>(constant);
  // @ts-expect-error and an account's rewards are those rewards
  marketOf<account.AccountRewards>(constant);
  // @ts-expect-error a rewards APR is measured in the unit the version states
  marketOf<rewards.SupplyRewardsApr>(constant);
  // @ts-expect-error
  marketOf<rewards.BorrowRewardsApr>(constant);
  // @ts-expect-error and the rewards summary is made of them
  marketOf<rewards.RewardsSummary>(constant);
  // @ts-expect-error
  argumentOf<typeof usdBasePriceFeedFor>(constant);
  // @ts-expect-error
  argumentOf<typeof convertsRewardPriceToUsd>(constant);
  // @ts-expect-error
  argumentOf<typeof baseAssetLabel>(constant);
  // @ts-expect-error and a market route is handed nothing else
  routedTo(constant);
});

/*
 * A market the version gives no reward feed has nothing to value its rewards
 * in, and its reward feed in the catalog is a placeholder at the zero address.
 * The rewards of such a market read only what they can, and report no rate,
 * rather than reading the placeholder and failing every market of the request.
 */
t.test('the rewards of a market without a reward feed are read without one', async t => {
  const scroll = snapshot.networks.find(network => network.chainId === 534352)!.markets[0]!;
  t.equal(scroll.rewardAsset?.priceFeed ?? null, null, 'the fixture\'s Scroll market has no reward feed');
  const comet = catalog.marketAt(SCROLL, scroll.contracts.comet!)!.comet;

  const outcome = await marketRewards.compute({
    apiHost: '', nodeHost: '', nodeKey: '', contract: comet, network: SCROLL,
    block: { number: 3_500_000, timestamp: 1_700_000_000 } as never,
  } as never, undefined as never, 'marketRewards') as unknown as [ boolean, { body: [ Array<[ string, unknown ]>, (resolved: unknown) => any ] } ];
  t.equal(outcome[0], true, 'the computation resolves');
  const redex = outcome[1];

  const [ dependencies, summarize ] = redex.body;
  t.same(dependencies.map(([ name ]) => name), [ 'baseBorrowMin' ],
    'only the minimum borrow is read; no rewards APR, and no price from the placeholder');

  const summary = summarize([ [ 'baseBorrowMin', BigFixnum.from({ value: 100 }) ] ]);
  t.same(
    { earn: summary.earnRewardsApr, borrow: summary.borrowRewardsApr, price: summary.rewardAsset.price },
    { earn: '0', borrow: '0', price: '0.0' },
    'and the market reports no reward rate',
  );
});

/*
 * History reaches back past bulker upgrades. A market names the bulker it
 * uses now; a transaction sent through the one it used before is still a bulk
 * transaction.
 */
t.test('a bulker is recognized whether the market uses it now or used it before', async t => {
  const current = snapshot.networks.find(network => network.chainId === 1)!.markets
    .find(market => market.deploymentKey === 'usdc')!.contracts.bulker!;

  t.ok(isBulker(current, MAINNET, catalog), 'the bulker the market names');
  t.ok(isBulker('0x74a81F84268744a40FEBc48f8b812a1f188D80C3', MAINNET, catalog),
    'mainnet\'s first Bulker, which no market names any more, in any case');
  t.notOk(isBulker('0x1111111111111111111111111111111111111111', MAINNET, catalog), 'and nothing else');
  t.notOk(isBulker(null, MAINNET, catalog), 'a transaction with no recipient is not bulk');
});

/*
 * History names a token as the website does where the network renames it —
 * bridged USDC calls itself USDC on chain — but a token the website offers as
 * the chain's own token, WETH as ETH, is still what the transaction moved.
 */
t.test('history names a token by the name its network renames it to', async t => {
  const usdt = snapshot.networks.find(network => network.chainId === 1)!.markets
    .find(market => market.deploymentKey === 'usdt')!;
  const renamed = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      presentation: {
        ...network.presentation,
        assetDisplayOverrides: [ ...network.presentation.assetDisplayOverrides, {
          tokenAddress:   usdt.baseAsset.token.address,
          displayAddress: usdt.baseAsset.token.address,
          symbol:         'USDT0',
          name:           'Tether',
        } ],
      },
    }),
  });
  const WETH_TOKEN = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

  t.equal(tokenSymbol(renamed, MAINNET, usdt.baseAsset.token.address), 'USDT0', 'a renamed token by its new name');
  t.equal(tokenSymbol(renamed, MAINNET, USDT), 'USDT0', 'also where the event names it by its market');
  t.equal(tokenSymbol(renamed, MAINNET, WETH_TOKEN), 'WETH', 'a token offered as the native one keeps its own');
  t.equal(tokenSymbol(catalog, MAINNET, usdt.baseAsset.token.address), 'USDT', 'and without a rename, the token\'s own');
  t.equal(tokenSymbol(catalog, MAINNET, '0x1111111111111111111111111111111111111111'), '', 'an unknown token has none');
});

/*
 * The API wrote addresses out checksummed before the registry, and a client
 * comparing against them must keep matching. The registry stores them
 * lowercased, which is what every lookup keeps comparing.
 */
t.test('a materialized market carries checksummed addresses and is found by any case', async t => {
  const usdc = catalog.marketAt(MAINNET, USDC)!.comet;

  t.equal(usdc.address, '0xc3d688B66703497DAA19211EEdff47f25384cdc3', 'the Comet');
  t.equal(usdc.base.asset.address, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'its base token');
  t.match(usdc.base.priceFeed.address, /[A-F]/, 'and its feeds carry the checksum too');
  t.equal(catalog.marketAt(MAINNET, '0xC3D688B66703497DAA19211EEDFF47F25384CDC3' as never)?.comet, usdc,
    'a lookup does not care about case');
  t.match(usdc.key(), /^0xc3d688b66703497daa19211eedff47f25384cdc3@/, 'and the cache key keeps the stored form');
});

t.test('a materialized market keys its cached computations by its content', async t => {
  const usdc   = catalog.marketAt(MAINNET, USDC)!.comet;
  const digest = usdc.registry.digest;

  t.equal(usdc.key(), `${USDC}@${digest}`, 'the cache key is the address and the market digest');

  const reimported = catalogOf({
    ...snapshot,
    registryVersion: { ...snapshot.registryVersion, id: '00000000-0000-4000-8000-0000000000ff' },
  });
  t.equal(reimported.marketAt(MAINNET, USDC)!.comet.key(), usdc.key(),
    'a new version of the same market keeps every computation cached for it');

  const changed = catalogOf(withMarket('usdc', market => ({
    ...market,
    baseAsset: { ...market.baseAsset, priceFeed: { address: '0x3333333333333333333333333333333333333333', decimals: 8 } },
  })));
  t.not(changed.marketAt(MAINNET, USDC)!.comet.key(), usdc.key(),
    'while a changed feed retires them');

  /*
   * How the website lists a market is read by no computation, and daily
   * summaries reach back years: relabelling one must not throw them away.
   */
  const relisted = catalogOf(withMarket('usdc', market => ({
    ...market,
    displayName:     'USDC (main)',
    slug:            'usdc-main',
    isInstitutional: true,
    contractName:    'cUSDCv3-renamed',
    baseAsset:       { ...market.baseAsset, displayName: 'Circle USD' },
  })));
  t.equal(relisted.marketAt(MAINNET, USDC)!.comet.key(), usdc.key(), 'relabelling a market keeps its cached work');

  /*
   * Nor are the routes that serve a market, or why an exception was added and
   * until when it applies, read by any computation. What an exception does to
   * a price is, on whichever feed of the network a Comet reads at a block.
   */
  const recapped = catalogOf(withMarket('usdc', market => ({
    ...market,
    capabilities: { rewards: false, accountRewards: false, transactionHistory: false },
  })));
  t.equal(recapped.marketAt(MAINNET, USDC)!.comet.key(), usdc.key(), 'turning its capabilities off keeps its cached work');

  const excepted = (change: (exception: PriceExceptionV1) => PriceExceptionV1) => catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      priceExceptions: network.priceExceptions.map(change),
    }),
  }).marketAt(MAINNET, USDC)!.comet.key();
  t.equal(excepted(exception => ({ ...exception, provenance: 'reworded' })), usdc.key(),
    'and so does rewording why an exception was added');
  t.equal(excepted(exception => ({ ...exception, expiresAt: '2999-01-01T00:00:00.000Z' })), usdc.key(),
    'or giving it an expiry that has not passed');
  t.not(excepted(exception => exception.kind !== 'fixed_price' ? exception : { ...exception, price: { ...exception.price, value: '1' } }),
    usdc.key(), 'while the price an exception states retires it');
});

/*
 * History reads one network's markets and tokens, so its cache key is that
 * network's, not the whole version's: a change on another network, or to how
 * a market is listed, keeps every page computed so far.
 */
t.test('history is keyed by what its network says, not by the whole version', async t => {
  const onBase = catalogOf({
    ...snapshot,
    // a version whose content differs has another checksum
    registryVersion: { ...snapshot.registryVersion, checksum: 'f'.repeat(64) },
    networks: snapshot.networks.map(network => network.chainId !== 8453 ? network : {
      ...network,
      markets: network.markets.map(market => ({ ...market, creationBlock: market.creationBlock + 1 })),
    }),
  });
  t.not(onBase.key(), catalog.key(), 'the version as a whole changed');
  t.equal(onBase.historyKeyFor(MAINNET), catalog.historyKeyFor(MAINNET), 'but mainnet history keeps its key');
  t.not(onBase.historyKeyFor('base-mainnet'), catalog.historyKeyFor('base-mainnet'), 'and base history does not');

  const renamed = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      presentation: {
        ...network.presentation,
        assetDisplayOverrides: network.presentation.assetDisplayOverrides.map(override => (
          override.symbol === 'wstETH' ? { ...override, symbol: 'wstETH2' } : override
        )),
      },
    }),
  });
  t.not(renamed.historyKeyFor(MAINNET), catalog.historyKeyFor(MAINNET), 'a token the network renames is a change to its history');
});

/*
 * History reads the tokens an event names, the names the network renames
 * them to, and each market's contracts and creation block: nothing else a
 * version says about a market reaches an item. So a new feed, an exception or
 * a capability keeps every page computed so far — the raw items name their
 * contracts by address — while a symbol or a scale an amount is read at does
 * not.
 */
t.test('history is keyed by what it reads of a market, not by everything the market says', async t => {
  const onMainnet = (change: (market: MarketV1) => MarketV1, network: (network: NetworkV1) => NetworkV1 = same => same) => catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(entry => entry.chainId !== 1 ? entry : network({
      ...entry,
      markets: entry.markets.map(change),
    })),
  });
  const usdcOnly = (change: (market: MarketV1) => MarketV1) => onMainnet(market => market.deploymentKey === 'usdc' ? change(market) : market);

  const refed     = usdcOnly(market => ({
    ...market,
    baseAsset: { ...market.baseAsset, priceFeed: { address: '0x3333333333333333333333333333333333333333', decimals: 8 } },
  }));
  const excepted  = onMainnet(market => market, network => ({
    ...network,
    priceExceptions: network.priceExceptions.map(exception => ({ ...exception, provenance: 'reworded' })),
  }));
  const recapped  = onMainnet(market => ({ ...market, capabilities: { ...market.capabilities, rewards: !market.capabilities.rewards } }));
  const relisted  = usdcOnly(market => ({ ...market, status: 'deprecated', displayName: 'USDC (old)' }));
  for (const [ changed, what ] of [
    [ refed, 'a feed' ], [ excepted, 'an exception' ], [ recapped, 'a capability' ], [ relisted, 'a status or a label' ],
  ] as const) {
    t.equal(changed.historyKeyFor(MAINNET), catalog.historyKeyFor(MAINNET), `changing ${what} keeps mainnet history`);
  }

  const resymboled = usdcOnly(market => ({
    ...market,
    baseAsset: { ...market.baseAsset, token: { ...market.baseAsset.token, symbol: 'USDC2' } },
  }));
  const rescaled = usdcOnly(market => ({
    ...market,
    collateralAssets: market.collateralAssets.map((asset, index) => index !== 0 ? asset : {
      ...asset,
      token: { ...asset.token, decimals: asset.token.decimals + 1 },
    }),
  }));
  const rebulked = usdcOnly(market => ({
    ...market,
    contracts: { ...market.contracts, bulker: '0x4444444444444444444444444444444444444444' },
  }));
  for (const [ changed, what ] of [
    [ resymboled, 'a token symbol' ], [ rescaled, 'a token scale' ], [ rebulked, 'a bulker' ],
  ] as const) {
    t.not(changed.historyKeyFor(MAINNET), catalog.historyKeyFor(MAINNET), `while changing ${what} is new history`);
  }

  const account = '0x1111111111111111111111111111111111111111';
  const rawKey  = async (lookup: Catalog) => {
    const usdc = lookup.marketAt(MAINNET, USDC)!.comet;
    return rawTransactionHistoryItems.key('rawTransactionHistoryItems', {
      apiHost: '', nodeHost: '', nodeKey: '', network: MAINNET, accountAddress: account, proxyAddresses: [],
      blockNumber: 19_000_000, marketContracts: [ usdc ], rewardsContract: usdc.rewards!.contract, catalog: lookup,
    });
  };
  t.not(refed.marketAt(MAINNET, USDC)!.comet.key(), catalog.marketAt(MAINNET, USDC)!.comet.key(),
    'a new feed is a new market to the computations that price it');
  t.equal(await rawKey(refed), await rawKey(catalog), 'but the same raw history');
  t.not(await rawKey(resymboled), await rawKey(catalog), 'unlike a new symbol');

  /*
   * An enriched item is kept under the history of its network too: what it
   * says of a market is what history reads, so it outlives a change to
   * anything else — in its own network, or in a version that changes another
   * network alone.
   */
  const item: RawTransactionHistoryItem = {
    network:         MAINNET,
    blockNumber:     19_000_000,
    transactionHash: `0x${'ab'.repeat(32)}`,
    actions:         [],
  };
  const enrichedKey = (lookup: Catalog) => enrichTransactionHistoryItem.key('enrichTransactionHistoryItem', {
    apiHost: '', nodeHost: '', nodeKey: '', network: MAINNET, accountAddress: account, item, catalog: lookup,
  });
  const elsewhere = catalogOf({
    ...snapshot,
    registryVersion: { ...snapshot.registryVersion, checksum: 'f'.repeat(64) },
    networks: snapshot.networks.map(network => network.chainId !== 8453 ? network : {
      ...network,
      markets: network.markets.map(market => ({ ...market, creationBlock: market.creationBlock + 1 })),
    }),
  });
  for (const [ changed, what ] of [
    [ refed, 'a feed' ], [ excepted, 'an exception' ], [ recapped, 'a capability' ], [ elsewhere, 'another network' ],
  ] as const) {
    t.equal(await enrichedKey(changed), await enrichedKey(catalog), `an enriched item outlives a change to ${what}`);
  }
  t.not(await enrichedKey(resymboled), await enrichedKey(catalog), 'but not a new symbol, which it shows');
});

/*
 * What the constants name: the protocol's contracts and no market, and of the
 * tokens and feeds COMP, WETH on Ethereum, Optimism and Base, V2's tokens,
 * Arbitrum's USDC.e, and those of Ethereum they write in lowercase.
 */
const COMP       = (Eth.wellKnownContractsByNetwork[MAINNET] as any)['COMP']['default'].address as string;
const TIMELOCK   = (Eth.wellKnownContractsByNetwork[MAINNET] as any)['Timelock']['default'].address as string;
const USDC_TOKEN = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
// a grant recipient, which neither the constants nor a version name
const RECIPIENT  = '0x5555555555555555555555555555555555555555';

// an action as the proposal list computed it: described against the constants alone
function describedByConstants(target: string, signature: string, data: string) {
  const described = describeContractCallForHumans(
    contractForLocation({ network: MAINNET, address: target as never }, Eth.wellKnownContractsByNetwork as never) as never,
    signature, data, BigFixnum.from({ value: 0 }), Eth.wellKnownContractsByNetwork as never,
  );
  return { target, signature, data, value: BigFixnum.from({ value: 0 }), title: described.title, subtitles: described.subtitles ?? [] };
}

// the arguments of a transfer or an approval
function amountTo(to: string, amount: string): string {
  return defaultAbiCoder.encode([ 'address', 'uint256' ], [ to, amount ]);
}

// the registry of one request, which counts the times it is read
function countingRegistry(load: () => Promise<Catalog>): { load: () => Promise<Catalog>, reads: number } {
  const registry = { reads: 0, load: () => { registry.reads += 1; return load(); } };
  return registry;
}

// describes a page of such actions again, and says how many times the registry was read for it
async function readsDescribing(actions: ReturnType<typeof describedByConstants>[], load: () => Promise<Catalog>): Promise<number> {
  const registry = countingRegistry(load);
  await describeRegistryTargets([ { actions } ] as never, MAINNET, { registry: registry as never, debug: undefined as never });
  return registry.reads;
}

/*
 * A market is as often an argument of an action as its target: a token
 * approved to it, COMP sent to it, an admin handed to it. The constants name
 * no market, so such an action is described again from the version, which
 * links the market at its checksummed address.
 */
t.test('an action whose arguments name a market names it from the version', async t => {
  const cUSDCv3  = catalog.marketAt(MAINNET, USDC)!.comet.address;
  const link     = `[cUSDCv3](https://etherscan.io/address/${cUSDCv3})`;

  const approve  = describedByConstants(USDC_TOKEN, 'approve(address,uint256)', amountTo(USDC, '1000000'));
  const transfer = describedByConstants(COMP, 'transfer(address,uint256)', amountTo(USDC, '1000000000000000000'));
  const handover = describedByConstants(TIMELOCK, 'setPendingAdmin(address)', defaultAbiCoder.encode([ 'address' ], [ USDC ]));
  t.ok([ approve, transfer, handover ].every(action => action.title.includes(cUSDCv3) && !action.title.includes('[cUSDCv3]')),
    'the constants leave the market its address');

  t.equal(await readsDescribing([ approve, transfer, handover ], async () => catalog), 1, 'the registry is read once for them all');
  t.ok(approve.title.includes(`.approve("${link}", `), 'a token approved to the market names it');
  t.equal(transfer.title, `Transfer 1.00 [COMP](https://etherscan.io/address/${COMP}) to ${link}`, 'and so does COMP sent to it');
  t.ok(handover.title.endsWith(`.setPendingAdmin("${link}")`), 'and an admin handed to it');

  const grant  = describedByConstants(COMP, 'transfer(address,uint256)', amountTo(RECIPIENT, '1'));
  const before = grant.title;
  await readsDescribing([ grant ], async () => catalog);
  t.equal(grant.title, before, 'one naming an address the version does not name either is left as it was');
});

/*
 * The proposal list caches each description as the build that computed it
 * gave it, and every action of the page is described again by the build
 * answering, even one whose addresses the constants all know.
 */
t.test('every action reads as this build describes it, whatever the list cached', async t => {
  const sent  = () => describedByConstants(COMP, 'transfer(address,uint256)', amountTo(TIMELOCK, '1'));
  const stale = { ...sent(), title: 'as an older build described it' };

  t.equal(await readsDescribing([ stale ], async () => catalog), 1,
    'an action whose addresses the constants all know reads the registry too');
  t.equal(stale.title, sent().title, 'and reads as this build describes it');
});

/*
 * A page past the last, or of ids that match no proposal, has no action to
 * describe.
 */
t.test('a page with no action never reads the registry', async t => {
  const registry = countingRegistry(async () => catalog);
  await describeRegistryTargets([], MAINNET, { registry: registry as never, debug: undefined as never });
  t.equal(registry.reads, 0);
});

/*
 * A proposal names a market whatever the version says of it: it sets one up
 * before the version serves it, and retires one the version no longer
 * serves. A market the version holds disabled is named as a served one is,
 * unless another market lists its Comet, which is then named as that token; a
 * Comet the version does not hold stays an address, and so does every market
 * while the registry cannot be read.
 */
t.test('a market the version holds without serving it is named all the same', async t => {
  const cWBTCv3 = catalog.marketAt(MAINNET, WBTC)!.comet.address;
  const sentTo  = () => describedByConstants(COMP, 'transfer(address,uint256)', amountTo(WBTC, '1000000000000000000'));
  const titleFrom = async (load: () => Promise<Catalog>) => {
    const action = sentTo();
    await readsDescribing([ action ], load);
    return action.title;
  };
  const wbtcAs = (change: Partial<MarketV1>) => catalogOf(withMarket('wbtc', market => ({ ...market, ...change })));

  const disabled = wbtcAs({ status: 'disabled' });
  t.equal(disabled.marketAt(MAINNET, WBTC), null, 'a disabled market is not served');
  t.ok((await titleFrom(async () => disabled)).endsWith(` to [cWBTCv3](https://etherscan.io/address/${cWBTCv3})`),
    'but is named by its contract name, as a served one is');
  t.ok((await titleFrom(async () => wbtcAs({ status: 'disabled', contractName: null, displayName: 'wbtc' })))
    .endsWith(` to [wbtc](https://etherscan.io/address/${cWBTCv3})`), 'or by its label, where nobody has named it yet');

  const unnamed = sentTo().title;
  t.ok(unnamed.endsWith(` to ${cWBTCv3}`), 'the constants leave it its address');
  const unheld = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => ({
      ...network,
      markets: network.markets.filter(market => market.contracts.comet !== WBTC),
    })),
  });
  t.equal(await titleFrom(async () => unheld), unnamed, 'which a Comet the version does not hold keeps');
  t.equal(await titleFrom(async () => { throw new Error('D1 is down'); }), unnamed,
    'as does every market while the registry cannot be read');
});

/*
 * The proposals that configured a market the version no longer serves keep
 * naming what it holds: its tokens and feeds are named as a served market's
 * are, a token at the scale the version read. XAUt, at 6 decimals, and its
 * feed are the USDT market's alone.
 */
t.test('a market the version holds without serving it names its tokens and feeds too', async t => {
  const usdt    = snapshot.networks.find(network => network.chainId === 1)!.markets.find(market => market.deploymentKey === 'usdt')!;
  const xaut    = usdt.collateralAssets.find(asset => asset.token.symbol === 'XAUt')!;
  // checksummed, as the version links them
  const XAUT      = '0x68749665FF8D2d112Fa859AA293F07A622782F38';
  const XAUT_FEED = '0x214eD9Da11D2fbe465a6fc601a91E62EbEc1a0D6';
  const cUSDTv3   = catalog.marketAt(MAINNET, USDT)!.comet.address;

  const configurator = (Object.values((Eth.wellKnownContractsByNetwork[MAINNET] as any)['Configurator'])[0] as { address: string }).address;
  const cap  = describedByConstants(configurator, 'updateAssetSupplyCap(address,address,uint128)',
    defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ USDT, xaut.token.address, 2_500_000_000_000n ]));
  const feed = describedByConstants(configurator, 'updateAssetPriceFeed(address,address,address)',
    defaultAbiCoder.encode([ 'address', 'address', 'address' ], [ USDT, xaut.token.address, xaut.priceFeed.address ]));
  t.match(cap.title, new RegExp(`\\.updateAssetSupplyCap\\("${cUSDTv3}", "${XAUT}", 2500000000000\\)$`),
    'the constants alone leave XAUt its address, and its cap as the call was made, without a scale');

  const disabled = catalogOf(withMarket('usdt', market => ({ ...market, status: 'disabled' })));
  t.equal(await readsDescribing([ cap, feed ], async () => disabled), 1, 'the registry is read once');
  t.match(cap.title,
    new RegExp(`^Set supply cap for \\[XAUt\\]\\(https://etherscan\\.io/address/${XAUT}\\) on \\[cUSDTv3\\]\\(.* to 2500000\\.00$`),
    'a disabled market names its collateral, at the 6 decimals the version read');
  t.ok(feed.title.endsWith(`, "[PriceFeed](https://etherscan.io/address/${XAUT_FEED})")`), 'and the feed it reads');
});

/*
 * Vote receipts carry the proposal they were cast on where the client asks
 * for it, described as the proposal list describes it: the proposals of the
 * page alone, since an account may have voted on every proposal ever made.
 *
 * The handler runs on the evaluator the governance route makes, over a cache
 * that holds GovernorAlpha's proposals at its creation block, the first block
 * they are indexed at: Bravo and Charlie come later, so it asks for no
 * others. The block is chosen for that alone, and the proposals are later
 * ones.
 */
t.test('vote receipts with their proposals name markets as the proposal list does', async t => {
  const VOTER     = '0x6666666666666666666666666666666666666666';
  const cUSDCv3   = catalog.marketAt(MAINNET, USDC)!.comet.address;
  const [ alpha ] = knownGovernanceContracts(MAINNET);
  const latest    = alpha.creation.block;

  const proposalOf = (id: number, startBlock: number, action: ReturnType<typeof describedByConstants>) => ({
    id:          BigNumber.from(id),
    eta:         0,
    title:       `Proposal ${id}`,
    description: '',
    startBlock,
    endBlock:    startBlock + 20_000,
    voteEntries: [ { voter: VOTER, support: 1, votes: BigFixnum.from({ value: '1000000000000000000', decimals: 18 }) } ],
    states:      [ { state: 'executed', startBlock: startBlock + 30_000 } ],
    actions:     [ action ],
    proposer:    { address: VOTER },
  });
  // the newer names only addresses the constants know, the older approves a token to a market
  const newer = proposalOf(41, 20_100_000, describedByConstants(COMP, 'transfer(address,uint256)', amountTo(TIMELOCK, '1')));
  const older = proposalOf(40, 20_000_000, describedByConstants(USDC_TOKEN, 'approve(address,uint256)', amountTo(USDC, '1000000')));

  // cached under the request the handler makes, as the computation caches it
  const cache = new MemoryCache({}, [ BigNumber.JsonReviver, BigFixnum.JsonReviver ]);
  await cache.put(await governance.allProposals.key(Compute.versionedName('allProposals', governance.allProposals.version), {
    apiHost: '', nodeHost: 'node.test', nodeKey: '', network: MAINNET, contract: alpha, quorum: Constant.quorumVotes, blockNumber: latest.number,
  } as never), [ newer, older ] as never);
  const evaluator = Evaluator.instantiate<governance.AllProposals>({ ...evm, ...governance }, { cache });

  // the node answers the latest block, and Tally knows no voter's profile
  const node = fakeNode(snapshot, latest);
  t.capture(globalThis, 'fetch', (input: string | Request, init?: RequestInit) => (
    (input instanceof Request ? input.url : String(input)) === Eth.governanceTallyQueryEndpoint
      ? Promise.resolve(new Response(JSON.stringify({ data: { governors: [] } })))
      : node.fetch(input, init)
  ));

  // what a request of the voter's receipts answers, and how many times it read the registry
  const receipts = async (query: Record<string, string>) => {
    const registry = countingRegistry(async () => catalog);
    const response = await getProposalVoteReceipts({
      apiHost: '', nodeHost: 'node.test', nodeKey: '', network: MAINNET, contract: 'all-contracts',
      queryParams: new URLSearchParams({ account: VOTER, ...query }),
      registry,
    } as never, { evaluator, env: { TALLY_API_KEY: '' }, debug: undefined } as never);
    return { ...await response.json() as VoteReceiptsResponseData, reads: registry.reads };
  };
  const idsOf = (answer: VoteReceiptsResponseData) => answer.proposal_vote_receipts.map(receipt => receipt.proposal_id);

  const bare = await receipts({});
  t.same(bare.proposal_vote_receipts.map(receipt => [ receipt.proposal_id, receipt.proposal ]), [ [ 41, null ], [ 40, null ] ],
    'a receipt carries no proposal unless asked to, the newest first');
  t.equal(bare.reads, 0, 'and reads no registry');

  const both = await receipts({ with_proposal_data: 'true' });
  t.equal(both.reads, 1, 'with their proposals, the registry is read once');
  t.ok(both.proposal_vote_receipts[1]?.proposal?.actions[0]?.title.includes(`.approve("[cUSDCv3](https://etherscan.io/address/${cUSDCv3})", `),
    'and a proposal names the market its action approves a token to');

  // a page of one receipt describes the proposal of that receipt alone, and a page past the last none
  const pageOf = (number: string) => receipts({ with_proposal_data: 'true', page_size: '1', page_number: number });
  const first  = await pageOf('1');
  const second = await pageOf('2');
  const past   = await pageOf('3');
  t.same([ idsOf(first), first.pagination_summary ], [ [ 41 ], { page_size: 1, page_number: 1, total_pages: 2, total_entries: 2 } ],
    'a page of one receipt holds the newest');
  t.equal(first.proposal_vote_receipts[0]?.proposal?.id, 41, 'with its proposal');
  t.equal(first.reads, 1, 'and reads the registry once');
  t.same(idsOf(second), [ 40 ], 'the next holds the older one');
  t.equal(second.reads, 1, 'and reads it once as well');
  t.ok(second.proposal_vote_receipts[0]?.proposal?.actions[0]?.title.includes(`[cUSDCv3](https://etherscan.io/address/${cUSDCv3})`),
    'to name the market of its own proposal');
  t.same([ idsOf(past), past.pagination_summary ], [ [], { page_size: 1, page_number: 3, total_pages: 2, total_entries: 2 } ],
    'a page past the last holds none');
  t.equal(past.reads, 0, 'and describes no proposal, so it never reads the registry');
});

/*
 * A token bridge carries tokens to an address on another chain, often to a
 * market seeded with reserves, and that address is named on its own chain:
 * the version names the markets of every chain it describes.
 */
t.test('a token bridged to a market of another chain names it from the version', async t => {
  const AERO     = '0x784efeb622244d2348d4f2522f8860b96fbece89';
  const cAEROv3  = catalog.marketAt('base-mainnet', AERO)!.comet.address;
  const bridge   = (Eth.wellKnownContractsByNetwork[MAINNET] as any)['BaseL1StandardBridge']['default'].address;
  const baseCOMP = (Eth.wellKnownContractsByNetwork['base-mainnet'] as any)['COMP']['default'].address;
  const deposit  = () => describedByConstants(bridge, 'depositERC20To(address,address,address,uint256,uint32,bytes)',
    defaultAbiCoder.encode([ 'address', 'address', 'address', 'uint256', 'uint32', 'bytes' ],
      [ COMP, baseCOMP, AERO, '1000000000000000000', 200_000, '0x' ]));

  const unnamed = deposit();
  t.ok(unnamed.title.endsWith(` over Base to ${cAEROv3}`), 'the constants leave the market its address');
  const named = deposit();
  t.equal(await readsDescribing([ named ], async () => catalog), 1, 'the registry is read once');
  t.ok(named.title.endsWith(` over Base to [cAEROv3](https://basescan.org/address/${cAEROv3})`),
    'and the market is named on its own chain, linked at its checksummed address');

  const down = deposit();
  await readsDescribing([ down ], async () => { throw new Error('D1 is down'); });
  t.equal(down.title, unnamed.title, 'while the registry cannot be read it keeps its address');
});

/*
 * Governance describes proposal actions, their targets and the addresses they
 * pass, against the contracts this API knows by name. The protocol's own
 * contracts stay static; markets come from the version, the only source that
 * names a mainnet market, so a proposal that configures one reads as
 * something rather than as a bare address.
 */
t.test('registry markets are merged into the contracts governance decodes against', async t => {
  const merged = withRegistryContracts(Eth.wellKnownContractsByNetwork, catalog.markets());

  const governor = lookupInWellKnown(
    { network: MAINNET, address: (Eth.wellKnownContractsByNetwork[MAINNET] as any)['GovernorBravo']['default'].address },
    merged,
  );
  t.ok(governor, 'the governors are untouched');

  const scrollMarket = lookupInWellKnown(
    { network: SCROLL, address: '0xb2f97c1bd3bf02f5e74d13f02e3e26f93d77ce44' },
    merged,
  );
  t.ok(scrollMarket, 'a market of another chain is resolvable, because a proposal can bridge to it');
  t.equal(scrollMarket, catalog.marketAt(SCROLL, '0xb2f97c1bd3bf02f5e74d13f02e3e26f93d77ce44')!.comet,
    'and it is the Comet the version materialized');

  t.equal(
    withRegistryContracts(Eth.wellKnownContractsByNetwork, []),
    Eth.wellKnownContractsByNetwork,
    'with nothing to merge the constants are passed through untouched',
  );

  /*
   * A market whose rewards contract pays no token merges no token for it: the
   * constants of Base name nothing at the zero address, and neither does the
   * merge.
   */
  const AERO          = '0x784efeb622244d2348d4f2522f8860b96fbece89';
  const unpaidMarkets = catalogOf(withMarket('aero', market => ({ ...market, rewardAsset: null })));
  const unpaid        = withRegistryContracts(Eth.wellKnownContractsByNetwork, unpaidMarkets.markets());
  t.equal(unpaid['base-mainnet']['0x0000000000000000000000000000000000000000'], undefined,
    'nothing stands in for the token a market does not pay');
  t.equal(unpaid['base-mainnet'][AERO], unpaidMarkets.marketAt('base-mainnet', AERO)!.comet,
    'while the market itself is merged');
});

/*
 * A proposal that lists a collateral, or changes one, names a token and a
 * feed only the version may describe, and states a cap in the token's own
 * units. The merge carries every token and feed of a market, at the scale the
 * version read from the chain.
 */
t.test('a proposal names the collateral and the feeds the version describes, at their scale', async t => {
  // digits only, so that checksumming leaves them as they are
  const LISTED      = '0x5555555555555555555555555555555555555555';
  const LISTED_FEED = '0x6666666666666666666666666666666666666666';
  const UNKNOWN     = '0x7777777777777777777777777777777777777777';
  const listed = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.map(market => market.deploymentKey !== 'usdc' ? market : {
        ...market,
        collateralAssets: [ ...market.collateralAssets, {
          assetIndex: market.collateralAssets.length,
          token:      { address: LISTED, symbol: 'LST', name: 'A collateral listed after this build', decimals: 6 },
          priceFeed:  { address: LISTED_FEED, decimals: 8 },
        } ],
      }),
    }),
  });
  const merged = withRegistryContracts(Eth.wellKnownContractsByNetwork, listed.markets());
  const titleOf = (
    network: typeof MAINNET | 'base-mainnet',
    contracts: typeof merged,
    target: string,
    signature: string,
    data: string,
  ) => describeContractCallForHumans(
    contractForLocation({ network, address: target as never }, contracts) as never,
    signature, data, BigFixnum.from({ value: 0 }), contracts,
  ).title;
  const configuratorOf = (network: typeof MAINNET | 'base-mainnet') =>
    (Object.values((Eth.wellKnownContractsByNetwork[network] as any)['Configurator'])[0] as { address: string }).address;

  const cap    = 'updateAssetSupplyCap(address,address,uint128)';
  const capped = defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ USDC, LISTED, 2_500_000_000_000n ]);
  t.match(titleOf(MAINNET, Eth.wellKnownContractsByNetwork as never, configuratorOf(MAINNET), cap, capped),
    new RegExp(`\\.updateAssetSupplyCap\\("${catalog.marketAt(MAINNET, USDC)!.comet.address}", "${LISTED}", 2500000000000\\)$`),
    'the constants alone name it by its address, and show its cap as the call was made');
  t.match(titleOf(MAINNET, merged, configuratorOf(MAINNET), cap, capped),
    new RegExp(`Set supply cap for \\[LST\\]\\(https://etherscan\\.io/address/${LISTED}\\) .* to 2500000\\.00$`),
    'the version names it, at its own 6 decimals');

  const refed = defaultAbiCoder.encode([ 'address', 'address', 'address' ], [ USDC, LISTED, LISTED_FEED ]);
  t.match(titleOf(MAINNET, merged, configuratorOf(MAINNET), 'updateAssetPriceFeed(address,address,address)', refed),
    new RegExp(`"\\[PriceFeed\\]\\(https://etherscan\\.io/address/${LISTED_FEED}\\)"\\)$`),
    'and a feed only the version describes is named as the constants name theirs');

  /*
   * Listing a collateral adds a token neither source knows yet: its
   * configuration states the scale the cap is in, and a Comet refuses one
   * the token does not report.
   */
  const added = defaultAbiCoder.encode(
    [ 'address', 'tuple(address,address,uint8,uint64,uint64,uint64,uint128)' ],
    [ USDC, [ UNKNOWN, LISTED_FEED, 8, 0, 0, 0, 50_000_000_000n ] ],
  );
  t.match(titleOf(MAINNET, merged, configuratorOf(MAINNET), 'addAsset(address,(address,address,uint8,uint64,uint64,uint64,uint128))', added),
    /\*\*supplyCap\*\*: 500\.00/, 'a new asset\'s cap is read at the decimals its configuration states');

  const BASE_AERO = '0x784efeb622244d2348d4f2522f8860b96fbece89';
  const CBBTC     = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
  const onBase    = defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ BASE_AERO, CBBTC, 1_000_000_000n ]);
  t.match(titleOf('base-mainnet', Eth.wellKnownContractsByNetwork as never, configuratorOf('base-mainnet'), cap, onBase),
    new RegExp(`\\.updateAssetSupplyCap\\("${catalog.marketAt('base-mainnet', BASE_AERO)!.comet.address}", "${CBBTC}", 1000000000\\)$`),
    'the constants alone leave cbBTC on Base its address, and its cap as the call was made, never ten of it as a billionth');
  t.match(titleOf('base-mainnet', merged, configuratorOf('base-mainnet'), cap, onBase),
    new RegExp(`Set supply cap for \\[cbBTC\\]\\(https://basescan\\.org/address/${CBBTC}\\) .* to 10\\.00$`),
    'the version names it, and its 8 decimals write the cap as ten');
});

/*
 * The version holds a token as its contract reports it. At 0 decimals, a cap
 * or an amount of it is in whole tokens, and its symbol may hold a character
 * Markdown reads in the text of a link, an entity or a line break.
 */
t.test('a token at 0 decimals keeps its scale, and Markdown in its symbol is escaped', async t => {
  // digits only, so that checksumming leaves them as they are
  const LISTED      = '0x8888888888888888888888888888888888888888';
  const LISTED_FEED = '0x9999999999999999999999999999999999999999';
  const ENTITY      = '0x6666666666666666666666666666666666666666';
  const ENTITY_FEED = '0x7777777777777777777777777777777777777777';
  const listed = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.map(market => market.deploymentKey !== 'usdc' ? market : {
        ...market,
        collateralAssets: [ ...market.collateralAssets, {
          assetIndex: market.collateralAssets.length,
          token:      { address: LISTED, symbol: 'USD*Plus*', name: 'A collateral of whole tokens', decimals: 0 },
          priceFeed:  { address: LISTED_FEED, decimals: 8 },
        }, {
          assetIndex: market.collateralAssets.length + 1,
          token:      { address: ENTITY, symbol: 'USD&amp;Plus\r\nTwo', name: 'A collateral named with an entity', decimals: 18 },
          priceFeed:  { address: ENTITY_FEED, decimals: 8 },
        } ],
      }),
    }),
  });
  const merged  = withRegistryContracts(Eth.wellKnownContractsByNetwork, listed.markets());
  const titleOf = (target: string, signature: string, data: string, wei = 0n) => describeContractCallForHumans(
    contractForLocation({ network: MAINNET, address: target as never }, merged) as never,
    signature, data, BigFixnum.from({ value: wei, decimals: 18 }), merged,
  ).title;
  const constants    = Eth.wellKnownContractsByNetwork[MAINNET] as any;
  const configurator = (Object.values(constants['Configurator'])[0] as { address: string }).address;
  const router       = constants['ArbitrumGatewayRouter']['default'].address as string;
  const cUSDCv3      = listed.marketAt(MAINNET, USDC)!.comet.address;
  const LINK         = `[USD\\*Plus\\*](https://etherscan.io/address/${LISTED})`;

  t.equal(titleOf(configurator, 'updateAssetSupplyCap(address,address,uint128)',
    defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ USDC, LISTED, 500n ])),
    `Set supply cap for ${LINK} on [cUSDCv3](https://etherscan.io/address/${cUSDCv3}) via [Configurator](https://etherscan.io/address/${configurator}) to 500.00`,
    'a cap of 500 whole tokens is 500, under its symbol with Markdown escaped');
  t.equal(titleOf(router, 'outboundTransferCustomRefund(address,address,address,uint256,uint256,uint256,bytes)',
    defaultAbiCoder.encode([ 'address', 'address', 'address', 'uint256', 'uint256', 'uint256', 'bytes' ],
      [ LISTED, RECIPIENT, RECIPIENT, 500n, 0n, 0n, '0x' ])),
    `Bridge 500 ${LINK} tokens over Arbitrum to ${RECIPIENT}`,
    'and so is an amount of it bridged');
  t.equal(titleOf(LISTED, '', '0x', 10n ** 18n), `1.0 ETH to ${LINK}`, 'and its name where a proposal sends it ETH');
  t.equal(titleOf(LISTED, '_reduceReserves(uint256)', defaultAbiCoder.encode([ 'uint256' ], [ 500n ])), `Reduce reserves of ${LINK}`,
    'and where a proposal reduces its reserves, as a V2 market\'s are reduced');
  t.equal(titleOf(ENTITY, '', '0x', 10n ** 18n), `1.0 ETH to [USD\\&amp;Plus Two](https://etherscan.io/address/${ENTITY})`,
    'an entity is escaped too, so it shows as the contract reports it, and a line break is written as a space');
});

/*
 * A contract one market lists as a token and another prices by is one entry
 * of the contracts governance names: it is named as the token, at its scale,
 * whichever market the version holds first, and where the market that lists
 * it is disabled.
 */
t.test('a contract listed as a token and as a price feed is named as the token', async t => {
  // digits only, so that checksumming leaves them as they are
  const PRICED    = '0x2222222222222222222222222222222222222222';
  const DUAL      = '0x4444444444444444444444444444444444444444';
  const DUAL_FEED = '0x3333333333333333333333333333333333333333';
  const asset = (market: MarketV1, address: `0x${string}`, symbol: string, decimals: number, priceFeed: `0x${string}`) => ({
    ...market,
    collateralAssets: [ ...market.collateralAssets, {
      assetIndex: market.collateralAssets.length,
      token:      { address, symbol, name: symbol, decimals },
      priceFeed:  { address: priceFeed, decimals: 8 },
    } ],
  });
  // the USDC market prices a collateral by DUAL, and the WETH market lists DUAL itself, at 6 decimals
  const dual = (wethStatus: MarketV1['status']) => catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.map(market =>
        market.deploymentKey === 'usdc' ? asset(market, PRICED, 'PRICED', 18, DUAL)
        : market.deploymentKey === 'weth' ? { ...asset(market, DUAL, 'DUAL', 6, DUAL_FEED), status: wethStatus }
        : market),
    }),
  });
  const configurator = (Object.values((Eth.wellKnownContractsByNetwork[MAINNET] as any)['Configurator'])[0] as { address: string }).address;
  const capOfDual    = () => describedByConstants(configurator, 'updateAssetSupplyCap(address,address,uint128)',
    defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ WETH, DUAL, 500_000_000n ]));
  const titleOf = (merged: typeof Eth.wellKnownContractsByNetwork, signature: string, data: string) => describeContractCallForHumans(
    contractForLocation({ network: MAINNET, address: configurator as never }, merged) as never,
    signature, data, BigFixnum.from({ value: 0 }), merged,
  ).title;
  const LINK = `[DUAL](https://etherscan.io/address/${DUAL})`;
  const CAP  = new RegExp(`^Set supply cap for \\[DUAL\\]\\(https://etherscan\\.io/address/${DUAL}\\) on .* to 500\\.00$`);

  const markets = dual('enabled').markets();
  t.ok(markets.findIndex(({ comet }) => comet.address.toLowerCase() === USDC)
     < markets.findIndex(({ comet }) => comet.address.toLowerCase() === WETH), 'the version holds the USDC market first');
  for (const [ order, merged ] of [
    [ 'after the market that prices by it', withRegistryContracts(Eth.wellKnownContractsByNetwork, markets) ],
    [ 'before it', withRegistryContracts(Eth.wellKnownContractsByNetwork, [ ...markets ].reverse()) ],
  ] as const) {
    t.match(titleOf(merged, 'updateAssetSupplyCap(address,address,uint128)', capOfDual().data), CAP,
      `listed ${order}, a cap of it names the token, at its 6 decimals`);
    t.ok(titleOf(merged, 'updateAssetPriceFeed(address,address,address)',
      defaultAbiCoder.encode([ 'address', 'address', 'address' ], [ USDC, PRICED, DUAL ])).endsWith(`, "${LINK}")`),
      `listed ${order}, so does the feed a market prices by`);
  }

  const cap = capOfDual();
  t.equal(await readsDescribing([ cap ], async () => dual('disabled')), 1, 'the registry is read once');
  t.match(cap.title, CAP, 'a disabled market that lists it names it as the token too');
});

/*
 * A market's Comet is a token too, at the decimals of its base asset, which
 * it carries, and another market may list it as a collateral. A cap of it,
 * and an amount of it transferred or approved to a bridge, is written at
 * that scale however the version holds the two markets, and in either order:
 * named as the market where the version serves it, or where it holds it
 * disabled and no market lists it, and as the token where it holds it
 * disabled and another market lists it. A transfer of uint256's maximum,
 * which the Comet reads as the whole balance, is shown as it was made. A
 * price feed at the Comet's address gives way to it: a version may state the
 * Comet by mistake as the replacement of a remap, or as a market's USD or
 * reward feed, since a Comet has decimals too.
 */
t.test('an amount of a Comet is written at its base asset\'s scale, whoever lists it', async t => {
  // digits only, so that checksumming leaves it as it is
  const LISTED_FEED = '0x1111111111111111111111111111111111111111';
  // the WETH market lists the USDC market's Comet, at the 6 decimals of USDC
  const listing = (usdc: MarketV1['status'], weth: MarketV1['status'], reversed = false, lists = true) => catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: (reversed ? [ ...network.markets ].reverse() : network.markets).map(market =>
        market.deploymentKey === 'usdc' ? { ...market, status: usdc }
        : market.deploymentKey === 'weth' ? {
          ...market,
          status: weth,
          collateralAssets: !lists ? market.collateralAssets : [ ...market.collateralAssets, {
            assetIndex: market.collateralAssets.length,
            token:      { address: USDC, symbol: 'COMET', name: 'Compound USDC', decimals: 6 },
            priceFeed:  { address: LISTED_FEED, decimals: 8 },
          } ],
        }
        : market),
    }),
  });
  const constants    = Eth.wellKnownContractsByNetwork[MAINNET] as any;
  const configurator = (Object.values(constants['Configurator'])[0] as { address: string }).address;
  // the bridge an approval is to, by the chain it bridges to
  const bridges = [
    [ 'Polygon',  constants['PolygonErc20Predicate']['default'].address as string ],
    [ 'Arbitrum', constants['ArbitrumERC20Gateway']['default'].address as string ],
    [ 'Optimism', constants['OptimismL1StandardBridge']['default'].address as string ],
    [ 'Base',     constants['BaseL1StandardBridge']['default'].address as string ],
  ] as const;
  const WHOLE        = (2n ** 256n - 1n).toString();
  // a cap of 500 of the Comet, 500 of it transferred and approved to each bridge, 0.004 of it and its whole balance transferred
  const actions = () => [
    describedByConstants(configurator, 'updateAssetSupplyCap(address,address,uint128)',
      defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ WETH, USDC, 500_000_000n ])),
    describedByConstants(USDC, 'transfer(address,uint256)', amountTo(RECIPIENT, '500000000')),
    describedByConstants(USDC, 'transfer(address,uint256)', amountTo(RECIPIENT, '4000')),
    ...bridges.map(([ , bridge ]) => describedByConstants(USDC, 'approve(address,uint256)', amountTo(bridge, '500000000'))),
    describedByConstants(USDC, 'transfer(address,uint256)', amountTo(RECIPIENT, WHOLE)),
  ];
  const titlesOf = (merged: typeof Eth.wellKnownContractsByNetwork) => actions().map(({ target, signature, data }) => describeContractCallForHumans(
    contractForLocation({ network: MAINNET, address: target as never }, merged) as never,
    signature, data, BigFixnum.from({ value: 0 }), merged,
  ).title);
  const described = async (version: Catalog) => {
    const described = actions();
    await readsDescribing(described, async () => version);
    return described.map(({ title }) => title);
  };
  const cUSDCv3 = catalog.marketAt(MAINNET, USDC)!.comet.address;
  const AMOUNTS = (name: string) => {
    const link = `\\[${name}\\]\\(https://etherscan\\.io/address/${cUSDCv3}\\)`;
    return [
      new RegExp(`^Set supply cap for ${link} on .* to 500\\.00$`),
      new RegExp(`^Transfer 500\\.00 ${link} to ${RECIPIENT}$`),
      new RegExp(`^Transfer 0\\.004 ${link} to ${RECIPIENT}$`),
      ...bridges.map(([ chain ]) => new RegExp(`^Approve 500\\.0 ${link} tokens to bridge to ${chain}$`)),
      new RegExp(`^${link}\\.transfer\\("${RECIPIENT}", ${WHOLE}\\)$`),
    ];
  };

  const markets = listing('enabled', 'enabled').markets();
  t.ok(markets.findIndex(({ comet }) => comet.address.toLowerCase() === USDC)
     < markets.findIndex(({ comet }) => comet.address.toLowerCase() === WETH), 'the version holds the USDC market first');
  for (const [ order, merged ] of [
    [ 'after its own market', withRegistryContracts(Eth.wellKnownContractsByNetwork, markets) ],
    [ 'before it', withRegistryContracts(Eth.wellKnownContractsByNetwork, [ ...markets ].reverse()) ],
  ] as const) {
    t.ok(Comet.is((merged[MAINNET] as Record<string, unknown>)[USDC]), `listed ${order}, its address names the market`);
    t.match(titlesOf(merged), AMOUNTS('cUSDCv3'),
      `listed ${order}, a cap of it and an amount of it transferred or approved are written at the 6 decimals of its base asset, and a transfer of its whole balance as it was made`);
  }
  t.match(await described(listing('enabled', 'disabled')), AMOUNTS('cUSDCv3'), 'and so where the market that lists it is disabled');

  t.match(await described(listing('disabled', 'enabled')), AMOUNTS('COMET'),
    'a disabled market\'s Comet that a served market lists is named as the token, at its 6 decimals');
  for (const reversed of [ false, true ]) {
    const disabled = listing('disabled', 'disabled', reversed);
    const order    = disabled.unservedMarkets().map(({ comet }) => comet.address.toLowerCase());
    t.equal(order.indexOf(USDC) < order.indexOf(WETH), !reversed,
      `the version holds the disabled USDC market ${reversed ? 'after' : 'before'} the one that lists its Comet`);
    t.match(await described(disabled), AMOUNTS('COMET'), `and so with both disabled, held ${reversed ? 'after' : 'before'} it`);
  }
  t.match(await described(listing('disabled', 'enabled', false, false)), AMOUNTS('cUSDCv3'),
    'a disabled market\'s Comet that no market lists is named as the market, at its base asset\'s 6 decimals');

  /*
   * A feed at the Comet's address, at 8 decimals: the chain would answer the
   * Comet's 6, but a scale taken from the feed then fails too. First, a remap
   * of the network that states it as the feed a collateral is priced by.
   */
  const weth = snapshot.networks.find(network => network.chainId === 1)!.markets.find(market => market.deploymentKey === 'weth')!;
  const misremap: PriceExceptionV1 = {
    kind:                 'deprecated_price_remap',
    priceFeedAddress:     weth.collateralAssets[0]!.priceFeed.address,
    replacementPriceFeed: { address: USDC, decimals: 8 },
    provenance:           'the collateral\'s feed is deprecated',
    expiresAt:            null,
  };
  // the USDC market disabled, and every other market of the network as given
  const misremapped = (others: MarketV1['status']) => catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.map(market => ({
        ...market,
        status:    market.deploymentKey === 'usdc' ? 'disabled' as const : others,
        isDefault: false,
      })),
      priceExceptions: [ ...network.priceExceptions, misremap ],
    }),
  });
  t.match(await described(misremapped('enabled')), AMOUNTS('cUSDCv3'),
    'and so where a remap of its network states its address as a replacement feed, while the network serves another market');
  t.match(await described(misremapped('disabled')), AMOUNTS('cUSDCv3'), 'and once it serves none');
  // the USD feed of the served WETH market
  const misquoted = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.map(market => (
        market.deploymentKey === 'usdc' ? { ...market, status: 'disabled' as const, isDefault: false }
        : market.deploymentKey === 'weth' ? { ...market, baseAsset: { ...market.baseAsset, usdPriceFeed: { address: USDC, decimals: 8 } } }
        : market
      )),
    }),
  });
  t.match(await described(misquoted), AMOUNTS('cUSDCv3'), 'and where a served market states its address as its USD feed');
});

/*
 * A title writes an amount of a token at two decimals, which would write one
 * below 0.005 as 0.00: an amount that is not zero is then written in full,
 * whether a proposal transfers it, caps a collateral at it, lists a new
 * asset or configures a market with it as a cap, or reduces a V2 market's
 * reserves by it, and only an amount that is zero reads 0.00.
 */
t.test('an amount of a token that is not zero is never written as 0.00', async t => {
  // digits only, so that checksumming leaves it as it is
  const ASSET        = '0x2222222222222222222222222222222222222222';
  const merged       = withRegistryContracts(Eth.wellKnownContractsByNetwork, catalog.markets());
  const titleOf      = (target: string, signature: string, data: string) => describeContractCallForHumans(
    contractForLocation({ network: MAINNET, address: target as never }, merged) as never,
    signature, data, BigFixnum.from({ value: 0 }), merged,
  ).title;
  const constants    = Eth.wellKnownContractsByNetwork[MAINNET] as any;
  const configurator = (Object.values(constants['Configurator'])[0] as { address: string }).address;
  const cUSDC        = constants['cUSDC']['default'].address as string;
  const USDC_LINK    = '\\[USDC\\]\\(https://etherscan\\.io/address/0x[0-9a-fA-F]{40}\\)';
  // a cap of USDC, at its 6 decimals, on the WETH market
  const capOf        = (cap: bigint) => defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ WETH, USDC_TOKEN, cap ]);
  // an asset at 8 decimals with a cap of 0.004 of it, as a new asset and as the asset of a configuration
  const assetConfig  = [ ASSET, ASSET, 8, 0, 0, 0, 400_000n ];
  const added        = defaultAbiCoder.encode([ 'address', 'tuple(address,address,uint8,uint64,uint64,uint64,uint128)' ], [ USDC, assetConfig ]);
  const SET_CONFIGURATION = 'setConfiguration(address,(address,address,address,address,address,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint104,uint104,uint104,(address,address,uint8,uint64,uint64,uint64,uint128)[]))';
  const configured   = defaultAbiCoder.encode(setConfigurationFunctionArgTypes, [ USDC, [
    TIMELOCK, TIMELOCK, USDC_TOKEN, ASSET, ASSET, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1_000_000_000_000_000n, 0, 0, 0, 0, 0, [ assetConfig ],
  ] ]);

  t.match(titleOf(USDC_TOKEN, 'transfer(address,uint256)', amountTo(RECIPIENT, '4000')),
    new RegExp(`^Transfer 0\\.004 ${USDC_LINK} to ${RECIPIENT}$`), 'a transfer of 0.004 USDC is written in full');
  t.match(titleOf(USDC_TOKEN, 'transfer(address,uint256)', amountTo(RECIPIENT, '0')),
    new RegExp(`^Transfer 0\\.00 ${USDC_LINK} to ${RECIPIENT}$`), 'and a transfer of nothing as 0.00');
  t.match(titleOf(configurator, 'updateAssetSupplyCap(address,address,uint128)', capOf(4_000n)), / to 0\.004$/, 'so is a cap of 0.004 USDC');
  t.match(titleOf(configurator, 'updateAssetSupplyCap(address,address,uint128)', capOf(0n)), / to 0\.00$/, 'and a cap of nothing');
  t.match(titleOf(configurator, 'addAsset(address,(address,address,uint8,uint64,uint64,uint64,uint128))', added),
    /\*\*supplyCap\*\*: 0\.004\n/, 'a new asset\'s cap of 0.004');
  t.match(titleOf(configurator, SET_CONFIGURATION, configured),
    /\*\*supplyCap\*\*: 0\.004\n/, 'and the cap of 0.004 a configuration gives an asset');
  t.equal(titleOf(cUSDC, '_reduceReserves(uint256)', defaultAbiCoder.encode([ 'uint256' ], [ 4_000n ])),
    'Reduce reserves of cUSDC by 0.004 USDC', 'and a V2 market\'s reserves reduced by 0.004 of its underlying');
});

/*
 * A remap of a network has a market's collateral priced by a replacement
 * where the Comet reports a feed it deprecates (asset-price.ts), and the
 * version states the replacement only there: governance names it as a feed
 * all the same, and gives way to a token at its address, as it does for any
 * feed. Once the version disables every market of the network, the network
 * applies none of its exceptions, but its markets are still named, and the
 * replacement with them. A remap that has expired applies to nothing, and
 * names nothing.
 */
t.test('the feed a remap prices a collateral by is named as a feed', async t => {
  // digits only, so that checksumming leaves them as they are
  const REPLACEMENT = '0x1212121212121212121212121212121212121212';
  const EXPIRED     = '0x3434343434343434343434343434343434343434';
  const usdc = snapshot.networks.find(network => network.chainId === 1)!.markets.find(market => market.deploymentKey === 'usdc')!;
  const [ collateral ] = usdc.collateralAssets;
  const remap = (replacement: `0x${string}`, expiresAt: string | null): PriceExceptionV1 => ({
    kind:                 'deprecated_price_remap',
    priceFeedAddress:     collateral!.priceFeed.address,
    replacementPriceFeed: { address: replacement, decimals: 8 },
    provenance:           'the collateral\'s feed is deprecated',
    expiresAt,
  });
  // with every market of the network disabled, where asked
  const remapped = (exception: PriceExceptionV1, { disabled = false } = {}) => catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: disabled ? network.markets.map(market => ({ ...market, status: 'disabled' as const, isDefault: false })) : network.markets,
      priceExceptions: [ ...network.priceExceptions, exception ],
    }),
  });
  const configurator = (Object.values((Eth.wellKnownContractsByNetwork[MAINNET] as any)['Configurator'])[0] as { address: string }).address;
  // a proposal that makes the feed the collateral's own
  const repriced = async (version: Catalog, feed: string) => {
    const action = describedByConstants(configurator, 'updateAssetPriceFeed(address,address,address)',
      defaultAbiCoder.encode([ 'address', 'address', 'address' ], [ USDC, collateral!.token.address, feed ]));
    await readsDescribing([ action ], async () => version);
    return action.title;
  };

  t.ok((await repriced(catalog, REPLACEMENT)).endsWith(`, "${REPLACEMENT}")`), 'a feed the version does not state reads as its address');
  t.ok((await repriced(remapped(remap(REPLACEMENT, null)), REPLACEMENT)).endsWith(`, "[PriceFeed](https://etherscan.io/address/${REPLACEMENT})")`),
    'the replacement a remap states is named as a feed');
  t.ok((await repriced(remapped(remap(EXPIRED, '2020-01-01T00:00:00.000Z')), EXPIRED)).endsWith(`, "${EXPIRED}")`),
    'and one an expired remap states is not');
  t.match(await repriced(remapped(remap(USDC_TOKEN, null)), USDC_TOKEN), /, "\[USDC\]\(https:\/\/etherscan\.io\/address\/0x[0-9a-fA-F]{40}\)"\)$/,
    'a replacement that is a token is named as the token');
  t.ok((await repriced(remapped(remap(REPLACEMENT, null), { disabled: true }), REPLACEMENT)).endsWith(`, "[PriceFeed](https://etherscan.io/address/${REPLACEMENT})")`),
    'the replacement stays named once every market of its network is disabled');
  t.ok((await repriced(remapped(remap(EXPIRED, '2020-01-01T00:00:00.000Z'), { disabled: true }), EXPIRED)).endsWith(`, "${EXPIRED}")`),
    'and one an expired remap states is still not');
});

/*
 * A token the constants also name — COMP, WETH, a V2 token — keeps their name
 * and link, and takes the scale the version read from the chain: a scale the
 * constants had wrong would write its amounts and caps wrong. None of those
 * they keep is wrong, so the version here is.
 */
t.test('a token the constants also name keeps their name, at the version\'s scale', async t => {
  // USDC as every market of the version holds it: another symbol, and 8 decimals
  const rescale = <Token extends { address: string }>(token: Token): Token => (
    token.address.toLowerCase() === USDC_TOKEN ? { ...token, symbol: 'XUSDC', decimals: 8 } : token
  );
  const rescaled = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      markets: network.markets.map(market => ({
        ...market,
        baseAsset:        { ...market.baseAsset, token: rescale(market.baseAsset.token) },
        collateralAssets: market.collateralAssets.map(asset => ({ ...asset, token: rescale(asset.token) })),
      })),
    }),
  });
  const transfer = describedByConstants(USDC_TOKEN, 'transfer(address,uint256)', amountTo(RECIPIENT, '1000000000'));
  t.match(transfer.title, /^Transfer 1000\.00 \[USDC\]/, 'the constants write it at their 6 decimals');
  const cUSDC    = (Eth.wellKnownContractsByNetwork[MAINNET] as any)['cUSDC']['default'].address as string;
  const reserves = describedByConstants(cUSDC, '_reduceReserves(uint256)', defaultAbiCoder.encode([ 'uint256' ], [ 1_000_000_000n ]));
  t.equal(reserves.title, 'Reduce reserves of cUSDC by 1000.00 USDC', 'and so a V2 market\'s reserve reduction of it');

  await readsDescribing([ transfer, reserves ], async () => rescaled);
  t.match(transfer.title, new RegExp(`^Transfer 10\\.00 \\[USDC\\]\\(https://etherscan\\.io/address/${USDC_TOKEN}\\) to `),
    'the version\'s 8 decimals write it as ten, under the constants\' name and link');
  t.equal(reserves.title, 'Reduce reserves of cUSDC by 10.00 USDC', 'and so does a V2 market\'s reserve reduction of it');
  t.equal((Eth.wellKnownContractsByNetwork[MAINNET] as any)[USDC_TOKEN].decimals, 6, 'and the constants are left as they are');
});

/*
 * The registry names the markets, their tokens and their feeds, so the
 * mainnet constants keep, of tokens and feeds, only these: COMP on every
 * chain that has one, which the governance routes find by name; WETH on
 * Ethereum, Optimism and Base, where governance finds it by its alias; ETH
 * and the other underlyings of V2's cTokens; Arbitrum's bridged USDC, which
 * its chain calls USDC, as it does native USDC; and the tokens and the two
 * feeds of Ethereum they write in lowercase, so that the links governance
 * gives them keep their case.
 */
t.test('the mainnet constants hold no token or feed but those kept on purpose', async t => {
  // the underlyings of V2's cTokens, COMP among them
  const V2 = [
    'ZRX', 'DAI', 'BAT', 'SAI', 'REP', 'UNI', 'ETH', 'YFI', 'MKR', 'FEI',
    'COMP', 'WBTC', 'USDC', 'USDT', 'AAVE', 'LINK', 'TUSD', 'USDP', 'SUSHI',
  ];
  // the others of Ethereum they write in lowercase
  const LOWERCASE = [
    'KNC', 'cbBTC', 'stETH', 'USDe', 'tBTC', 'LBTC', 'pumpBTC', 'wstETH', 'cbETH',
    'PriceFeed 0xd72ac1bce9177cfe7aeb5d0516a38c88a64ce0ab', 'PriceFeed 0xff30586cd0f29ed462364c7e81375fc0c71219b1',
  ];
  const isFeed  = (contract: any) => contract[ContractTypeTag] === PriceFeed.tag;
  // an ERC-20, or the pseudo-token ETH, which has decimals and no type
  const isToken = (contract: any) => ERC20.is(contract) || (!(ContractTypeTag in contract) && TokenLike.is(contract));

  const kept: Record<string, any[]> = {};
  for (const [ network, contracts ] of Object.entries(Eth.wellKnownContractsByNetwork)) {
    if (!KnownNetwork.isNameOfTestnet(network as KnownNetwork.Name)) {
      kept[network] = [ ...new Set(Object.values(contracts as Record<string, any>)) ]
        .filter(contract => contract?.address !== undefined && (isFeed(contract) || isToken(contract)));
    }
  }
  const named = Object.fromEntries(Object.entries(kept).map(([ network, contracts ]) => [
    network, contracts.map(contract => isFeed(contract) ? `PriceFeed ${contract.address}` : contract.canonicalName).sort(),
  ]));
  t.same(named, {
    'ethereum-mainnet': [ ...V2, 'WETH', ...LOWERCASE ].sort(),
    'polygon-mainnet':  [ 'COMP' ],
    'arbitrum-mainnet': [ 'COMP', 'USDC.e' ],
    'optimism-mainnet': [ 'COMP', 'WETH' ],
    'base-mainnet':     [ 'COMP', 'WETH' ],
    'scroll-mainnet':   [ 'COMP' ],
    'mantle-mainnet':   [ 'COMP' ],
    'linea-mainnet':    [ 'COMP' ],
    'unichain-mainnet': [ 'COMP' ],
    'ronin-mainnet':    [],
  }, 'on every mainnet, exactly these');
  t.same(kept[MAINNET]!.map(contract => contract.address).filter(address => address !== address.toLowerCase()), [],
    'and every one of Ethereum is written in lowercase, as its links always were');
});

/*
 * Governance describes a proposal against the constants, and again against
 * the registry for every action of the page it answers, wherever an action
 * names a market: as its target, in a bridge's inner actions on another
 * chain, or as an argument of a call to a contract that administers markets.
 * An address neither knows is left as it was.
 */
t.test('every proposal action is described again with the version\'s markets', async t => {
  const NEW_MAINNET = '0x3333333333333333333333333333333333333333';
  const NEW_BASE    = '0x2222222222222222222222222222222222222222';
  const NOBODY      = '0x4444444444444444444444444444444444444444';

  const withNew = (chainId: number, comet: string, contractName: string, deploymentKey: string) =>
    (network: typeof snapshot.networks[number]) => network.chainId !== chainId ? network : {
      ...network,
      markets: [ ...network.markets, {
        ...structuredClone(network.markets[0]!),
        id:            `00000000-0000-4000-8000-00000000${chainId.toString(16).padStart(4, '0')}`,
        deploymentKey,
        contractName,
        isDefault:     false,
        contracts:     { ...network.markets[0]!.contracts, comet: comet as never },
      } ],
    };
  const registry = catalogOf({
    ...snapshot,
    networks: snapshot.networks.map(withNew(1, NEW_MAINNET, 'cMAINv3', 'newmain')).map(withNew(8453, NEW_BASE, 'cNEWv3', 'newbase')),
  });

  const pause  = 'pause(bool,bool,bool,bool,bool)';
  const paused = defaultAbiCoder.encode([ 'bool', 'bool', 'bool', 'bool', 'bool' ], [ true, false, false, false, false ]);
  const messenger = (Eth.wellKnownContractsByNetwork[MAINNET] as any)['BaseL1CrossDomainMessenger']['default'].address;
  const receiver  = (Eth.wellKnownContractsByNetwork['base-mainnet'] as any)['BridgeReceiver']['default'].address;
  const bridged   = defaultAbiCoder.encode(
    [ 'address', 'bytes', 'uint32' ],
    [ receiver, defaultAbiCoder.encode([ 'address[]', 'uint256[]', 'string[]', 'bytes[]' ], [ [ NEW_BASE ], [ 0 ], [ pause ], [ paused ] ]), 0 ],
  );

  /*
   * A market is usually configured through the Configurator, whose address is
   * static: the market it acts on is an argument of the call, and may be one
   * only the registry knows.
   */
  const configurator = (Object.values((Eth.wellKnownContractsByNetwork[MAINNET] as any)['Configurator'])[0] as { address: string }).address;
  const speed        = 'setBaseTrackingSupplySpeed(address,uint64)';
  const speedData    = defaultAbiCoder.encode([ 'address', 'uint64' ], [ NEW_MAINNET, 1000 ]);
  // its upgrade goes through the proxy admin, which the constants call CometAdmin, and its reward token through CometRewards
  const cometAdmin   = (Object.values((Eth.wellKnownContractsByNetwork[MAINNET] as any)['CometAdmin'])[0] as { address: string }).address;
  const cometRewards = (Object.values((Eth.wellKnownContractsByNetwork[MAINNET] as any)['CometRewards'])[0] as { address: string }).address;
  const upgrade      = defaultAbiCoder.encode([ 'address', 'address' ], [ configurator, NEW_MAINNET ]);
  const rewardConfig = defaultAbiCoder.encode([ 'address', 'address' ], [ NEW_MAINNET, COMP ]);

  const actions = [
    describedByConstants(NEW_MAINNET, pause, paused),
    describedByConstants(NOBODY, pause, paused),
    describedByConstants(messenger, 'sendMessage(address,bytes,uint32)', bridged),
    describedByConstants(configurator, speed, speedData),
    describedByConstants(cometAdmin, 'deployAndUpgradeTo(address,address)', upgrade),
    describedByConstants(cometRewards, 'setRewardConfig(address,address)', rewardConfig),
  ];
  const [ onRegistry, onNobody, onBridge, onConfigurator, onCometAdmin, onCometRewards ] = actions;
  t.notMatch([ onConfigurator.title, ...onConfigurator.subtitles ].join(' '), /cMAINv3/,
    'which the constants alone cannot name');
  t.notMatch(onCometAdmin.title, /cMAINv3/, 'nor the market an upgrade deploys');
  t.notMatch(onCometRewards.title, /cMAINv3/, 'nor the market a reward token is set for');
  const before = { nobody: onNobody.title, bridge: onBridge.subtitles.join(' ') };
  t.match(onBridge.title, /^Bridge wrapped actions to Base/, 'the constants decode the bridge');
  t.notMatch(before.bridge, /cNEWv3/, 'but not the market it configures');

  t.equal(await readsDescribing(actions, async () => registry), 1, 'the registry is read once');
  t.match(onRegistry.title, /cMAINv3/, 'a target only the registry describes is named by it');
  t.equal(onNobody.title, before.nobody, 'a target nobody describes is left as it was');
  t.match(onBridge.subtitles.join(' '), /cNEWv3/, 'and a bridged action names the market it configures on the other chain');
  t.match([ onConfigurator.title, ...onConfigurator.subtitles ].join(' '), /cMAINv3/,
    'and an action on the Configurator names the market it configures');
  t.match(onCometAdmin.title, /^Deploy and upgrade new implementation for \[cMAINv3\]/,
    'as an upgrade through the CometAdmin names the market it deploys');
  t.match(onCometRewards.title, /^Set reward token for market \[cMAINv3\]/,
    'and a reward token set through CometRewards the market it is set for');
});

/*
 * The proposal list caches each description as the build that computed it
 * gave it, and an older build wrote the cap of an asset the constants do not
 * know at 18 decimals. Without the registry, every action is described again
 * all the same, against the constants alone.
 */
t.test('without the registry, every action is described again by the constants', async t => {
  const UNKNOWN = '0x7777777777777777777777777777777777777777';
  const NOBODY  = '0x4444444444444444444444444444444444444444';

  const configurator = (Object.values((Eth.wellKnownContractsByNetwork[MAINNET] as any)['Configurator'])[0] as { address: string }).address;
  const addAsset     = 'addAsset(address,(address,address,uint8,uint64,uint64,uint64,uint128))';
  const added        = defaultAbiCoder.encode(
    [ 'address', 'tuple(address,address,uint8,uint64,uint64,uint64,uint128)' ],
    [ USDC, [ UNKNOWN, UNKNOWN, 6, 0, 0, 0, 2_500_000_000_000n ] ],
  );
  const pause  = 'pause(bool,bool,bool,bool,bool)';
  const paused = defaultAbiCoder.encode([ 'bool', 'bool', 'bool', 'bool', 'bool' ], [ true, false, false, false, false ]);

  const onConfigurator = { ...describedByConstants(configurator, addAsset, added), title: 'Add new asset as an older build described it: **supplyCap**: 0.00' };
  const onNobody       = { ...describedByConstants(NOBODY, pause, paused), title: 'as an older build described it' };

  t.equal(await readsDescribing([ onConfigurator, onNobody ], async () => { throw new Error('D1 cannot be reached'); }), 1,
    'the registry is asked once');
  t.equal(onConfigurator.title, describedByConstants(configurator, addAsset, added).title,
    'an action on the Configurator is described again against the constants');
  t.match(onConfigurator.title, /\*\*supplyCap\*\*: 2500000\.00/, 'by this build, which writes the cap at the decimals its configuration states');
  t.equal(onNobody.title, `${NOBODY}.pause(true, false, false, false, false)`, 'and so is every other action');
});

/*
 * A proposal that bridges actions to Arbitrum describes each of them on
 * Arbitrum, where the constants keep COMP and USDC.e alone: the scale of any
 * other token there, such as WBTC's 8 decimals, is the registry version's.
 * While the registry cannot be read, a cap of such a token, or an amount of
 * one bridged, is shown as the call was made, in the token's smallest unit,
 * rather than at a scale that may be wrong: 100000000 is one WBTC, which 18
 * decimals would write as 0.0000000001.
 */
t.test('without the registry, an amount of a token the constants do not scale is shown as it was made', async t => {
  const ARBITRUM  = 'arbitrum-mainnet' as const;
  // checksummed, as a decoded call gives them: WBTC on Arbitrum, and its USDC market's Comet
  const WBTC      = '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f';
  const cUSDCv3   = '0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf';
  const constants = Eth.wellKnownContractsByNetwork as any;
  const inbox     = constants[MAINNET]['ArbitrumInbox']['default'].address as string;
  const receiver  = constants[ARBITRUM]['BridgeReceiver']['default'].address as string;
  const configurator = (Object.values(constants[ARBITRUM]['Configurator'])[0] as { address: string }).address;
  t.notOk(TokenLike.is(lookupInWellKnown({ network: ARBITRUM, address: WBTC as never }, constants)), 'the constants give WBTC on Arbitrum no scale');

  const wrapped = defaultAbiCoder.encode([ 'address[]', 'uint256[]', 'string[]', 'bytes[]' ], [
    [ configurator ],
    [ 0n ],
    [ 'updateAssetSupplyCap(address,address,uint128)' ],
    [ defaultAbiCoder.encode([ 'address', 'address', 'uint128' ], [ cUSDCv3, WBTC, 100_000_000n ]) ],
  ]);
  const ticket = describedByConstants(inbox, 'createRetryableTicket(address,uint256,uint256,address,address,uint256,uint256,bytes)',
    defaultAbiCoder.encode([ 'address', 'uint256', 'uint256', 'address', 'address', 'uint256', 'uint256', 'bytes' ],
      [ receiver, 0n, 0n, RECIPIENT, RECIPIENT, 0n, 0n, wrapped ]));
  const router  = constants[MAINNET]['ArbitrumGatewayRouter']['default'].address as string;
  const UNKNOWN = '0x7777777777777777777777777777777777777777';
  const bridged = describedByConstants(router, 'outboundTransferCustomRefund(address,address,address,uint256,uint256,uint256,bytes)',
    defaultAbiCoder.encode([ 'address', 'address', 'address', 'uint256', 'uint256', 'uint256', 'bytes' ],
      [ UNKNOWN, RECIPIENT, RECIPIENT, 100_000_000n, 0n, 0n, '0x' ]));

  await readsDescribing([ ticket, bridged ], async () => { throw new Error('D1 is down'); });
  t.match(ticket.title, /^Bridge wrapped actions to Arbitrum with /, 'the proposal still bridges its actions to Arbitrum');
  t.match(ticket.subtitles, [ new RegExp(`\\.updateAssetSupplyCap\\("${cUSDCv3}", "${WBTC}", 100000000\\)$`) ],
    'and shows the cap of WBTC as the call was made');
  t.notOk(ticket.subtitles.some(subtitle => subtitle.includes('0.0000000001')), 'never as a ten-billionth of a token');
  t.match(bridged.title, new RegExp(`\\.outboundTransferCustomRefund\\("${UNKNOWN}", "${RECIPIENT}", "${RECIPIENT}", 100000000, 0, 0, 0x\\)$`),
    'and so is an amount bridged of a token the constants do not keep');
});
