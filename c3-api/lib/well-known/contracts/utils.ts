import { defaultAbiCoder, Result } from '@ethersproject/abi';
import { BigFixnum } from '../../bigfixnum.js';
import { BigNumber } from '../../bignumber.js';

import * as governance from '../../model/governance.js';

import * as Eth      from '../../eth-constants.js';
import * as Fallible from '../../fallible/fallible.js';

import { setConfigurationFunctionArgTypes } from '../signatures.js';

import * as KnownNetwork from '../networks/network.js';

import type * as Type from '../../type-utilities.js';

// TODO(jordan): refactor 'types' into actual modules
import {
  Contract,
  //
  Comet,
  ERC20,
  CTokenv2,
  PriceFeed,
  TokenLike,
  PseudoToken,
  UntypedContract,
  //
  ContractLocation,
  ContractTypeTag,
  StandaloneContract,
  //
  hasCreationTimestamp,
} from './types.js';
import { wellKnownENSHashes } from '../ens-hashes.js';

import type { ResolvedMarket } from '../../model/registry-lookup.js';
import { feedContract, tokenContract } from '../../model/registry-contracts.js';

export {
  Contract,
  //
  Comet,
  ERC20,
  CTokenv2,
  PriceFeed,
  TokenLike,
  PseudoToken,
  //
  UntypedContract,
  ContractLocation,
  StandaloneContract,
  //
  hasCreationTimestamp,
};

/*
 * Contract_For filters a union of Contracts to those within a network,
 * and optionally also filters on name, address, and alias.
 */
type Contracts_For<
  Contracts extends StandaloneContract,
  Network   extends KnownNetwork.Name,
  Name      extends string = any,
  Address   extends string = any,
  Alias     extends string = any,
> = (
  Contracts_FilterByAlias<
    Extract<Contracts, {
      network: Network
      address: Address,
      canonicalName: Name,
    }>,
    Alias
  >
);

/*
 * Contracts_FilterByAlias filters a union of Contracts to only those
 * whose possible selectedAlias union contains the given alias(es).
 */
type Contracts_FilterByAlias<
  Contracts extends StandaloneContract,
  Alias     extends string,
> = (
  // if no alias is specified, or if it is `any`, do not filter.
  unknown extends Alias ? Contracts
  // otherwise...
  : { [Address in Contracts['address']]: (
        Alias extends Extract<Contracts, { address: Address }>['selectedAlias']
          ? Type.Merge<(Extract<Contracts, { address: Address }> & { selectedAlias?: Alias })>
          : never
      )
    }[Contracts['address']]
);

/*
 * StaticWellKnownContracts is a constant mapping containing all
 * well-known contracts, addressable by any of:
 *    [network][address]
 *    [network][canonicalName][alias]     case-insensitive
 *    [network][canonicalName][address]   case-insensitive
 */
type StaticWellKnownContracts<
  Contracts extends readonly StandaloneContract[]
> = Type.Merge<{
  [Network in Contracts[number]['network']]: Type.Merge<(
    & { [Address in Addresses_For<Contracts[number], Network> as Address | Lowercase<Address>]:
          Contracts_For<Contracts[number], Network, any, Address>
      }
    & { [Name in Contracts_For<Contracts[number], Network>['canonicalName']]: Type.Merge<(
          & { [Address in Addresses_For<Contracts[number], Network, Name> as Address | Lowercase<Address>]:
                Contracts_For<Contracts[number], Network, Name, Address>;
            }
          & { [Alias in Aliases_For<Contracts[number], Network, Name> as Alias | Lowercase<Alias>]:
                Contracts_For<Contracts[number], Network, Name, any, Alias>;
            }
        )>
      }
  )>;
}>;

type Addresses_For<
  Contracts extends StandaloneContract,
  Network   extends KnownNetwork.Name,
  Name      extends string = any,
> = (
  | Contracts_For<Contracts, Network, Name>['address']
);

type Aliases_For<
  Contracts extends StandaloneContract,
  Network   extends KnownNetwork.Name,
  Name      extends string = any,
> = (
  | Contracts_For<Contracts, Network, Name>['aliases'][number]
);

/*
 *
 */
function StaticWellKnownContracts<
    Contracts extends readonly Contract[]
  >
  (contracts: Contracts)
  : StaticWellKnownContracts<Contracts>
{
  const wellKnownContracts: (
    // TODO?(jordan): extract into more useful type?
    { [N in KnownNetwork.Name]?: (
      & { [address in string]?: Contract }
      & { [name in string]?: (
          & { [address in string]?: Contract }
          & { [alias   in string]?: Contract }
        )}
    )}
  ) = {};
  for (const contract of contracts) {
    /*
     * build contract lookup leaf mappings: address | alias -> contract.
     * NOTE: case-insensitive.
     */
    const byAddress: { [address: string]: Contract } = {
      [contract.address]: contract,
      [contract.address.toLowerCase()]: contract,
    };
    const byAlias: { [alias: string]: Contract } = {};
    for (const alias of contract.aliases) {
      byAlias[alias] = byAlias[alias.toLowerCase()] = contract;
    }
    /*
     * add the contract lookup map to the overall static contract map
     */
    if (!(contract.network in wellKnownContracts)) {
      wellKnownContracts[contract.network] = {};
    }
    /*
     * FIXME(jordan): wow that's a lot of `as any` and non-null assert...
     */
    if (!(contract.canonicalName in wellKnownContracts[contract.network]!)) {
      wellKnownContracts[contract.network]![contract.canonicalName] = {} as any;
    }
    Object.assign(wellKnownContracts[contract.network]!, byAddress);
    Object.assign(
      wellKnownContracts[contract.network]![contract.canonicalName] as any,
      {
        ...byAlias,
        ...byAddress,
      },
    );
  }
  return wellKnownContracts as StaticWellKnownContracts<Contracts>;
}

/*
 * The constants of every network, by address and by canonical name.
 *
 * Their `Comet` key is typed, where every other name is loose, so that the
 * compiler tells a Comet read from the constants from a Comet of the catalog
 * (RegistryComet), the only market a computation takes. No mainnet holds one
 * any more; the key stays typed so that a Comet read from it, a testnet's or
 * any added later, is still refused. Each network is one object type, not an
 * intersection with the loose index, because a typed key intersected with
 * `any` is `any` again.
 */
export type WellKnownContractsByNetworkAddress = {
  [Network in KnownNetwork.Name]: {
    [address: Eth.Address]: Contract,
    [key: string]: any,
    // by alias and by address; a network may have none
    Comet?: { [aliasOrAddress: string]: Contract<StandaloneContract<Comet>> },
  }
};

/*
 * Contract.forLocation({ network, address }, wellKnownContracts) either
 * selects the well-known contract at the given location, or assumes that
 * the address corresponds to a contract, and materializes an empty
 * UntypedContract for the location.
 */
type LookupLocation = Type.Optional<ContractLocation, 'creation'>;
function contractForLocation(
  { network, address }: LookupLocation,
  wellKnownContracts: WellKnownContractsByNetworkAddress,
): Contract {
  const addressLowercased = address.toLowerCase();
  if (addressLowercased in wellKnownContracts[network]) {
    return wellKnownContracts[network][addressLowercased];
  }
  return UntypedContract(address, { network, address, block: { number: 0 } });
}

/*
 * Contract.lookup({ network, address }, wellKnownContracts) attempts to
 * look up a well-known contract at the given location. It returns the
 * well-known contract if found, or a Failure if not.
 */
function lookupInWellKnown(
  { network, address }: LookupLocation,
  wellKnownContracts: WellKnownContractsByNetworkAddress,
): Contract | Fallible.Outcome.Of.Failure<string> {
  return wellKnownContracts?.[network]?.[address.toLowerCase()]
      ?? Fallible.Outcome.Of.Failure('contract not found');
}

type HumanizedContractCall = {
  title: string;
  subtitles?: string[];
}

// Parse a readable action message based on a particular contract to show on each governance proposals page.
function describeContractCallForHumans(
  callee:    StandaloneContract,
  signature: string,
  calldata:  string,
  value:     BigFixnum,
  wellKnownContracts: WellKnownContractsByNetworkAddress,
): HumanizedContractCall {
  /*
   * callee-relative lookup helpers
   */
  const lookupContract = (address: Eth.Address) => (
    lookupInWellKnown({ network: callee.network, address }, wellKnownContracts)
  );
  /*
   * The scale of an amount of the token at an address, for a call that
   * states none: the decimals the constants or the registry version give
   * the token (tokenDecimalsOf). A token neither knows, such as one added
   * to a market since the version was imported, is read at 18 until a
   * version describes it.
   */
  const decimalsAt = (address: Eth.Address) => tokenDecimalsOf(lookupContract(address)) ?? 18;
  // the scale of the target where it is a token, at which a transfer of it, or an approval of it to a bridge, is written
  const calleeDecimals = tokenDecimalsOf(callee);
  const formatContractAddress = (address: Eth.Address) => (
    formatContractAddressWithMap(callee.network, address, wellKnownContracts)
  );

  const linkToTargetContract = formatContractAddress(callee.address);
  const decodedFunctionData = decodeFunctionDataFromSignature(signature, calldata);
  if (decodedFunctionData === null) {
    if (!value.eq(BigFixnum.from({value: 0}))) {
      return { title: `${value.toString()} ETH to [${linkText(callee)}](${getEtherscanLink(callee.network, callee.address)})`};
    }
    // When the signature could not be extracted from the calldata, show the
    // full calldata in the UI.
    if (signature === '') {
      return { title: calldata };
    }
    return { title: 'This action could not be decoded' };
  }

  const { functionName, functionValues } = decodedFunctionData;

  try {
    if (functionName == '_acceptAdmin') {
      return { title: `Accept admin for ${linkToTargetContract}`};
    }
    if (functionName == '_acceptImplementation') {
      return { title: `Accept new Comptroller implementation`};
    }
    if (functionName == '_reduceReserves') {
      if (BigNumber.isBigNumber(functionValues[0]) && CTokenv2.is(callee)) {
        // at the scale of any amount of the underlying, the version's where it holds the token (decimalsAt)
        const underlyingTokenDecimals = 'address' in callee.underlying
          ? decimalsAt(callee.underlying.address)
          : callee.underlying.decimals;
        const reduceAmount = roundAmount(toTokenBase(functionValues[0], underlyingTokenDecimals));
        return { title: `Reduce reserves of ${nameForDisplay(callee)} by ${reduceAmount} ${callee.underlying.canonicalName}` };
      }
      return { title: `Reduce reserves of ${linkToTargetContract}` }
    }
    if (functionName == '_setCloseFactor' && BigNumber.isBigNumber(functionValues[0])) {
      const factor = percent(toWei(functionValues[0]));
      return { title: `Set close factor ${factor}` };
    }
    if (functionName == '_setCollateralFactor' && Eth.parseAddress(functionValues[0]) && BigNumber.isBigNumber(functionValues[1])) {
      const [contractAddress, collateralFactor] = functionValues;
      const formattedContractAddress = formatContractAddress(contractAddress);
      const formattedCollateralFactor = percent(toWei(collateralFactor));
      return { title: `Set ${formattedContractAddress} collateral factor to ${formattedCollateralFactor}` };
    }
    if (functionName == '_setImplementation') {
      return { title: `Set implementation for ${linkToTargetContract}` };
    }
    if (CTokenv2.is(callee) && functionName == '_setInterestRateModel' && Eth.parseAddress(functionValues[0])) {
      return { title: `Set [interest rate model](${getEtherscanLink(
        callee.network,
        functionValues[0],
      )}) for ${linkToTargetContract}` };
    }
    if (functionName == '_setPendingImplementation' && Eth.parseAddress(functionValues[0])) {
      const formattedAddress = formatContractAddress(functionValues[0]);
      return { title: `Comptroller Set Pending Implementation: ${formattedAddress}` };
    }
    if (functionName == '_setPriceOracle' && Eth.parseAddress(functionValues[0])) {
      const formattedAddress = formatContractAddress(functionValues[0]);
      return { title: `Set new price oracle to  ${formattedAddress}` };
    }
    if (functionName == '_setReserveFactor' && BigNumber.isBigNumber(functionValues[0])) {
      const reserveFactor = percent(toWei(functionValues[0]));
      return { title: `Set reserve factor for ${linkToTargetContract} to ${reserveFactor}` };
    }
    if (functionName == '_supportMarket') {
      if (Eth.parseAddress(functionValues[0])) {
        const formattedAssetContract = formatContractAddress(functionValues[0]);
        return { title: `Support ${formattedAssetContract} on Compound` };
      }
      return { title: `Support a new asset on Compound` };
    }
    if (functionName == '_dropCompMarket' && Eth.parseAddress(functionValues[0])) {
      const formattedAssetContract = formatContractAddress(functionValues[0]);
      return { title: `Disable COMP Distribution (${formattedAssetContract})` };
    }
    if (functionName == '_addCompMarkets' && functionValues[0]?.length && functionValues[0].every(Eth.parseAddress)) {
      const assets = functionValues[0] as Eth.Address[];
      const formattedAssets = assets.length == 1 ? formatContractAddress(assets[0]) : `[${assets.map(formatContractAddress).join(', ')}]`;
      return { title: `Enable COMP Distribution (${formattedAssets})` };
    }
    if (functionName == '_setCompRate' && BigNumber.isBigNumber(functionValues[0])) {
      const compRate = functionValues[0];
      const formattedCompRate = round(toWei(compRate), 3);
      return { title: `Comptroller: Set compSpeed to ${formattedCompRate} COMP/block` };
    }
    if (functionName == '_setCompSpeeds' && Array.isArray(functionValues[0]) && functionValues[0].length > 0 && functionValues[0].every(Eth.parseAddress)) {
      const marketAddresses = functionValues[0];
      const marketChanges: string[] = [];
      for (let i = 0; i < functionValues[0].length; ++i) {
        const market = formatContractAddress(marketAddresses[i]);
        const compSupplySpeed = round(toWei(functionValues[1][i]), 3);
        const compBorrowSpeed = round(toWei(functionValues[2][i]), 3);
        marketChanges.push(`Set compSpeed of ${market} to ${compSupplySpeed} COMP/block (supply) and ${compBorrowSpeed} COMP/block (borrow)`);
      }
      return { title: marketChanges.join('. ') };
    }
    if (functionName == '_grantComp' && Eth.parseAddress(functionValues[0]) && BigNumber.isBigNumber(functionValues[1])) {
      const receipient = formatContractAddress(functionValues[0]);
      const compAmount = round(toWei(functionValues[1]), 3);
      return { title: `Grant ${compAmount} COMP to ${receipient}` };
    }
    if (functionName == 'setConfiguration') {
      const newMarketAddress = formatContractAddress(functionValues['cometProxy']);
      const baseTokenContract = lookupContract(functionValues['newConfiguration']['baseToken']);
      if (TokenLike.is(baseTokenContract)) {
        const baseTokenDecimals = baseTokenContract.decimals;

        // Scale up the decimals when dividing to keep precision.
        // Since we're scaling up the numerator and denominator by the same # of decimals, it doesn't
        // affect the result value.
        const trackingIndexScaleDiv = BigFixnum.from({ value: functionValues['newConfiguration']['trackingIndexScale'] });
        const baseTrackingSupplySpeed = BigFixnum.from({ value: functionValues['newConfiguration']['baseTrackingSupplySpeed'] }).div(trackingIndexScaleDiv);
        const baseTrackingBorrowSpeed = BigFixnum.from({ value: functionValues['newConfiguration']['baseTrackingBorrowSpeed'] }).div(trackingIndexScaleDiv);

        const assetConfigs = functionValues['newConfiguration']['assetConfigs'].map((asset: Result) => `{
          **asset**: ${formatContractAddress(asset['asset'])},
          **priceFeed**: ${formatContractAddress(asset['priceFeed'])},
          **decimals**: ${asset['decimals']},
          **borrowCollateralFactor**: ${round2(toWei(asset['borrowCollateralFactor']))},
          **liquidateCollateralFactor**: ${round2(toWei(asset['liquidateCollateralFactor']))},
          **liquidationFactor**: ${round2(toWei(asset['liquidationFactor']))},
          **supplyCap**: ${roundAmount(toTokenBase(asset['supplyCap'], asset['decimals']))}
        }`);
        const marketConfig =  (`{
          **governor**: ${formatContractAddress(functionValues['newConfiguration']['governor'])},
          **pauseGuardian**: ${formatContractAddress(functionValues['newConfiguration']['pauseGuardian'])},
          **baseToken**: ${formatContractAddress(functionValues['newConfiguration']['baseToken'])},
          **baseTokenPriceFeed**: ${formatContractAddress(functionValues['newConfiguration']['baseTokenPriceFeed'])},
          **extensionDelegate**: ${formatContractAddress(functionValues['newConfiguration']['extensionDelegate'])},
          **supplyKink**: ${round2(toWei(functionValues['newConfiguration']['supplyKink']))},
          **supplyPerYearInterestRateSlopeLow**: ${round4(toWei(functionValues['newConfiguration']['supplyPerYearInterestRateSlopeLow']))},
          **supplyPerYearInterestRateSlopeHigh**: ${round4(toWei(functionValues['newConfiguration']['supplyPerYearInterestRateSlopeHigh']))},
          **supplyPerYearInterestRateBase**: ${round4(toWei(functionValues['newConfiguration']['supplyPerYearInterestRateBase']))},
          **borrowKink**: ${round2(toWei(functionValues['newConfiguration']['borrowKink']))},
          **borrowPerYearInterestRateSlopeLow**: ${round4(toWei(functionValues['newConfiguration']['borrowPerYearInterestRateSlopeLow']))},
          **borrowPerYearInterestRateSlopeHigh**: ${round4(toWei(functionValues['newConfiguration']['borrowPerYearInterestRateSlopeHigh']))},
          **borrowPerYearInterestRateBase**: ${round4(toWei(functionValues['newConfiguration']['borrowPerYearInterestRateBase']))},
          **storeFrontPriceFactor**: ${round2(toWei(functionValues['newConfiguration']['storeFrontPriceFactor']))},
          **trackingIndexScale**: ${round2(BigFixnum.from({ value: functionValues['newConfiguration']['trackingIndexScale'], decimals: 0 }).toString())},
          **baseTrackingSupplySpeed**: ${baseTrackingSupplySpeed.toString()},
          **baseTrackingBorrowSpeed**: ${baseTrackingBorrowSpeed.toString()},
          **baseMinForRewards**: ${toTokenBase(functionValues['newConfiguration']['baseMinForRewards'], baseTokenDecimals)},
          **baseBorrowMin**: ${toTokenBase(functionValues['newConfiguration']['baseBorrowMin'], baseTokenDecimals)},
          **targetReserves**: ${toTokenBase(functionValues['newConfiguration']['targetReserves'], baseTokenDecimals)},
          **assetConfigs**: [
            ${assetConfigs.join(`, \n    `)}
          ]
        }`);
        return { title: `Set configuration for ${newMarketAddress} to: ${marketConfig}` };
      }
    }
    if (functionName == 'setSubnodeRecord' && Eth.parseAddress(functionValues[2]) && Eth.parseAddress(functionValues[3])) {
      const [nameHash, labelHash, owner, resolver, _ttl] = functionValues;
      const formattedNameHash = formatENSHash(nameHash);
      const formattedLabelHash = formatENSHash(labelHash);
      const formattedOwnerAddress = formatContractAddress(owner);
      const formattedResolverAddress = formatContractAddress(resolver);
      return { title: `Create new **${formattedLabelHash}** ENS subdomain for **${formattedNameHash}** with ${formattedOwnerAddress} as owner and ${formattedResolverAddress} as resolver` };
    }
    if (functionName == 'setText' && callee.address === wellKnownContracts[callee.network]['ENSResolver']['ens-resolver'].address) {
      const [nameHash, textRecordKey, textRecordValue] = functionValues;
      const formattedNameHash = formatENSHash(nameHash);
      return { title: `Set ENS text record for **${formattedNameHash}** with key: **${textRecordKey}** and value: **${textRecordValue}**` };
    }
    if (functionName == 'setRewardConfig' && Eth.parseAddress(functionValues[0]) && Eth.parseAddress(functionValues[1])) {
      const marketAddress = formatContractAddress(functionValues[0]);
      const rewardTokenAddress = formatContractAddress(functionValues[1]);
      return { title: `Set reward token for market ${marketAddress} as ${rewardTokenAddress}` };
    }
    if (functionName == 'deposit' && callee.address === wellKnownContracts[callee.network]['WETH']['weth-default'].address) {
      return { title: `Wrap ${value.toString()} ETH for ${linkToTargetContract}` }
    }
    if (functionName == 'addAsset' && Eth.parseAddress(functionValues[0])) {
      const marketAddress = formatContractAddress(functionValues[0]);
      const asset = functionValues[1];
      const assetAddress = asset[0];
      /*
       * The cap is in the asset's own units, at the scale the configuration
       * states beside it: a Comet takes no asset whose token reports another,
       * and the asset is new to the market, so neither the constants nor the
       * registry need know it yet.
       */
      const assetConfig = `{
        **asset**: ${formatContractAddress(assetAddress)},
        **priceFeed**: ${formatContractAddress(asset[1])},
        **decimals**: ${asset[2]},
        **borrowCollateralFactor**: ${round2(toWei(asset[3]))},
        **liquidateCollateralFactor**: ${round2(toWei(asset[4]))},
        **liquidationFactor**: ${round2(toWei(asset[5]))},
        **supplyCap**: ${roundAmount(toTokenBase(asset[6], asset[2]))}
      }`;
      return { title: `Add new asset to market ${marketAddress} with asset configuration: ${assetConfig}` };
    }

    // Polygon handlers
    if (
      functionName == 'sendMessageToChild'
      && (callee.network === 'ethereum-mainnet')
      && callee.address === wellKnownContracts[callee.network]['FxRoot']['default'].address
    ) {
      const mappedPolygonNetwork = callee.network === 'ethereum-mainnet' ? 'polygon-mainnet' : 'polygon-mumbai';
      const polygonBridgeReceiverAddress = functionValues[0];
      const isValidPolygonReceiver = polygonBridgeReceiverAddress === wellKnownContracts[mappedPolygonNetwork]['BridgeReceiver']['default'].address;
      const unwrappedActions = defaultAbiCoder.decode(['address[] targets', 'uint256[] values_', 'string[] sigs', 'bytes[] calldatas'], functionValues[1]);
      const formattedActions: string[] = [];
      for (let i = 0; i < unwrappedActions.targets.length; ++i) {
        const targetContract = contractForLocation(
          { network: mappedPolygonNetwork, address: unwrappedActions.targets[i] },
          wellKnownContracts,
        )
        const { signature, data } = governance.proposal.parseSignatureAndCalldata(
          unwrappedActions.sigs[i],
          unwrappedActions.calldatas[i],
        );
        const formattedAction = describeContractCallForHumans(
          targetContract,
          signature,
          data,
          BigFixnum.from({ value: unwrappedActions.values_[i], decimals: 18 }),
          wellKnownContracts,
        );
        formattedActions.push(formattedAction.title);
      }

      if (!isValidPolygonReceiver) {
        return { title: `Bridge wrapped actions to Polygon with UNKNOWN receiver (${polygonBridgeReceiverAddress})`, subtitles: formattedActions };
      }
      const formattedPolygonReceiverAddress = formatContractAddressWithMap(mappedPolygonNetwork, polygonBridgeReceiverAddress, wellKnownContracts);
      return { title: `Bridge wrapped actions to Polygon with ${formattedPolygonReceiverAddress}`, subtitles: formattedActions };
    }
    if (
      functionName == 'approve' && (callee.network === 'ethereum-mainnet')
      && calleeDecimals !== undefined
      && functionValues.length === 2 && Eth.parseAddress(functionValues[0])
      && functionValues[0] === wellKnownContracts[callee.network]['PolygonErc20Predicate']['default'].address
    ) {
      const assetAmount = toTokenBase(functionValues[1], calleeDecimals);

      return { title: `Approve ${assetAmount} ${formatContractAddress(callee.address)} tokens to bridge to Polygon` };
    }
    if (
      functionName === 'depositFor' && (callee.network === 'ethereum-mainnet')
      && functionValues.length === 3
      && callee.address === wellKnownContracts[callee.network]['PolygonBridge']['default'].address
    ) {
      const assetDecimals = decimalsAt(functionValues[1]);
      const assetAmount = toTokenBase(functionValues[2], assetDecimals);
      const mappedPolygonNetwork = callee.network === 'ethereum-mainnet' ? 'polygon-mainnet' : 'polygon-mumbai';
      const formattedPolygonAddress = formatContractAddressWithMap(mappedPolygonNetwork, functionValues[0], wellKnownContracts);
      return { title: `Bridge ${assetAmount} ${formatContractAddress(functionValues[1])} tokens over Polygon to ${formattedPolygonAddress}` };
    }
    // Arbitrum handlers
    if (
      functionName == 'createRetryableTicket'
      && (callee.network === 'ethereum-mainnet')
      && callee.address === wellKnownContracts[callee.network]['ArbitrumInbox']['default'].address
    ) {
      const mappedArbitrumNetwork = callee.network === 'ethereum-mainnet' ? 'arbitrum-mainnet' : 'arbitrum-goerli';
      const arbitrumBridgeReceiverAddress = functionValues[0];
      const isValidArbitrumReceiver = arbitrumBridgeReceiverAddress === wellKnownContracts[mappedArbitrumNetwork]['BridgeReceiver']['default'].address;
      const unwrappedActions = defaultAbiCoder.decode(['address[] targets', 'uint256[] values_', 'string[] sigs', 'bytes[] calldatas'], functionValues[7]);
      const formattedActions: string[] = [];
      for (let i = 0; i < unwrappedActions.targets.length; ++i) {
        const targetContract = contractForLocation(
          { network: mappedArbitrumNetwork, address: unwrappedActions.targets[i] },
          wellKnownContracts,
        )
        const { signature, data } = governance.proposal.parseSignatureAndCalldata(
          unwrappedActions.sigs[i],
          unwrappedActions.calldatas[i],
        );
        const formattedAction = describeContractCallForHumans(
          targetContract,
          signature,
          data,
          BigFixnum.from({ value: unwrappedActions.values_[i], decimals: 18 }),
          wellKnownContracts,
        );
        formattedActions.push(formattedAction.title);
      }

      if (!isValidArbitrumReceiver) {
        return { title: `Bridge wrapped actions to Arbitrum with UNKNOWN receiver (${arbitrumBridgeReceiverAddress})`, subtitles: formattedActions };
      }
      const formattedArbitrumReceiverAddress = formatContractAddressWithMap(mappedArbitrumNetwork, arbitrumBridgeReceiverAddress, wellKnownContracts);
      return { title: `Bridge wrapped actions to Arbitrum with ${formattedArbitrumReceiverAddress}`, subtitles: formattedActions };
    }
    if (
      functionName == 'approve' && (callee.network === 'ethereum-mainnet')
      && calleeDecimals !== undefined
      && functionValues.length === 2 && Eth.parseAddress(functionValues[0])
      && (functionValues[0] === wellKnownContracts[callee.network]['ArbitrumERC20Gateway']['default'].address
      || functionValues[0] === wellKnownContracts[callee.network]['ArbitrumCustomUSDCGateway']?.['default'].address)
    ) {
      const assetAmount = toTokenBase(functionValues[1], calleeDecimals);

      return { title: `Approve ${assetAmount} ${formatContractAddress(callee.address)} tokens to bridge to Arbitrum` };
    }
    if (
      functionName === 'outboundTransferCustomRefund' && (callee.network === 'ethereum-mainnet')
      && functionValues.length === 7
      && callee.address === wellKnownContracts[callee.network]['ArbitrumGatewayRouter']['default'].address
    ) {
      const assetDecimals = decimalsAt(functionValues[0]);
      const assetAmount = toTokenBase(functionValues[3], assetDecimals);
      const mappedArbitrumNetwork = callee.network === 'ethereum-mainnet' ? 'arbitrum-mainnet' : 'arbitrum-goerli';
      const formattedArbitrumAddress = formatContractAddressWithMap(mappedArbitrumNetwork, functionValues[2], wellKnownContracts);
      return { title: `Bridge ${assetAmount} ${formatContractAddress(functionValues[0])} tokens over Arbitrum to ${formattedArbitrumAddress}` };
    }
    // Optimism handlers
    if (
      functionName == 'sendMessage'
      && callee.network === 'ethereum-mainnet'
      && callee.address === wellKnownContracts[callee.network]['OptimismL1CrossDomainMessenger']['default'].address
    ) {
      const mappedOptimismNetwork = 'optimism-mainnet';
      const optimismBridgeReceiverAddress = functionValues[0];
      const isValidOptimismReceiver = optimismBridgeReceiverAddress === wellKnownContracts[mappedOptimismNetwork]['BridgeReceiver']['default'].address;
      const unwrappedActions = defaultAbiCoder.decode(['address[] targets', 'uint256[] values_', 'string[] sigs', 'bytes[] calldatas'], functionValues[1]);
      const formattedActions: string[] = [];
      for (let i = 0; i < unwrappedActions.targets.length; ++i) {
        const targetContract = contractForLocation(
          { network: mappedOptimismNetwork, address: unwrappedActions.targets[i] },
          wellKnownContracts,
        )
        const formattedAction = describeContractCallForHumans(
          targetContract,
          unwrappedActions.sigs[i],
          unwrappedActions.calldatas[i],
          BigFixnum.from({ value: unwrappedActions.values_[i], decimals: 18 }),
          wellKnownContracts,
        );
        formattedActions.push(formattedAction.title);
      }

      if (!isValidOptimismReceiver) {
        return { title: `Bridge wrapped actions to Optimism with UNKNOWN receiver (${optimismBridgeReceiverAddress})`, subtitles: formattedActions };
      }
      const formattedOptimismReceiverAddress = formatContractAddressWithMap(mappedOptimismNetwork, optimismBridgeReceiverAddress, wellKnownContracts);
      return { title: `Bridge wrapped actions to Optimism with ${formattedOptimismReceiverAddress}`, subtitles: formattedActions };
    }

    if (
      functionName == 'approve'
      && callee.network === 'ethereum-mainnet'
      && calleeDecimals !== undefined
      && functionValues.length === 2 && Eth.parseAddress(functionValues[0])
      && functionValues[0] === wellKnownContracts[callee.network]['OptimismL1StandardBridge']['default'].address
    ) {
      const assetAmount = toTokenBase(functionValues[1], calleeDecimals);

      return { title: `Approve ${assetAmount} ${formatContractAddress(callee.address)} tokens to bridge to Optimism` };
    }

    if (
      functionName == 'depositERC20To'
      && callee.network === 'ethereum-mainnet'
      && callee.address === wellKnownContracts[callee.network]['OptimismL1StandardBridge']['default'].address
      && functionValues.length === 6
    ) {
      // function depositERC20To(address _l1Token, address _l2Token, address _to, uint256 _amount, uint32 _l2Gas,bytes calldata _data)
      const assetDecimals = decimalsAt(functionValues[0]);
      const assetAmount = toTokenBase(functionValues[3], assetDecimals);
      const mappedOptimismNetwork = 'optimism-mainnet';
      const formattedOptimismAddress = formatContractAddressWithMap(mappedOptimismNetwork, functionValues[2], wellKnownContracts);
      return { title: `Bridge ${assetAmount} ${formatContractAddress(functionValues[0])} tokens over Optimism to ${formattedOptimismAddress}` };
    }

    // Base handlers
    if(
      functionName == 'sendMessage'
      && (callee.network === 'ethereum-mainnet')
      && callee.address === wellKnownContracts[callee.network]['BaseL1CrossDomainMessenger']['default'].address
    ){
      const mappedBaseNetwork = callee.network === 'ethereum-mainnet' ? 'base-mainnet' : 'base-goerli';
      const baseBridgeReceiverAddress = functionValues[0];
      const isValidBaseReceiver = baseBridgeReceiverAddress === wellKnownContracts[mappedBaseNetwork]['BridgeReceiver']['default'].address;
      const unwrappedActions = defaultAbiCoder.decode(['address[] targets', 'uint256[] values_', 'string[] sigs', 'bytes[] calldatas'], functionValues[1]);
      const formattedActions: string[] = [];
      for (let i = 0; i < unwrappedActions.targets.length; ++i) {
        const targetContract = contractForLocation(
          { network: mappedBaseNetwork, address: unwrappedActions.targets[i] },
          wellKnownContracts,
        )
        const formattedAction = describeContractCallForHumans(
          targetContract,
          unwrappedActions.sigs[i],
          unwrappedActions.calldatas[i],
          BigFixnum.from({ value: unwrappedActions.values_[i], decimals: 18 }),
          wellKnownContracts,
        );
        formattedActions.push(formattedAction.title);
      }

      if (!isValidBaseReceiver) {
        return { title: `Bridge wrapped actions to Base with UNKNOWN receiver (${baseBridgeReceiverAddress})`, subtitles: formattedActions };
      }
      const formattedBaseReceiverAddress = formatContractAddressWithMap(mappedBaseNetwork, baseBridgeReceiverAddress, wellKnownContracts);
      return { title: `Bridge wrapped actions to Base with ${formattedBaseReceiverAddress}`, subtitles: formattedActions };
    }

    if (
      functionName == 'approve'
      && (callee.network === 'ethereum-mainnet')
      && calleeDecimals !== undefined
      && functionValues.length === 2 && Eth.parseAddress(functionValues[0])
      && functionValues[0] === wellKnownContracts[callee.network]['BaseL1StandardBridge']['default'].address
    ){
      const assetAmount = toTokenBase(functionValues[1], calleeDecimals);

      return { title: `Approve ${assetAmount} ${formatContractAddress(callee.address)} tokens to bridge to Base` };
    }

    if (
      functionName == 'depositERC20To'
      && (callee.network === 'ethereum-mainnet')
      && callee.address === wellKnownContracts[callee.network]['BaseL1StandardBridge']['default'].address
      && functionValues.length === 6
    ){
      // function depositERC20To(address _l1Token, address _l2Token, address _to, uint256 _amount, uint32 _l2Gas,bytes calldata _data)
      const assetDecimals = decimalsAt(functionValues[0]);
      const assetAmount = toTokenBase(functionValues[3], assetDecimals);
      const mappedBaseNetwork = callee.network === 'ethereum-mainnet' ? 'base-mainnet' : 'base-goerli';
      const formattedBaseAddress = formatContractAddressWithMap(mappedBaseNetwork, functionValues[2], wellKnownContracts);
      return { title: `Bridge ${assetAmount} ${formatContractAddress(functionValues[0])} tokens over Base to ${formattedBaseAddress}` };
    }

    if (
      functionName == 'depositETHTo'
      && (callee.network === 'ethereum-mainnet')
      && callee.address === wellKnownContracts[callee.network]['BaseL1StandardBridge']['default'].address
      && functionValues.length === 3
    ) {
      // function depositETHTo(address _to, uint32 _l2Gas, bytes calldata _data)
      const mappedBaseNetwork = callee.network === 'ethereum-mainnet' ? 'base-mainnet' : 'base-goerli';
      const formattedBaseAddress = formatContractAddressWithMap(mappedBaseNetwork, functionValues[0], wellKnownContracts);
      return { title: `Bridge ${value} ETH over Base to ${formattedBaseAddress}` };
    }

    // Other handlers
    // a transfer of uint256's maximum is shown as it was made, whatever the token: a Comet, which may be named as a token, reads it as the sender's whole balance
    if (
      functionName == 'transfer' && calleeDecimals !== undefined &&
      Eth.parseAddress(functionValues[0]) && BigNumber.isBigNumber(functionValues[1]) && !functionValues[1].eq(UINT256_MAX)
    ) {
      const [address, amount] = functionValues;
      const formattedAmount = roundAmount(toTokenBase(amount, calleeDecimals));

      const formattedDestinationAddress = formatContractAddress(address);
      return { title: `Transfer ${formattedAmount} ${linkToTargetContract} to ${formattedDestinationAddress}` };
    }
    if (functionName == 'updateAssetSupplyCap' && Eth.parseAddress(functionValues[0]) && Eth.parseAddress(functionValues[1]) && BigNumber.isBigNumber(functionValues[2])) {
      const [cometAddress, assetAddress, supplyCap] = functionValues;
      const formattedSupplyCap = roundAmount(toTokenBase(supplyCap, decimalsAt(assetAddress)));
      const formattedCometAddress = formatContractAddress(cometAddress);
      const formattedAssetAddress = formatContractAddress(assetAddress);
      return { title: `Set supply cap for ${formattedAssetAddress} on ${formattedCometAddress} via ${linkToTargetContract} to ${formattedSupplyCap}` };
    }
    if (functionName == 'updateAssetLiquidationFactor' && Eth.parseAddress(functionValues[0]) && Eth.parseAddress(functionValues[1]) && BigNumber.isBigNumber(functionValues[2])) {
      const [cometAddress, assetAddress, liqudationFactor] = functionValues;
      const formattedLiquidationFactor = percent(toWei(liqudationFactor));
      const formattedCometAddress = formatContractAddress(cometAddress);
      const formattedAssetAddress = formatContractAddress(assetAddress);
      return { title: `Set liquidation factor for ${formattedAssetAddress} on ${formattedCometAddress} via ${linkToTargetContract} to ${formattedLiquidationFactor}` };
    }
    if (functionName == 'deployAndUpgradeTo' && Eth.parseAddress(functionValues[0]) && Eth.parseAddress(functionValues[1])) {
      const [configuratorAddress, cometAddress] = functionValues;
      const formattedConfiguratorAddress = formatContractAddress(configuratorAddress);
      const formattedCometAddress = formatContractAddress(cometAddress);
      return { title: `Deploy and upgrade new implementation for ${formattedCometAddress} via ${formattedConfiguratorAddress}` };
    }

    // In the case it is a valid function signature, but does not match any of the expected cases,
    // still format the function being called with its arguments, e.g. '<target>.<functioncall>(<arg1>, <arg2>, ...)''.
    return defaultFormatFunctionCall({
      formatContractAddress,
      name: functionName,
      args: functionValues as unknown[], // cast from ReadonlyArray<any> to unknown[] is safe
      formattedTarget: linkToTargetContract,
    });
  } catch (e) {
    return defaultFormatFunctionCall({
      formatContractAddress,
      name: functionName,
      args: functionValues as unknown[], // cast from ReadonlyArray<any> to unknown[] is safe
      formattedTarget: linkToTargetContract,
    });
  }
};

function defaultFormatFunctionCall({
  name,
  args,
  formattedTarget,
  formatContractAddress,
}: {
  formatContractAddress: (_: Eth.Address) => string,
  formattedTarget: string,
  name: string,
  args: unknown[],
}) {
  let formattedArgs = args.map(defaultFormatFunctionArg(formatContractAddress));
  // if formatted args is too long, truncate
  if (formattedArgs.length > 50) {
    formattedArgs = formattedArgs.slice(0, 50).concat('...');
  }
  return { title: `${formattedTarget}.${name}(${formattedArgs.join(', ')})` };
}

/*
 * A string argument of a call formatted here is quoted when it holds an
 * address anywhere in it, as these titles have always quoted it: an address,
 * and also a bytes32, calldata or a string with an address in it.
 * Eth.parseAddress takes an address and nothing else, so it does not decide
 * this, and an argument formatted here reads as it always has. The named
 * titles above still check their arguments with Eth.parseAddress, so a call
 * whose signature puts another type where a title expects an address, such as
 * `_setPriceOracle(bytes32)` or `_supportMarket((address,address))`, can be
 * titled otherwise than before.
 */
const HOLDS_ADDRESS = /0x[0-9a-fA-F]{40}/;

const defaultFormatFunctionArg = (formatContractAddress: (_: Eth.Address) => string) => (arg: unknown): string => {
  if (true
    && typeof(arg) === 'string'
    && HOLDS_ADDRESS.test(arg)
  ) {
    return '"' + formatContractAddress(arg as Eth.Address) + '"';
  }
  if (typeof(arg) === 'object') {
    if (Array.isArray(arg)) {
      return '[' + truncateList(arg.map(defaultFormatFunctionArg(formatContractAddress)), 50).join(', ') + ']';
    } else if (BigNumber.isBigNumber(arg)) {
      return toTokenBase(arg, 0); // FIXME: this seems wrong -- always 0 decimals, formatted as a fixed-width decimal?
    }
  }
  return `${arg}`; // FIXME: um, does this really do what we want?
}

// Helper functions to format the action titles.
const nameForDisplay = (contract: StandaloneContract) => (contract.displayName ?? contract.canonicalName);
/*
 * A contract's name as the text of a Markdown link. The registry names a
 * token by the symbol its contract reports, which may hold a character
 * Markdown reads there: USD*Plus* would show as USD and an italic Plus, and
 * USD&amp;Plus as USD&Plus. The backslash, each character that opens or
 * closes emphasis, strikethrough, a code span, a link or an HTML tag, and
 * the & that opens an entity are escaped, so each of them shows as the
 * contract reports it; a line break, which could end the link or start a
 * block, is written as a space.
 */
const linkText = (contract: StandaloneContract) => (
  `${nameForDisplay(contract)}`.replace(/[\\`*_~[\]<>&]/g, '\\$&').replace(/[\r\n]+/g, ' ')
);
/*
 * The scale of a contract as a token: the decimals the constants or the
 * registry version give it, which TokenLike takes from whatever carries
 * them, a price feed included (mergeRegistryToken), and a market's Comet's,
 * which are those of its base asset, which it carries. Anything else has
 * none.
 */
function tokenDecimalsOf(contract: unknown): number | undefined {
  return TokenLike.is(contract) ? contract.decimals
       : Comet.is(contract)     ? contract.base.asset.decimals
       : undefined;
}
const UINT256_MAX = BigNumber.from(2).pow(256).sub(1);
const percent = (val: string) => `${(parseFloat(val) * 100).toFixed(1)}%`;
const round2 = (val: string) => round(val, 2);
/*
 * An amount of a token, at the two decimals a title writes one at, but in
 * full where two would write one that is not zero as 0.00: 0.004 of a token
 * is written 0.004, not as nothing.
 */
const roundAmount = (val: string) => {
  const rounded = round2(val);
  return rounded === '0.00' && /[1-9]/.test(val) ? val : rounded;
};
const round4 = (val: string) => round(val, 4);
const round = (val: string, decimalPlaces: number) => `${parseFloat(val).toFixed(decimalPlaces)}`;
const toTokenBase = (val: BigNumber, baseTokenUnit: number) => {
  return BigFixnum.from({ value: val, decimals: baseTokenUnit }).toString()
};
const toWei = (val: BigNumber) => {
  return BigFixnum.from({ value: val, decimals: 18 }).toString()
};
const truncateList = (val: unknown[], count: number) => {
  return val.length > 50 ? val.slice(0, count).concat('...') : val;
};

// ENS hashes are chain-agnostic
function formatENSHash(hash: string): string {
  return wellKnownENSHashes[hash] || hash;
};

// Using the contract lookup map, attempt to look up a particular address and format it with
// its etherscan link.
function formatContractAddressWithMap(
  network: KnownNetwork.Name,
  address: Eth.Address,
  wellKnownContracts: WellKnownContractsByNetworkAddress,
) {
  const contract = lookupInWellKnown({ network, address }, wellKnownContracts);
  if (Fallible.isFailure(contract)) {
    return address;
  }
  return `[${linkText(contract)}](${getEtherscanLink(contract.network, contract.address)})`;
}

function getEtherscanLink(network: KnownNetwork.Name, address: Eth.Address) {
  const etherscanHostMapping: { [name in KnownNetwork.Name]: string } = <const>({
    'polygon-mumbai':   'mumbai.polygonscan.com',
    'polygon-mainnet':  'polygonscan.com',
    'ethereum-sepolia': 'sepolia.etherscan.io',
    'ethereum-mainnet': 'etherscan.io',
    'arbitrum-mainnet': 'arbiscan.io',
    'arbitrum-goerli':  'goerli.arbiscan.io',
    'optimism-mainnet': 'optimistic.etherscan.io',
    'optimism-goerli':  'goerli-optimism.etherscan.io',
    'base-goerli':      'goerli.basescan.org',
    'base-mainnet':     'basescan.org',
    'linea-goerli':     'goerli.lineascan.build',
    'scroll-mainnet':   'scrollscan.com',
    'base-sepolia':     'sepolia.basescan.org',
    'mantle-mainnet':   'mantlescan.xyz',
    'linea-mainnet':    'lineascan.build',
    'unichain-mainnet': 'uniscan.xyz',
    'ronin-mainnet':    'app.roninchain.com',
  });
  const etherscanHost = etherscanHostMapping[network];
  return `https://${etherscanHost}/address/${address}`;
}

// Take the raw function signature and hex encoded calldata, and decode it to obtain
// the function name, and parsed function arguments.
function decodeFunctionDataFromSignature(functionSignature: string, calldata: string) {
  // Check that the function name is made up of alphanumeric characters or '_'.
  // Check that there are no parenthesis '(' ')' within the function parameters.
  const signatureMatch = functionSignature.match(
    new RegExp('^([a-zA-Z0-9_]+)\\((.*)\\)$')
  );

  // NOTE setConfiguration is a particularly difficult function to decode compared to
  // other function signatures. So rather than increasing the complexity of how we decode
  // the function signature by a lot, just handle the setConfiguration function outlier for
  // now individually.
  if (functionSignature.startsWith('setConfiguration(')) {
    const formattedCalldata = calldata.startsWith('0x') ? calldata : `0x${calldata}`;
    const functionValues = defaultAbiCoder.decode(setConfigurationFunctionArgTypes, formattedCalldata);
    return {functionName: 'setConfiguration', functionValues};
  }

  if (!signatureMatch) {
    return null;
  }

  const [functionName, rawFunctionArgs] = signatureMatch.splice(1);

  const functionArgTypes = splitStringWithParens(rawFunctionArgs);
  const formattedCalldata = calldata.startsWith('0x') ? calldata : `0x${calldata}`;
  const functionValues = defaultAbiCoder.decode(functionArgTypes, formattedCalldata);

  return {
    functionName,
    functionValues,
  };
}

// Take the function args from a signature, and split it into a list of args, e.g:
// address,uint64 -> [address, uint64]
// address,(address,address,uint64),address -> [address, (address,address,uint64), address]
function splitStringWithParens(value: string) {
  const result = [];
  let current = '';
  let parenthesesCounter = 0;

  for (const char of value) {
    if (char === '(') {
      parenthesesCounter++;
    } else if (char === ')') {
      parenthesesCounter--;
    } else if (char === ',' && parenthesesCounter === 0) {
      result.push(current);
      current = '';
      continue;
    }

    current += char;
  }

  result.push(current);
  return result;
};

function getNetworkIfCrossChain({ network, target, signature }: {
  network: Extract<KnownNetwork.Name, `ethereum-${'mainnet'}`>,
  target: Eth.Address,
  signature: string
}): (
  | null
  | Exclude<KnownNetwork.Name, `ethereum-${string}`>
) {
  // The source chain bridge needs to be added to crossChainTargets in order to monitor
  // the cross chain proposal states.
  const crossChainTargets: string[] = [
    Eth.wellKnownContractsByNetwork[network]['FxRoot']['default'].address,
    Eth.wellKnownContractsByNetwork[network]['ArbitrumInbox']['default'].address,
    Eth.wellKnownContractsByNetwork[network]['BaseL1CrossDomainMessenger']['default'].address,
  ];
  if (!crossChainTargets.includes(target)) {
    return null;
  }

  const signatureMatch = signature.match(
    new RegExp('^([a-zA-Z0-9_]+)\\((.*)\\)$')
  );

  if (!signatureMatch) {
    return null;
  }

  const functionName = signatureMatch.splice(1)[0];
  const mappedPolygonNetwork = <const>{
    'ethereum-mainnet': 'polygon-mainnet',
    'ethereum-goerli': 'polygon-mumbai',
  };
  const mappedArbitrumNetwork = <const>{
    'ethereum-mainnet': 'arbitrum-mainnet',
    'ethereum-goerli': 'arbitrum-goerli',
  };
  const mappedBaseNetwork = <const>{
    'ethereum-mainnet': 'base-mainnet',
    'ethereum-goerli': 'base-goerli',
  };

  // TODO: Scroll and Optimism are `sendMessage`, add scroll support to cross-chain
  // const mappedScrollNetwork = <const>{
  //   'ethereum-mainnet': 'scroll-mainnet',
  // };
  // const mappedOptimismNetwork = <const>{
  //   'ethereum-mainnet': 'optimism-mainnet',
  // };

  switch (functionName) {
    case 'sendMessageToChild':
      return mappedPolygonNetwork[network];
    case 'createRetryableTicket':
      return mappedArbitrumNetwork[network];
    case 'sendMessage':
      return mappedBaseNetwork[network];
    default:
      return null;
  }
}

/*
 * Whether what governance names at an address is a price feed, which a token
 * or a Comet named at the same address takes it from. A feed has decimals
 * too, so TokenLike takes it for a token, and only its tag tells them apart.
 */
function isNamedFeed(known: Contract | undefined): boolean {
  return (known as { [ContractTypeTag]?: string } | undefined)?.[ContractTypeTag] === PriceFeed.tag;
}

/*
 * Merges a token of a registry version into the contracts governance names
 * on its network. A token they already name keeps that name, and takes the
 * scale the version read from the chain: the constants can be wrong about it
 * — they had cbBTC on Base at 18 decimals, where it has 8 — and a cap would
 * then be written 10^10 times too small.
 *
 * A price feed named at its address gives way to the token, so a contract
 * one market lists as a token and another prices by is named as the token,
 * whichever market comes first. A feed has decimals too, so TokenLike takes
 * it for a token, and its tag tells them apart. Anything else named there
 * keeps its name: a served market's Comet, which another market may list
 * as a collateral, is a token at the decimals of its base asset, and an
 * amount of it is read at those (tokenDecimalsOf).
 */
function mergeRegistryToken(
  contracts: WellKnownContractsByNetworkAddress[KnownNetwork.Name],
  token: Contract<StandaloneContract<ERC20>>,
): void {
  const key   = token.address.toLowerCase();
  const known = contracts[key];
  contracts[key] = known === undefined || isNamedFeed(known)
    ? token
    : TokenLike.is(known) && known.decimals !== token.decimals ? { ...known, decimals: token.decimals } : known;
}

/*
 * The static contracts of every network, with the markets, tokens and price
 * feeds of a registry version merged in.
 *
 * Governance describes proposal actions, their targets and the addresses
 * they pass, against the contracts this API knows by name. The protocol's
 * own contracts — governors, COMP, V2, the bridges — are static and stay
 * static. Markets come from the activated version, the only source that
 * names a mainnet market, and so do every token they name and every feed
 * they read, the one a remap of their network reads a collateral's price
 * from in place of its own included: a collateral added after this Worker
 * was built still reads as something rather than as a bare address, and a
 * cap or an amount of a token is written at the scale its token has. An
 * address neither source knows stays an address.
 */
function withRegistryContracts(
  wellKnownContracts: WellKnownContractsByNetworkAddress,
  markets: ResolvedMarket[],
): WellKnownContractsByNetworkAddress {
  if (markets.length === 0) {
    return wellKnownContracts;
  }
  const merged = new Map<KnownNetwork.Name, Record<string, Contract>>();

  for (const { market, comet } of markets) {
    const contracts = merged.get(comet.network) ?? { ...wellKnownContracts[comet.network] };
    merged.set(comet.network, contracts);
    // a market is named at its Comet, even where another lists it as a token
    contracts[comet.address.toLowerCase()] = comet;

    const block  = market.creationBlock;
    // the reward token and its feed are one only where the market pays one, and prices it
    const tokens = [
      comet.base.asset,
      ...(comet.rewards?.asset === undefined ? [] : [ comet.rewards.asset ]),
      ...market.collateralAssets.map(asset => tokenContract(comet.network, asset.token, block)),
    ];
    const feeds = [
      comet.base.priceFeed,
      ...(comet.base.usdPriceFeed === undefined ? [] : [ comet.base.usdPriceFeed ]),
      ...(comet.rewards?.priceFeed === undefined ? [] : [ comet.rewards.priceFeed ]),
      ...market.collateralAssets.map(asset => feedContract(comet.network, asset.priceFeed, block)),
      // the feed a collateral's price is read from where a remap of its network replaces its own (asset-price.ts)
      ...comet.registry.priceExceptions.flatMap(exception => exception.kind !== 'deprecated_price_remap' ? []
        : [ feedContract(comet.network, exception.replacementPriceFeed, block) ]),
    ];

    // a token the constants already name keeps that name, at the version's scale
    for (const token of tokens) {
      mergeRegistryToken(contracts, token);
    }
    // a feed the constants already name keeps that name
    for (const feed of feeds) {
      contracts[feed.address.toLowerCase()] ??= feed;
    }
  }

  /*
   * Every network the version describes, because a proposal executed on
   * mainnet can bridge actions that configure a market on another chain.
   */
  return { ...wellKnownContracts, ...Object.fromEntries(merged) };
}

export {
  StaticWellKnownContracts,
  lookupInWellKnown,
  contractForLocation,
  describeContractCallForHumans,
  decodeFunctionDataFromSignature,
  getNetworkIfCrossChain,
  isNamedFeed,
  mergeRegistryToken,
  withRegistryContracts,
};
