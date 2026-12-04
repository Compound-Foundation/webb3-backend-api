import * as abiFunction from '../abi-function.js';

/*
 * Transaction history takes a token's decimals from whichever market of the
 * network that is not disabled has it in the pinned version (catalog.ts,
 * tokenAt), and calls decimals() only on a token none of them has, such as
 * a collateral a market listed, or a reward token it started paying, after
 * the version's import. A Comet takes no collateral, and CometRewards no
 * reward token, that does not answer it.
 */
type Erc20Decimals = abiFunction.Spec<{
  name: 'erc20Decimals',
  returns: number,
}>;

const { implement } = abiFunction.Functor<Erc20Decimals>({});
const erc20Decimals = implement({
  version: 1,
  signature: `function decimals() view returns (uint8)`,
  parser: ([ decimals ]) => Number(decimals),
});

export { Erc20Decimals, erc20Decimals };
