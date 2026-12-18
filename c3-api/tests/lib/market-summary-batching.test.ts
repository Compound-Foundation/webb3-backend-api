import t, { Test } from 'tap';

import * as Debug    from '../../lib/debug-log.js';
import * as Flags    from '../../lib/flags.js';
import * as jsonRpc  from '../../lib/json-rpc.js';
import { BigNumber } from '../../lib/bignumber.js';
import { BigFixnum } from '../../lib/bigfixnum.js';

import * as Evaluator  from '../../lib/symbolic/evaluator.js';
import { MemoryCache } from '../../lib/symbolic/cache.js';

import * as evm     from '../../lib/computations/evm.js';
import * as comet   from '../../lib/computations/comet.js';
import * as market  from '../../lib/computations/market.js';
import * as rewards from '../../lib/computations/rewards.js';

import * as marketHandlers from '../../src/market.js';
import {
  AllContracts,
  AllNetworks,
  type Context,
  type MarketRouteData,
} from '../../src/router.js';

import { consoleLines } from '../util/console.js';
import { type Call, type FakeNode, fakeNode, serve } from '../util/fake-node.js';
import { packedCount, readsOf } from '../util/multicall.js';
import { fixtureCatalog, loadRegistrySnapshotFixture } from '../util/registry-fixture.js';
import { REGISTRY_KEYS } from '../util/summary-registry-fields.js';

import '../../shim/node-self.js';

/*
 * The summary and the rewards of every market, on the real evaluator against
 * a fake node, counting what reaches the node. Each request to the node
 * provider proxy is a subrequest, of which a Worker invocation has a budget
 * (README, "Workers Plan"), so what the summary of every market costs has to
 * grow with the networks, not with the markets.
 *
 * This is where their batching is counted, and only here: what the route asks
 * the node is the cost that matters, however the handler and the evaluator
 * share the work out between them.
 *
 * It is also where one market's read failing at the node meets the real
 * computations: a price feed that reverts is that market's answer, and a call
 * the node did not serve fails the summary and the history, as does a request
 * the node provider failed, both as a request the node did not serve.
 */
const flags = Flags.parseWithDefaults(process.env);
const debug = Debug.MakeLogger([]).configure(process.env);

const snapshot = loadRegistrySnapshotFixture();
const catalog  = fixtureCatalog(snapshot);

const LATEST = { number: 30_000_000, timestamp: 1_790_000_000 };
const USDC   = '0xc3d688b66703497daa19211eedff47f25384cdc3';
const WBTC   = '0xe85dc543813b8c2cfeaac371517b925a166a9293';

/*
 * The error the node answers a call to a Comet with instead of its result,
 * if any, by the Comet called, the function, and its argument where it
 * takes one: an asset's index, a feed or a token. Addresses are lowercase.
 */
type Fault = (comet: string, fragment: string, argument: string | undefined) => { code: number, message: string, data?: string } | undefined;

// the registry version's description of a Comet's market
const marketOf = (comet: string) => catalog.markets().find(entry => entry.comet.address.toLowerCase() === comet)!.comet.registry.market;

/*
 * The prices the node answers, at eight decimals, where they are not 1.0:
 * BTC / USD, through which the version prices the base asset of WBTC's market
 * in USD, so that its base_usd_price shows which feed was read.
 */
const PRICES = new Map<string, number>([
  [ marketOf(WBTC).baseAsset.usdPriceFeed!.address, 8_610_669_000_000 ], // BTC / USD: 86106.69
]);

/*
 * The node of the fixture at LATEST, which answers the prices above and, in
 * place of a call's result, the error `fault` answers it with.
 */
function nodeOf(fault: Fault = () => undefined): FakeNode {
  return fakeNode(snapshot, LATEST, {
    answer: ({ comet, name, argument }) => fault(comet, name, argument)
      ?? (name === 'getPrice' && PRICES.has(argument!) ? [ PRICES.get(argument!) ] : undefined),
  });
}

function everyMarket(): MarketRouteData {
  return { apiHost: '', nodeHost: 'node.test', nodeKey: 'key', network: AllNetworks, contract: AllContracts, catalog, queryParams: new URLSearchParams() };
}

/*
 * What the router hands a market handler: the evaluator it makes for the
 * route, with ROUTE_EVALUATOR_FLAGS. Every evaluation the handler starts is
 * kept in `evaluations`: a summary that one network fails, or a history that
 * one market fails, answers without waiting for the others, and a test waits
 * for them, so none of them asks a node after it ends.
 */
function context(evaluations: Promise<unknown>[] = []): Context {
  const cache     = new MemoryCache({}, [ BigFixnum.JsonReviver, BigNumber.JsonReviver ]);
  const evaluator = Evaluator.instantiate(
    { ...evm, ...comet, ...market, ...rewards } as any,
    { cache, debug, flags: { ...flags, ...Flags.ROUTE_EVALUATOR_FLAGS } },
  );
  // a handler takes evaluate off the evaluator, so the evaluations are kept where it reads it
  const evaluate = evaluator.evaluate;
  evaluator.evaluate = (redex => {
    const evaluation = evaluate(redex);
    evaluations.push(evaluation);
    return evaluation;
  }) as typeof evaluate;
  return { flags, evaluator } as unknown as Context;
}

// how `handler` failed over every market, once every evaluation it started has ended, and no more start
async function failureOf(node: FakeNode, t: Test, handler: typeof marketHandlers.latestSummary): Promise<unknown> {
  serve(t, node);
  const evaluations: Promise<unknown>[] = [];
  const failure = await handler(everyMarket(), context(evaluations)).then(
    () => null,
    (error: unknown) => error,
  );
  // a market of the history starts only once its network's block is read, which can be after the route failed
  for (let waited = -1; waited !== evaluations.length;) {
    waited = evaluations.length;
    await Promise.allSettled(evaluations);
  }
  return failure;
}

const NETWORKS = [ ...new Set(catalog.markets().map(entry => entry.network)) ];

// what the route asked the node of a network
const requestsOf = (node: FakeNode, network: string) => node.requests.filter(request => request.network === network);

t.test('the summary of every market makes four node requests per network', async t => {
  const node = nodeOf();
  serve(t, node);

  const response = await marketHandlers.latestSummary(everyMarket(), context());
  const body = await response.json() as Array<{ status: string }>;

  t.equal(response.status, 200);
  t.equal(body.length, catalog.markets().length, 'every market is answered');
  t.ok(body.every(entry => entry.status === 'success'));

  const networks = [ ...new Set(catalog.markets().map(entry => entry.network)) ];
  for (const network of networks) {
    const requests = node.requests.filter(request => request.network === network);
    t.equal(requests.length, 4, `${network}: the latest block, then three rounds of reads, whatever its market count`);
  }
  t.equal(node.requests.length, 4 * networks.length);

  for (const { network, calls } of node.requests) {
    const distinct = new Set(calls.map(({ method, params }) => JSON.stringify([ method, params ])));
    t.equal(distinct.size, calls.length, `${network}: no call is sent twice in one batch`);
  }
  t.strictSame(node.requests.map(({ sent }) => sent), node.requests.map(({ calls }) => packedCount(calls)),
    'and the reads of each block go in one call of Multicall3');
});

/*
 * The rewards of a market are read in one round once the block is known:
 * each APR reads the base price it divides by beside the reward price and the
 * rates (rewards-apr.ts), not in a round of its own once they are in.
 */
t.test('the rewards of every market make two node requests per network', async t => {
  const node = nodeOf();
  serve(t, node);

  const response = await marketHandlers.rewardsDappData(everyMarket(), context());
  t.equal(response.status, 200);

  const rewarded = catalog.markets().filter(entry => entry.comet.registry.market.capabilities.rewards);
  const networks = [ ...new Set(rewarded.map(entry => entry.network)) ];
  for (const network of networks) {
    const requests = node.requests.filter(request => request.network === network);
    t.equal(requests.length, 2, `${network}: the latest block, then one round of reads, whatever its market count`);
  }
  t.equal(node.requests.length, 2 * networks.length);

  // a market whose APRs divide by the USD price of its base asset, as the rewards summary reads them
  const wbtc = rewarded.find(entry => entry.comet.address.toLowerCase() === WBTC)!;
  node.requests.length = 0;
  const summary = await marketHandlers.latestRewardsSummary({ ...everyMarket(), network: wbtc.network, contract: wbtc.comet }, context());
  t.equal(summary.status, 200);
  t.equal(node.requests.length, 2, 'and so does the rewards summary of one market');
});

/*
 * The rewards of every market cost the same per network. A reward feed that
 * quotes a market's base asset — mainnet's WETH market values COMP in ETH —
 * is converted to USD with one more price, read beside the reward price, not
 * in a round of its own once the rates are in: mainnet takes as many
 * requests as Base, which has no such market.
 */
t.test('the rewards of every market convert a reward price to USD in no round of its own', async t => {
  const node = nodeOf();
  serve(t, node);

  const response = await marketHandlers.rewardsDappData(everyMarket(), context());
  const body = await response.json() as Array<{ status: string }>;

  t.equal(response.status, 200);
  t.equal(body.length, catalog.markets().filter(entry => entry.comet.registry.market.capabilities.rewards).length,
    'every market with rewards is answered');
  t.ok(body.every(entry => entry.status === 'success'));

  const weth = catalog.marketsOn('ethereum-mainnet').find(entry => entry.deploymentKey === 'weth')!.comet.registry.market;
  const priceRead = (feed: string) => JSON.stringify([ weth.contracts.comet, `0x41976e09${feed.slice(2).padStart(64, '0')}` ]);
  const reads = (request: { calls: Call[] }) => request.calls
    .filter(({ method }) => method === 'eth_call')
    .map(({ params: [ { to, data } ] }) => JSON.stringify([ to.toLowerCase(), data ]));
  const converted = node.requests.find(request => reads(request).includes(priceRead(weth.rewardAsset!.priceFeed!.address)));
  t.ok(converted !== undefined && reads(converted).includes(priceRead(weth.baseAsset.usdPriceFeed!.address)),
    'the USD price of WETH is read in the request that reads COMP in ETH');

  const requestsOn = (network: string) => node.requests.filter(request => request.network === network).length;
  t.equal(requestsOn('ethereum-mainnet'), requestsOn('base-mainnet'), 'and mainnet makes as many requests as Base');

  for (const { network, calls } of node.requests) {
    const distinct = new Set(calls.map(({ method, params }) => JSON.stringify([ method, params ])));
    t.equal(distinct.size, calls.length, `${network}: no call is sent twice in one batch`);
  }
});

t.test('a price feed that reverts is one market\'s error, and the rest are answered', async t => {
  serve(t, nodeOf((comet, fragment) => (
    comet === WBTC && fragment === 'getPrice' ? { code: 3, message: 'execution reverted', data: '0x' } : undefined
  )));
  const response = await marketHandlers.latestSummary(everyMarket(), context());
  t.equal(response.status, 200);
  const body = await response.json() as Array<{ comet: { address: string }, status: string }>;
  t.equal(body.length, catalog.markets().length, 'every market is answered');
  t.same(
    body.filter(entry => entry.status !== 'success').map(entry => [ entry.comet.address.toLowerCase(), entry.status ]),
    [ [ WBTC, 'error' ] ],
    'the market whose feeds revert as an error, and every other one as read',
  );
});

/*
 * The node provider proxy fails a request outright when no provider served
 * its calls: 503, and how long to wait before asking again. The summary reads
 * a network in a request a round, and the history each market in requests of
 * its own; either way, a request with one market's calls that the proxy
 * failed so, or one call the node did not serve, fails every market, as a
 * request the node did not serve, which a route answers 503 with the seconds
 * the proxy asked to wait. A read that reverts, where it is no price, fails
 * every market as a fault, which a route answers 500.
 */
const FAILING = [ [ 'the summary', marketHandlers.latestSummary ], [ 'the history', marketHandlers.historicalSummary ] ] as const;

for (const [ route, handler ] of FAILING) {
  t.test(`${route}: a market whose request or call the node did not serve fails every market, as a request the node did not serve`, async t => {
    const node    = nodeOf();
    const failure = await failureOf({
      ...node,
      fetch: async (input: string | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const calls   = [ await request.clone().json() as Call | Call[] ].flat().flatMap(call => readsOf(call) as Call[]);
        return calls.some(call => call.params[0]?.to?.toLowerCase() === WBTC)
          ? new Response('upstream error', { status: 503, headers: { 'Retry-After': '5' } })
          : node.fetch(request);
      },
    }, t, handler);
    t.ok(jsonRpc.isNotServed(failure), 'a request of WBTC\'s market failed');
    t.same([ (failure as jsonRpc.NotServed).status, (failure as jsonRpc.NotServed).retryAfter ], [ 503, 5 ],
      'with the status the proxy answered, and the seconds it asked to wait, for a route to pass on');
    t.ok(node.requests.some(({ calls }) => calls.some(call => call.method === 'eth_call')), 'while the other markets were read');

    const read = await failureOf(nodeOf((comet, fragment) => (
      comet === WBTC && fragment === 'totalSupply' ? { code: -32000, message: 'header not found' } : undefined
    )), t, handler);
    t.match((read as Error | null)?.message, /header not found/);
    t.ok(jsonRpc.isNotServed(read), 'and so did one call of it');
  });

  t.test(`${route}: a read of one market that reverts fails every market, as a fault`, async t => {
    const failure = await failureOf(nodeOf((comet, fragment) => (
      comet === WBTC && fragment === 'totalSupply' ? { code: 3, message: 'execution reverted', data: '0x' } : undefined
    )), t, handler);
    t.match((failure as Error | null)?.message, /execution reverted/);
    t.notOk(jsonRpc.isNotServed(failure), 'not as a request the node did not serve: a route answers it 500');
  });
}

// a market of the summary as the route answers it, in JSON
type Summary = {
  comet: { address: string },
  [field: string]: unknown,
};

// the summary of every market, as the route answers it from `node`
async function summaryFrom(t: Test, node: FakeNode): Promise<Summary[]> {
  serve(t, node);
  const response = await marketHandlers.latestSummary(everyMarket(), context());
  t.equal(response.status, 200, 'the summary is answered');
  return await response.json() as Summary[];
}

const entryOf = (summary: Summary[], comet: string) => summary.find(entry => entry.comet.address.toLowerCase() === comet)!;
const without = (entry: object, ...fields: string[]) => Object.fromEntries(Object.entries(entry).filter(([ field ]) => !fields.includes(field)));

const REVERT = { code: 3, message: 'execution reverted', data: '0x' };

const USDT = '0x3afdc9bca9213a35503b077a6072f3d0d5ab0840';
const WETH = '0xa17581a9e3356d9a858b789d68b4d866e593ae94';
const AERO = '0x784efeb622244d2348d4f2522f8860b96fbece89';

/*
 * Has the node answer WBTC / BTC, the base price of WBTC's market, at
 * 0.9984988 for the length of a test, so that its base_price shows which
 * feed was read.
 */
function pricingWbtcInBtc(t: Test): void {
  const feed = marketOf(WBTC).baseAsset.priceFeed.address;
  PRICES.set(feed, 99_849_880);
  t.teardown(() => { PRICES.delete(feed); });
}

const describedOf = (entry: Summary) => Object.fromEntries(Object.entries(entry).filter(([ field ]) => (REGISTRY_KEYS as readonly string[]).includes(field)));

// a fixture market has no slug, so the version's keys are these, in the order the summary writes them
const VERSION_KEYS = REGISTRY_KEYS.filter(key => key !== 'slug');

const answered = [
  'chain_id', 'comet', ...VERSION_KEYS, 'status', 'borrow_apr', 'supply_apr',
  'total_borrow_value', 'total_supply_value', 'total_collateral_value', 'utilization', 'base_usd_price', 'base_price',
  'collateral_asset_symbols', 'collaterals',
];

const USDC_COMET = {
  address: '0xc3d688B66703497DAA19211EEdff47f25384cdc3',
  rewards: '0x1B0e765F6224C21223AeA2af16c1C46E38885a40',
  bulker:  '0xa397a8C2086C554B531c02E29f3291c9704B00c7',
};
const USDC_FIELDS = {
  deployment_key:    'usdc',
  display_name:      'USDC',
  base_asset_name:   'USD Coin',
  is_wrapped_native: false,
  is_default:        true,
  is_institutional:  false,
};
const WETH_COMET = {
  address: '0xA17581A9E3356d9A858b789D68B4d866e593aE94',
  rewards: '0x1B0e765F6224C21223AeA2af16c1C46E38885a40',
  bulker:  '0xa397a8C2086C554B531c02E29f3291c9704B00c7',
};
const WETH_FIELDS = {
  deployment_key:    'weth',
  display_name:      'ETH',
  base_asset_name:   'Ether',
  is_wrapped_native: true,
  is_default:        false,
  is_institutional:  false,
};

/*
 * Beside what was read of each market, the summary answers what its registry
 * version says of it, as /registry/v1/active serves the market: the rewards
 * contract and the bulker beside its Comet, then its keys and labels, before
 * its status. Right after the base asset's USD price it answers the base
 * price its totals are valued at: the same number on a market quoted in USD,
 * which reads both through its base feed, and WBTC in BTC on the WBTC
 * market, whose USD price is that of BTC. Each form of the route answers a
 * market alike.
 */
t.test('each market of the summary has what its version says of it, and its base price, in every form', async t => {
  const node = nodeOf();
  serve(t, node);
  pricingWbtcInBtc(t);

  const every = await (await marketHandlers.latestSummary(everyMarket(), context())).json() as Summary[];
  t.equal(every.length, catalog.markets().length, 'every market is answered');
  for (const { network, deploymentKey, comet } of catalog.markets()) {
    const entry = entryOf(every, comet.address.toLowerCase());
    t.strictSame(Object.keys(entry), answered, `${network} ${deploymentKey}: what the version says after its Comet, and the base price after the USD price`);
  }
  const usdc = entryOf(every, USDC);
  t.equal(JSON.stringify(usdc.comet), JSON.stringify(USDC_COMET), 'mainnet USDC: its Comet, then its rewards contract and its bulker');
  t.strictSame(describedOf(usdc), USDC_FIELDS, 'mainnet USDC: its keys and labels');
  const weth = entryOf(every, WETH);
  t.equal(JSON.stringify(weth.comet), JSON.stringify(WETH_COMET), 'mainnet WETH: its Comet, then its rewards contract and its bulker');
  t.strictSame(describedOf(weth), WETH_FIELDS, 'mainnet WETH: its keys and labels');
  t.strictSame([ entryOf(every, WBTC).base_price, entryOf(every, WBTC).base_usd_price ], [ '0.9984988', '86106.69' ],
    'the WBTC market: its base price, WBTC in BTC, beside the price of BTC in USD');

  const asked = node.requests.length;
  const mainnet = await (await marketHandlers.latestSummary({ ...everyMarket(), network: 'ethereum-mainnet' }, context())).json() as Summary[];
  t.equal(JSON.stringify(mainnet), JSON.stringify(every.filter(entry => entry.chain_id === 1)),
    'the summary of a network answers each of its markets alike');

  const wbtc  = catalog.marketAt('ethereum-mainnet', WBTC)!.comet;
  const alone = await (await marketHandlers.latestSummary({ ...everyMarket(), network: 'ethereum-mainnet', contract: wbtc }, context())).json() as Summary[];
  t.equal(JSON.stringify(alone), JSON.stringify([ entryOf(every, WBTC) ]), 'and so does the summary of one market, a list of it alone');
  t.equal(node.requests.length - asked, 8, 'four node requests each, as before');
});

/*
 * What the version says of a market needs nothing read, so a market whose
 * prices revert answers it as any other. Its base price is there wherever it
 * was read: on a partial market, and on an error its USD price alone made.
 */
t.test('a market whose prices revert answers what its version says of it, and its base price where it was read', async t => {
  consoleLines(t, [ 'warn' ]);
  pricingWbtcInBtc(t);
  // the feed that reverts on each of three markets
  const feeds = new Map<string, string>([
    [ WBTC, marketOf(WBTC).baseAsset.usdPriceFeed!.address ],        // BTC / USD: its USD price alone fails
    [ WETH, marketOf(WETH).baseAsset.priceFeed.address ],            // its base feed: its base price fails
    [ USDC, marketOf(USDC).collateralAssets[0]!.priceFeed.address ], // COMP / USD: one of its collaterals fails
  ]);
  const summary = await summaryFrom(t, nodeOf((comet, fragment, argument) => (
    fragment === 'getPrice' && argument === feeds.get(comet) ? REVERT : undefined
  )));

  const usdc = entryOf(summary, USDC);
  t.equal(JSON.stringify(usdc.comet), JSON.stringify(USDC_COMET), `mainnet USDC, ${usdc.status}: its Comet, its rewards contract and its bulker`);
  t.strictSame(describedOf(usdc), USDC_FIELDS, `mainnet USDC, ${usdc.status}: its keys and labels`);
  const errored = entryOf(summary, WETH);
  t.equal(JSON.stringify(errored.comet), JSON.stringify(WETH_COMET), `mainnet WETH, ${errored.status}: its Comet, its rewards contract and its bulker`);
  t.strictSame(describedOf(errored), WETH_FIELDS, `mainnet WETH, ${errored.status}: its keys and labels`);

  const wbtc = entryOf(summary, WBTC);
  t.match(wbtc, { status: 'error', base_price: '0.9984988' }, 'WBTC, an error of its USD price: its base price');
  t.notOk('base_usd_price' in wbtc, 'without the USD price that reverted');
  const weth = entryOf(summary, WETH);
  t.match(weth, { status: 'error', base_usd_price: '1.0' }, 'WETH, an error of its base price: its USD price');
  t.notOk('base_price' in weth || 'total_supply_value' in weth, 'without the base price that reverted, nor the totals made of it');
  t.match(entryOf(summary, USDC), { status: 'partially', base_price: '1.0', base_usd_price: '1.0' }, 'USDC, partial: both prices');
});

/*
 * A contract or a slug the version has none of, which /registry/v1/active
 * answers as null, is left out, as the summary leaves out whatever it cannot
 * give. A slug the version has is answered, between whether the base asset
 * wraps the chain's own token and whether the market is the default.
 */
t.test('a market whose version has no rewards contract, no bulker or no slug leaves it out', async t => {
  // USDC's market without a bulker, AERO's without a rewards contract, WETH's with neither, and USDT's institutional, with a slug
  const version = {
    ...snapshot,
    networks: snapshot.networks.map(network => ({
      ...network,
      markets: network.markets.map(entry => ({
        ...entry,
        ...(entry.contracts.comet === USDT ? { slug: 'usdt-institutional', isInstitutional: true } : {}),
        contracts: {
          ...entry.contracts,
          ...([ USDC, WETH ].includes(entry.contracts.comet!) ? { bulker: null } : {}),
          ...([ AERO, WETH ].includes(entry.contracts.comet!) ? { rewards: null } : {}),
        },
      })),
    })),
  };
  serve(t, nodeOf());
  const response = await marketHandlers.latestSummary({ ...everyMarket(), catalog: fixtureCatalog(version) }, context());
  t.equal(response.status, 200, 'the summary is answered');
  const summary = await response.json() as Summary[];

  const keysOf = (comet: string) => Object.keys(entryOf(summary, comet).comet);
  t.strictSame(keysOf(USDC), [ 'address', 'rewards' ], 'USDC: its Comet and its rewards contract');
  t.strictSame(keysOf(AERO), [ 'address', 'bulker' ], 'AERO: its Comet and its bulker');
  t.strictSame(keysOf(WETH), [ 'address' ], 'WETH: its Comet alone');
  const others = summary.filter(entry => ![ USDC, AERO, WETH ].includes(entry.comet.address.toLowerCase()));
  t.strictSame(others.map(entry => Object.keys(entry.comet)), others.map(() => [ 'address', 'rewards', 'bulker' ]), 'and every other market all three');

  const usdt = entryOf(summary, USDT);
  t.strictSame(Object.keys(usdt).slice(2, 9),
    [ 'deployment_key', 'display_name', 'base_asset_name', 'is_wrapped_native', 'slug', 'is_default', 'is_institutional' ],
    'USDT: its slug after whether its base asset wraps the chain\'s own token');
  t.match(usdt, { slug: 'usdt-institutional', is_institutional: true }, 'as the version has it, in its institutional section');
  const rest = summary.filter(entry => entry !== usdt);
  t.strictSame(rest.map(entry => 'slug' in entry), rest.map(() => false), 'and no other market has a slug');
  t.strictSame(summary.map(entry => entry.status), summary.map(() => 'success'), 'each market a success all the same');
});

/*
 * The summary keeps in its cache only what it read, and keys it without the
 * labels of the market (catalog.ts, marketDigest): a version that changes
 * only a label is answered at once, from the summary already cached.
 */
t.test('a version that changes only a label is answered at once, from the summary already cached', async t => {
  const node = nodeOf();
  serve(t, node);
  const cached = context();
  const before = await (await marketHandlers.latestSummary(everyMarket(), cached)).json() as Summary[];

  const relabeled = {
    ...snapshot,
    registryVersion: { ...snapshot.registryVersion, id: 'relabeled', checksum: 'f'.repeat(64) },
    networks: snapshot.networks.map(network => ({
      ...network,
      markets: network.markets.map(entry => entry.contracts.comet !== USDC ? entry : {
        ...entry, displayName: 'USDC-cr', baseAsset: { ...entry.baseAsset, displayName: 'USD Coin (Circle)' },
      }),
    })),
  };
  const asked = node.requests.length;
  const after = await (await marketHandlers.latestSummary({ ...everyMarket(), catalog: fixtureCatalog(relabeled) }, cached)).json() as Summary[];

  const networks = new Set(catalog.markets().map(entry => entry.network)).size;
  t.equal(node.requests.length - asked, networks, 'the summary is read from the cache: only the latest block of each network is asked for');
  t.match(entryOf(after, USDC), { display_name: 'USDC-cr', base_asset_name: 'USD Coin (Circle)' }, 'and USDC\'s market answers its new labels');
  t.strictSame(without(entryOf(after, USDC), 'display_name', 'base_asset_name'), without(entryOf(before, USDC), 'display_name', 'base_asset_name'),
    'and everything else as before');
});

/*
 * A market whose base asset could not be priced is an error, and answers
 * every field that does not need the price it lacks. The Comet of WBTC's
 * market prices its totals with WBTC / BTC, and the version its base asset
 * in USD with BTC / USD: without the first, it answers all but its base
 * price and its totals. One feed prices both on USDC's market, which answers
 * all but its totals and both its prices.
 */
t.test('a market whose base feed reverts answers every field it can', async t => {
  const reading = await summaryFrom(t, nodeOf());
  // the warnings the summary logs, kept out of the test's output
  consoleLines(t, [ 'warn' ]);
  const feeds = new Map([ WBTC, USDC ].map(comet => [ comet, marketOf(comet).baseAsset.priceFeed.address ]));
  const reverting = await summaryFrom(t, nodeOf((comet, fragment, argument) => (
    fragment === 'getPrice' && argument === feeds.get(comet) ? REVERT : undefined
  )));

  const wbtc = entryOf(reverting, WBTC);
  t.strictSame(wbtc, { ...without(entryOf(reading, WBTC), 'total_borrow_value', 'total_supply_value', 'base_price'), status: 'error', message: 'execution reverted' },
    'WBTC: an error, and every field as read but its totals and its base price');
  t.strictSame(Object.keys(wbtc), [
    'chain_id', 'comet', ...VERSION_KEYS, 'status', 'message', 'borrow_apr', 'supply_apr', 'total_collateral_value',
    'utilization', 'base_usd_price', 'collateral_asset_symbols', 'collaterals',
  ], 'WBTC: its message after its status');
  t.equal(wbtc.base_usd_price, '86106.69', 'WBTC: its USD price, which is the price of BTC');

  const usdc = entryOf(reverting, USDC);
  t.strictSame(usdc, { ...without(entryOf(reading, USDC), 'total_borrow_value', 'total_supply_value', 'base_usd_price', 'base_price'), status: 'error', message: 'execution reverted' },
    'USDC: an error, and every field as read but its totals and its prices');
  t.strictSame(Object.keys(usdc), [
    'chain_id', 'comet', ...VERSION_KEYS, 'status', 'message', 'borrow_apr', 'supply_apr', 'total_collateral_value',
    'utilization', 'collateral_asset_symbols', 'collaterals',
  ], 'USDC: its message after its status');

  const others = (summary: Summary[]) => summary.filter(entry => ![ WBTC, USDC ].includes(entry.comet.address.toLowerCase()));
  t.strictSame(others(reverting), others(reading), 'and every other market as read');
});

/*
 * Where the base feed the version names reverts, a market's base asset is
 * priced through the feed its Comet names at the block: USDC's here, a
 * market quoted in USD, so its USD price too. Asking the Comet for that feed,
 * and reading it, takes two rounds after the one that reverted, which the
 * summary takes anyway for the collateral, so no network sends another
 * request. The rewards are read in one round, so the network of such a
 * market takes two more.
 */
t.test('a base feed that reverts is read through the Comet\'s in the requests the summary makes anyway', async t => {
  const own   = marketOf(USDC).baseAsset.priceFeed.address;
  const OTHER = '0x2222222222222222222222222222222222222222';
  // USDC's Comet names OTHER for its base asset, which answers 2.0, where the feed the version names reverts
  const fallingBack = () => fakeNode(snapshot, LATEST, {
    answer: ({ comet, name, argument }) => {
      if (comet === USDC && name === 'baseTokenPriceFeed') {
        return [ OTHER ];
      }
      if (comet === USDC && name === 'getPrice' && (argument === own || argument === OTHER)) {
        return argument === own ? 'revert' : [ 200_000_000 ];
      }
      return name === 'getPrice' && PRICES.has(argument!) ? [ PRICES.get(argument!) ] : undefined;
    },
  });

  const reading = await summaryFrom(t, nodeOf());
  const node    = fallingBack();
  const summary = await summaryFrom(t, node);
  t.strictSame(entryOf(summary, USDC), {
    ...entryOf(reading, USDC),
    total_borrow_value:     '200.0',
    total_supply_value:     '200.0',
    base_usd_price:         '2.0',
    base_price:             '2.0',
  }, 'USDC: a success, its totals and both prices at the 2.0 of the feed its Comet names');
  const others = (entries: Summary[]) => entries.filter(entry => entry.comet.address.toLowerCase() !== USDC);
  t.strictSame(others(summary), others(reading), 'and every other market as read');

  for (const network of NETWORKS) {
    t.equal(requestsOf(node, network).length, 4, `${network}: four requests, as without the revert`);
  }
  for (const { network, calls } of node.requests) {
    const distinct = new Set(calls.map(({ method, params }) => JSON.stringify([ method, params ])));
    t.equal(distinct.size, calls.length, `${network}: no call is sent twice in one batch`);
  }

  const rewarding = fallingBack();
  serve(t, rewarding);
  const rewards = await marketHandlers.rewardsDappData(everyMarket(), context());
  t.equal(rewards.status, 200);
  t.ok((await rewards.json() as Array<{ status: string }>).every(entry => entry.status === 'success'), 'the rewards of every market are answered');
  const requestsOn = (network: string) => rewarding.requests.filter(request => request.network === network).length;
  t.equal(requestsOn('ethereum-mainnet'), 4, 'the rewards of USDC\'s network take two requests more');
  t.equal(requestsOn('base-mainnet'), 2, 'and those of another network none');
});
