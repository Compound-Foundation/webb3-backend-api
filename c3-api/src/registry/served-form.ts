import type {
  BaseAssetV1,
  CollateralAssetV1,
  MarketV1,
  NetworkV1,
  PriceExceptionV1,
  PriceFeedV1,
  RewardAssetV1,
  TokenV1,
} from '../../lib/model/comet-registry.js';
import { jcs } from '../../lib/jcs.js';
import { sha256Hex } from '../../lib/hash.js';

import { servedNetworks } from './catalog.js';

/*
 * What the administrators sign of a version: its served form, the networks
 * and markets the full-snapshot routes serve (servedNetworks), as a frozen
 * projection, and the checksum of its RFC 8785 form (lib/jcs.ts). A client
 * that receives the networks computes the same checksum from them.
 *
 * The projection lists the fields of `schemaVersion` 1 one by one, never by
 * spreading an object, so a field the responses gain later is neither hashed
 * nor signed until a new projection, under a new number, lists it, and the
 * signatures of every version made before it still hold. It leaves out the
 * ids of markets, which every import makes anew. A projection is never read
 * again in another way: a change of what is signed is a new number.
 *
 * snapshotChecksum (repository.ts) stays the cache's own check, of every
 * market the version stores: it is not signed.
 */
const SERVED_SCHEMA_VERSION = 1;

// the projections this release can compute, by their number
const SERVED_SCHEMA_VERSIONS: ReadonlySet<number> = new Set([ SERVED_SCHEMA_VERSION ]);

function tokenOf(token: TokenV1) {
  return { address: token.address, symbol: token.symbol, name: token.name, decimals: token.decimals };
}

function feedOf(feed: PriceFeedV1) {
  return { address: feed.address, decimals: feed.decimals };
}

function baseAssetOf(asset: BaseAssetV1) {
  return {
    token:           tokenOf(asset.token),
    displayName:     asset.displayName,
    isWrappedNative: asset.isWrappedNative,
    priceFeed:       feedOf(asset.priceFeed),
    usdPriceFeed:    asset.usdPriceFeed === null ? null : feedOf(asset.usdPriceFeed),
  };
}

function rewardAssetOf(asset: RewardAssetV1) {
  return {
    token:          tokenOf(asset.token),
    priceFeed:      asset.priceFeed === null ? null : feedOf(asset.priceFeed),
    priceFeedQuote: asset.priceFeedQuote,
  };
}

function collateralOf(asset: CollateralAssetV1) {
  return { assetIndex: asset.assetIndex, token: tokenOf(asset.token), priceFeed: feedOf(asset.priceFeed) };
}

function marketOf(market: MarketV1) {
  return {
    deploymentKey:        market.deploymentKey,
    displayName:          market.displayName,
    slug:                 market.slug,
    contractName:         market.contractName,
    isDefault:            market.isDefault,
    isInstitutional:      market.isInstitutional,
    status:               market.status,
    creationBlock:        market.creationBlock,
    collateralValueQuote: market.collateralValueQuote,
    capabilities: {
      rewards:            market.capabilities.rewards,
      accountRewards:     market.capabilities.accountRewards,
      transactionHistory: market.capabilities.transactionHistory,
    },
    contracts: {
      comet:          market.contracts.comet,
      configurator:   market.contracts.configurator,
      rewards:        market.contracts.rewards,
      bulker:         market.contracts.bulker,
      fauceteer:      market.contracts.fauceteer,
      bridgeReceiver: market.contracts.bridgeReceiver,
    },
    baseAsset:        baseAssetOf(market.baseAsset),
    rewardAsset:      market.rewardAsset === null ? null : rewardAssetOf(market.rewardAsset),
    collateralAssets: market.collateralAssets.map(collateralOf),
  };
}

function exceptionOf(exception: PriceExceptionV1) {
  const common = { kind: exception.kind, priceFeedAddress: exception.priceFeedAddress };
  const tail   = { provenance: exception.provenance, expiresAt: exception.expiresAt };
  switch (exception.kind) {
    case 'zero_price':
      return { ...common, ...tail };
    case 'fixed_price':
      return { ...common, price: { value: exception.price.value, decimals: exception.price.decimals }, ...tail };
    case 'deprecated_price_remap':
      return { ...common, replacementPriceFeed: feedOf(exception.replacementPriceFeed), ...tail };
  }
}

function networkOf(network: NetworkV1, markets: MarketV1[]) {
  return {
    chainId:     network.chainId,
    key:         network.key,
    upstreamKey: network.upstreamKey,
    displayName: network.displayName,
    testnet:     network.testnet,
    presentation: {
      assetDisplayOverrides: network.presentation.assetDisplayOverrides.map(override => ({
        tokenAddress:   override.tokenAddress,
        displayAddress: override.displayAddress,
        symbol:         override.symbol,
        name:           override.name,
      })),
      unwrappedCollateralAssets: network.presentation.unwrappedCollateralAssets.map(asset => ({
        wrappedTokenAddress: asset.wrappedTokenAddress,
        tokenAddress:        asset.tokenAddress,
        symbol:              asset.symbol,
        name:                asset.name,
      })),
    },
    priceExceptions: network.priceExceptions.map(exceptionOf),
    markets:         markets.map(marketOf),
  };
}

/*
 * Projection v1 of a version's networks, in the order they are served: the
 * networks that serve a market, each with the markets it serves.
 */
function servedFormV1(networks: NetworkV1[]): unknown {
  return servedNetworks({ networks })
    .map(({ network, markets }) => networkOf(network, markets));
}

/*
 * The checksum a signed message names, as 64 lowercase hex digits without
 * `0x`, which is how D1 stores it; the message carries it with the prefix.
 */
async function servedChecksum(networks: NetworkV1[]): Promise<string> {
  return sha256Hex(jcs(servedFormV1(networks)));
}

export { SERVED_SCHEMA_VERSION, SERVED_SCHEMA_VERSIONS, servedChecksum, servedFormV1 };
