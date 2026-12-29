import * as Eth      from '../../eth-constants.js';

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
  StandaloneContract,
  //
  hasCreationTimestamp,
} from './types.js';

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

export {
  StaticWellKnownContracts,
};
