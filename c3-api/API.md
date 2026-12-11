# Endpoints

## The market registry

Markets, tokens, and price feeds come from one activated registry version.
Every response whose content depends on it carries the version that answered:

```
X-Registry-Version:  8f1e0f3c-3b7a-4e8f-9a1b-1f0f0b9a2c44
X-Registry-Checksum: 1bd74ebe00d845e0fa5e648b22a2c39e60d9a62bf6c58190320fa01cd9a26a4a
```

Endpoints that resolve a market answer `503` with the code
`REGISTRY_NOT_ACTIVE` when no version is active, and `400` for an address the
active version does not describe. The registry's own endpoints are documented
under [Registry v1](#registry-v1).

When the database cannot be reached, a response may instead be computed from
the version that was active the last time it could. It then carries its age
in seconds and is not cacheable:

```
X-Registry-Stale: 137
Cache-Control:    no-store
```

A client that must not act on an older version refuses such a response; one
that only reads can use it. How long that is allowed is per environment, and
a `503` with the code `UPSTREAM_UNAVAILABLE` is the answer once the window has
passed. These endpoints and the registry's own fail the same way, with one
exception. `/registry/v1/active` and the market reads under
`/registry/v1/networks/{chain_id}/markets` mark every collateral with the
deprecated and the hidden collateral decisions, and when the database cannot
be reached they use the ones the API last recorded, beside the version the
database last named: with either kind not recorded they answer `503` inside
the window too, and so they do when the database names the version but does
not give the decisions (see `/registry/v1/active`).

Testnets are not served: the registry imports mainnets only. A request that
names one is answered `400` in the [envelope](#errors), with the code
`TESTNET_NOT_SERVED` and a message naming what named it, rather than with
nothing or with mainnet data. It is refused before the registry is read, so
it is answered so while no version is active, or the database cannot be
reached, too:

- a testnet as the `{network}` of a market route, such as
  `/market/sepolia/all/summary`;
- `testnets=include` on a route over every network
  (`/market/all-networks/all-contracts/…`) or on `/account/{address}/rewards`;
- a testnet market in the `markets[]` of the transaction history.

```json
{ "error": { "code": "TESTNET_NOT_SERVED", "message": "testnets are not served: ethereum-sepolia", "requestId": "4f6c1a2e-…" } }
```

Any other value of `testnets` leaves them out, as it always has.

## Errors

An error is answered as JSON in one envelope, whichever endpoint answers it:

```json
{ "error": { "code": "REGISTRY_NOT_ACTIVE", "message": "No active registry snapshot is available", "requestId": "4f6c1a2e-…" } }
```

`code` is what a client branches on, `message` is for a person, and
`requestId` names the request in the worker's log: quote it when you report
one. Every `5xx`, `401` and `403` answer is logged under it, and so is the
outcome of every import an administrative sync runs; any other answer says
all there is to say about it, and is not logged. `details`, when present,
says more about the failure, such as the version a cursor was issued
against. A path no endpoint matches is a `404` with the code `NOT_FOUND` —
but one of four segments or more outside `/registry/v1/` is taken by the
pattern of the market and governance endpoints,
`/{resource}/{network}/{contract}/{endpoint}`, and answered as a malformed
parameter of theirs is (below), with a `400` such as `Error: Bad network …`
or `Error: Not a valid resource API`.

Outside the registry, a request a node provider did not serve is a `503`
with the code `UPSTREAM_UNAVAILABLE`: the node provider proxy failed it or
could not be reached, or answered a call with an error that is not a revert,
such as a rate limit. It can succeed later — after the seconds `Retry-After`
names, when the proxy said, which a browser can read. A call the contract
reverted is its answer instead: a price read reports it as a
[status](#market-status), and any other call that reverts fails the request
with a `500`. The registry's endpoints say how they answer either under
[Registry v1](#registry-v1).

A `500` is answered with the code `INTERNAL` and the message `the request
could not be completed`, never with what failed — a database error, or what
an upstream API such as Tally answered: that is in the log, under the
`requestId`. A request with a malformed parameter is the exception to the
envelope: the market, governance and account endpoints still answer it with
a `400` and a short message — a line of plain text, or `{"error": "…"}`
from some market endpoints.

## Market status

Every price is read through its feed's `latestRoundData`, which reverts once
Chainlink retires the feed. So every market a market route answers — the
summaries, their history, the rewards routes and `/account/{address}/rewards`
— carries a `status`:

- `success`: everything was read.
- `partially` (summaries and history only): the base asset was priced, and at
  least one collateral was not — its feed reverted, or the Comet holds
  another asset at its index than the registry version describes. The totals
  leave that collateral out, and `collaterals` says which it was.
- `error`: the base asset could not be priced, or — for the rewards routes —
  a price the rewards are valued in: the reward token's, the base asset's, or
  the USD price a base-quoted reward is converted with. The base asset is
  priced in the market's unit through the base feed the registry version
  names, and where that one reverts, through the feed the market's Comet
  names at the block, so that price fails only where neither answers. On a
  market quoted in its base asset, its USD price is read through the USD
  feed the version names alone, which the Comet does not name: where that
  feed does not answer, the market's summaries and their history are
  `error`, whichever base feed answered, and so are the rewards routes
  wherever the rewards are valued with that price. `/summary` still reports
  every field that does not need a price that failed — the section on
  `/summary` below says which — and its `total_collateral_value` leaves out
  a collateral that could not be priced, as in `partially`. Elsewhere — on
  the other routes, and on each such day of a history — only what identifies
  the market is reported, with the node's message:

```json
{ "chain_id": 1, "comet": { "address": "0xe85d…9293" }, "status": "error", "message": "execution reverted" }
```

`/market/{network}/{address}/rewards/summary` names no market in its answer,
so its `error` is `{ "status": "error", "message": … }` alone.

`/account/{address}/rewards` also answers a market as `error` when its
rewards contract pays another token than the one the registry version
describes: what the account is owed is an amount of the token paid, and
reading it as the described one would scale, price and name it wrongly. A
version imported from the rewards contract describes the very token it pays,
which CometRewards sets once, so this guards against a version that was not.
The market stays so until a version describing the token paid is active:

```json
{ "chain_id": 1, "comet": { "address": "0xc3d6…cdc3" }, "status": "error", "message": "the rewards contract pays 0x…, not the COMP the registry version describes" }
```

A summary lists every collateral with its own status, before what it says of
the collateral's token ([Collateral tokens](#collateral-tokens)):

```json
"status": "partially",
"collaterals": [
  { "address": "0xc00e…6888", "symbol": "COMP",  "status": "success", … },
  { "address": "0x57f5…7812", "symbol": "wUSDM", "status": "error", "message": "execution reverted", … }
]
```

A history reports this per day, with the day's `date` and `timestamp`. A
market is read in full again once a registry version that says how to price
the feed is active.

A market whose `creationBlock` in the active version is past the latest
block of its chain is `error` too, on every market route and on
`/account/{address}/rewards`, asked for alone or among others, and in a
history on every day. None of its values can be read, since every index of
a market starts at its creation block, and the other markets are answered
as usual. The message names the block:

```json
{ "chain_id": 1, "comet": { "address": "0x3Afd…0840" }, "status": "error", "message": "creationBlock 33400000 is past the latest block, 23400000" }
```

`/summary` answers it with what the registry version says of the market as
well, as it answers every market, since none of that is read: the rewards
contract and the bulker in `comet`, and the market's keys and labels after
it ([Market registry fields](#market-registry-fields)); and whether an
administrator has marked it inactive, which is read with every request from
the decisions, not from the chain ([Inactive markets](#inactive-markets)):

```json
{ "chain_id": 1, "comet": { "address": "0x3Afd…0840", "rewards": "0x1B0e…5a40", "bulker": "0xa397…00c7" }, "deployment_key": "usdt", "display_name": "USDT", "base_asset_name": "Tether", "is_wrapped_native": false, "is_default": false, "is_institutional": false, "is_inactive": false, "status": "error", "message": "creationBlock 33400000 is past the latest block, 23400000" }
```

Writing an overlay refuses such a block, but a version can hold one that
write never checked — inherited by an import from an overlay written before
it did, say. The market is answered so until a version with the right block
is active, or until the chain reaches the block. From then on it is read
again, but its history repeats the day of that block for every day before
it, so the block still needs correcting.

Only these report a status this way: a node that does not answer still fails
the whole request, with `503 UPSTREAM_UNAVAILABLE`, and so does any other call
that reverts, with `500 INTERNAL` ([Errors](#errors)).

```json
{ "address": "0x1f98…f984", "symbol": "UNI", "status": "error", "message": "asset 3 of the Comet is 0x…, not the UNI the registry version describes", … }
```

## Market labels

The rewards routes — `/market/all-networks/all-contracts/rewards/dapp-data`
and `/account/{address}/rewards` — name each market by the labels the registry
gives it: `base_asset.symbol` is the market's label and
`base_asset.description` its base asset's name — `ETH` and `Ether` for a WETH
market, `USDC.e` (`USDbC` on Base) and `USD Coin (Bridged)` for bridged USDC,
`USD₮0` where Tether renamed its token:

```json
{ "chain_id": 1, "comet": { "address": "0xa175…ae94" }, "base_asset": { "symbol": "ETH", "description": "Ether", … }, … }
```

A version that changes a label is answered as soon as it is active.

`/summary` answers the same two labels as `display_name` and
`base_asset_name` ([Market registry fields](#market-registry-fields)), but
names each collateral by the token's own symbol (`WETH`), as the active
registry version read it from the token when it imported the market. The
history does too, except where the network renames a token in place: bridged
USDC is `USDC.e` there, although its `symbol()` answers `USDC`. One token can
therefore appear under two names across the API, so match a market by
`chain_id` and `comet.address`, never by its symbol.

## Market registry fields

`/summary` answers, beside what it read of each market, what the active
registry version says of it, as `/registry/v1/active` serves the market.
`comet` names the market's Comet (`address`), then its rewards contract
(`rewards`) and its bulker (`bulker`): the market's `contracts.rewards` and
`contracts.bulker`. The rest comes right after `comet`, before `is_inactive`
([Inactive markets](#inactive-markets)) and `status`:

- `deployment_key` (`deploymentKey`): the market's key in the version, unique
  within its chain; with `chain_id` it names the market, such as `usdc`
- `display_name` (`displayName`): its label, such as `USDC`, `ETH` for a
  WETH market, or `USDC.e` — what the rewards routes answer as
  `base_asset.symbol`
- `base_asset_name` (`baseAsset.displayName`): its base asset's name, such
  as `USD Coin` or `Ether` — their `base_asset.description`
- `is_wrapped_native` (`baseAsset.isWrappedNative`): whether its base token
  wraps the chain's own token, as WETH does
- `slug`: the key the website links the market by, where the version gives
  one; without one the website links it by its label, so two markets of a
  network with the same label are told apart by a slug
- `is_default` (`isDefault`): whether it is the market the website opens
  first
- `is_institutional` (`isInstitutional`): whether the website lists it in
  its institutional section

```json
{ "chain_id": 1, "comet": { "address": "0xc3d6…cdc3", "rewards": "0x1B0e…5a40", "bulker": "0xa397…00c7" }, "deployment_key": "usdc", "display_name": "USDC", "base_asset_name": "USD Coin", "is_wrapped_native": false, "is_default": true, "is_institutional": false, "is_inactive": false, "status": "success", … }
```

Each address is checksummed, as `address` is, where `/registry/v1/active`
writes it lowercase. What the version has none of — a rewards contract, a
bulker or a slug, which `/registry/v1/active` answers as `null` — is left
out. None of it is read, so every market has it whatever its `status`, one
the chain has not reached too ([Market status](#market-status)), and a
version that changes it is answered as soon as it is active.

Everywhere else `comet` is the Comet's `address` alone. The rewards routes
answer the rewards contract as `comet_rewards.address`, and the two labels
as `base_asset.symbol` and `base_asset.description`
([Market labels](#market-labels)). A day of a history answers none of it,
and `/market/{network}/{address}/rewards/summary` names no market. None of
them answers `is_inactive` either.

## Inactive markets

`/summary` answers on every market whether an administrator has marked it
inactive: `is_inactive`, a boolean, right after `is_institutional`, on every
entry of all three forms — a `success`, a `partially` and an `error`, and a
market the chain has not reached ([Market status](#market-status)). An
inactive market is one the app takes no new deposits or loans in and lists
apart, while those who hold positions in it still withdraw and repay. It is
an administrator's decision about the market, by its chain and its Comet
(`PATCH /registry/v1/admin/networks/{chain_id}/markets/{comet_address}/inactive`),
and it outlives every registry version.

A market is active unless a decision in force marks it inactive:
`is_inactive` is `true` only for such a market, and `false` for every other
one — a market nobody has decided about, one whose decision was taken back,
and every market while the decisions cannot be read at all: on a database
without migration `0009`, on one that names the version but does not give
them, and on one that cannot be reached with nothing recorded beside the
version it last named. The log then says `the summary could not read the
inactive market decisions`, once a minute, and no header changes. An answer
without the key comes from a release without the decision, and a client reads
its markets as active.

```json
{ "chain_id": 137, "comet": { "address": "0xaeB318360f27748Acb200CE616E389A6C9409a07", … }, "deployment_key": "usdt", "display_name": "USDT0", …, "is_default": false, "is_institutional": false, "is_inactive": true, "status": "success", … }
```

It is none of the other things that sound alike:

- not `status`, which on `/summary` is the status of the price read:
  `success`, `partially` or `error`;
- not the market's lifecycle status in the registry — `enabled`,
  `deprecated` or `disabled` — which `/summary` does not carry: a market whose
  status is `deprecated` is `is_inactive: false` unless it is marked inactive,
  and a `disabled` one is not answered at all;
- not `collaterals[].is_deprecated`, which is about one collateral of the
  market: a market can be inactive with no collateral deprecated, and a
  collateral deprecated in a market that is not;
- not whether a registry version is active — `inActiveVersion` on the
  administrative reads, `REGISTRY_NOT_ACTIVE` — which is about the versions
  and what they hold.

No public `/registry/v1` read carries it, and neither do the history and the
rewards routes; only the inactive market routes under `/registry/v1/admin/`
answer it, as `isInactive`. Marking a market inactive changes nothing else
`/summary` answers: its collaterals are decided and valued as any market's
([Collateral tokens](#collateral-tokens)). The decisions are read with every
request, so a decision is in the next answer, and it needs no new registry
version. When the database cannot be reached, they are the ones the API last
recorded, beside the version it last named, whose `X-Registry-Stale` and
`Cache-Control: no-store` the answer carries, as for the deprecated and the
hidden collaterals ([Collateral tokens](#collateral-tokens)). A client that
camel-cases the answer reads `isInactive`.

## Pagination

Many endpoints are paginated for convenience. If an endpoint is paginated,
responses will include a `pagination_summary` about the returned page.

Clients can control pagination using query parameters:
- `page_size`   - [optional] - [default if not specified: 100]
- `page_number` - [optional] - [default 1]

Clients can navigate to the next page of a response by adding a
querystring like `?page_number=${response.page_number + 1}` to an
endpoint and `GET`ting it again.

## `/market/{network}/{address}/summary`
### description:

Point-in-time summary at the current block of various market statistics:
- Total collateral, supply and borrow value, in the unit the market's price
  feeds answer in: USD, or the base asset for a market quoted in it, such as
  ETH for a WETH market (`total_collateral_value`, `total_supply_value`,
  `total_borrow_value`)
- The same totals in USD (`total_collateral_value_usd`,
  `total_supply_value_usd`, `total_borrow_value_usd`): as they are for a
  market the registry quotes in USD, and converted at the base asset's USD
  price (`base_usd_price`) for one it quotes in its base asset. A client that
  converted the quoted totals itself can read these instead
- Borrow APR
- Supply APR
- Utilization, as the Comet answers it: a fraction scaled by 10^18
- The base asset's price in USD (`base_usd_price`)
- The base asset's price in the unit the market's price feeds answer in
  (`base_price`): what `total_supply_value` and `total_borrow_value` are
  valued at, so either divided by it is an amount of the base asset. It is
  `1.0` through a constant feed, as on a WETH or wstETH market, and WBTC in
  BTC on the WBTC market (`0.9984988`, say), whose feeds answer in BTC and
  whose `base_usd_price` is the price of BTC. On a market quoted in USD it is
  the same number as `base_usd_price` while both are read through one feed
  (below), but a total is still divided by `base_price`. It is written as
  `base_usd_price` is, and not rounded
- What the active registry version says of the market: its rewards contract
  and its bulker beside its Comet, in `comet`, and its keys and labels — see
  [Market registry fields](#market-registry-fields)
- Whether an administrator has marked the market inactive (`is_inactive`) —
  see [Inactive markets](#inactive-markets)
- What could be priced: `status`, and `collaterals` with each collateral's
  own status — see [Market status](#market-status)
- What each collateral's token is: its name and decimals, whether this
  market has it deprecated or hidden, and its roles and decisions across the
  whole chain; what this market holds of the collateral, in USD, and, once
  for the market, the block it read that at (`collateral_value_block`); and
  whether discovery shows the token in this market — see
  [Collateral tokens](#collateral-tokens) below

Every form of the route answers a list: of the one market `{address}` names;
for `all-contracts`, of every market the active version serves on
`{network}`, an empty one where it serves none; and of every market of every
network for `/market/all-networks/all-contracts/summary`.

The collaterals are those the active registry version describes for the
market, in the order the Comet numbers them, and named as the version names
them: a collateral the Comet listed after the version was imported is left
out until a version describes it, and the registry's chain check raises it
meanwhile ([REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#a-market-that-changed-on-chain)).
Where the Comet now holds another asset at a collateral's index, that
collateral is `error`, and its `message` names the asset the Comet holds
there. Each is priced through the feed the Comet reads for it at the block
summarized, and the base asset through the feed the version names for it,
or, where that one reverts, through the feed the Comet names for it at the
block.

#### Collateral tokens

After what was read of it, each collateral says what holds of its token on
its chain, what this market's own decisions make of it, and what this market
holds of it, in fields of its own, in every form of the route. The base asset
has none of them. The market says once, right before `collaterals`, the
block it read those values at (`collateral_value_block`, below).

| Field | Says it of | What it is |
|---|---|---|
| `name` | the token | its name, as the active version has it |
| `decimals` | the token | its decimals, a number |
| `is_deprecated` | this market | whether an administrator marked it deprecated as a collateral of this market's Comet, as `isDeprecated` on the market's collateral in `/registry/v1/active` |
| `is_network_deprecated` | the chain | whether an enabled market of the chain takes it, and every one that does has it deprecated |
| `deprecated_in` | the chain | the Comets of the chain's markets that have it deprecated, checksummed, in the order of their addresses |
| `is_hidden` | this market | whether an administrator hid it as a collateral of this market's Comet, as `isHidden` on the market's collateral in `/registry/v1/active` |
| `hidden_in` | the chain | the Comets of the chain's markets that hide it, checksummed, in the order of their addresses |
| `is_strategic` | the chain | whether an administrator marked the token strategic on the chain |
| `network_roles` | the chain | the roles it plays in the chain's markets: `base`, `reward`, `collateral` |
| `collateral_value_usd` | this market | what this market holds of it as collateral, in USD, a decimal string written as the market's totals are, with every digit: `"1843210.123456"`, and `"10500.0"` for a whole value; `"0"` for what the market holds none of, and `"0.0"` for a price of zero |
| `collateral_value_status` | this market | `fresh`, `exception` or `unavailable` (below) |
| `collateral_value_exception` | this market | the price exception of the registry that priced the value, or the remap that left it unknown (below): `kind`, `price_feed_address`, checksummed, `provenance`, and `expires_at`, an instant, or `null` for one that does not expire; `null` where none did |
| `is_visible` | this market | whether token discovery shows the token in this market, by the rule below, wherever the decisions that could be read settle it (below) |
| `visibility_reason` | this market | why, by the same rule: `hidden`, `deprecated`, `strategic`, `data_unavailable`, `collateral_threshold` or `below_threshold`, where the decisions that could be read settle that as well, so it can be left out beside `is_visible` |

A field of the chain is about the token on the whole chain, never about this
market. A token deprecated in this market and current in another enabled
market that takes it is `is_deprecated: true` here and
`is_network_deprecated: false`.

The value is what this market's Comet holds of the token
(`totalsCollateral`) at the block the summary read the market at, at the
collateral's price at that block — read through the feed the Comet names for
it, or as the registry's price exception for that feed states — and, on a
market quoted in its base asset, converted at `base_usd_price`, as the
market's totals are: so the values that are known add up exactly to the
market's `total_collateral_value_usd`, where that is answered, but for a
remap that fell back (below). What the market holds none of is worth `"0"`,
whatever its price says or fails to say, and a price of zero is `"0.0"`
whatever converts it. What the other markets of the chain hold of the token
takes no part. `collateral_value_status` says what the value is:

| Status | The value |
|---|---|
| `fresh` | what the market holds, at the price the Comet's feed answered at the market's block, or nothing held |
| `exception` | the same, priced by a price exception of the registry: a price it states (`fixed_price`, `zero_price`), or the feed a remap names in place of the one the Comet names, which answered; `collateral_value_exception` names it |
| `unavailable` | not known: the collateral's price could not be read (it is `error`); the Comet holds another asset at its index; on a market quoted in its base asset, `base_usd_price` could not be read; or a remap's replacement reverted while the feed it replaces answered, and `collateral_value_exception` names the remap (below) |

A remap whose replacement reverts at the market's block while the feed it
replaces still answers — a replacement that has stopped answering, since the
summary reads a block after it was deployed — leaves the collateral's value
unknown: the remap retired that feed, and what it still answers is no value
to decide discovery by. The collateral is `unavailable`, without
`collateral_value_usd`, and `collateral_value_exception` names the remap;
discovery shows it (`data_unavailable`) unless this market's Comet hides it
or has it deprecated, or it is strategic. The market's totals still count it,
at the price of the feed the remap replaces, as the history does, so the
values that are known do not add up to `total_collateral_value_usd`: the
total is greater by what the market holds of that collateral at that price.
What the market holds none of is worth `"0"` all the same, and names no
exception. The log says `price feed reverted`, naming the replacement.

`collateral_value_block`, `{ "number", "timestamp" }`, right before
`collaterals`, is the block the market was read at, which dates the value of
each of its collaterals: the summary reads each market at the block of its
minute, the chain's latest block less what the market's creation block
leaves over of a minute's blocks, so markets of one chain may name different
blocks, up to a minute's blocks behind the latest. Its timestamp is the
block's own, from its header, which the summary reads beside the rest of the
market. A value is read with the market, and never carried over from an
earlier minute. Where the node gives no header of that block — a provider
that does not have it yet, or a read of it that failed — the values and their
statuses are answered all the same, and the market leaves out
`collateral_value_block` for that minute; the log says
`block header not read`. A market the chain has not reached answers neither
collaterals nor the block ([Market status](#market-status)). A value that is
not known is left out too, never `null`: `collateral_value_usd` of a value
that is `unavailable`. `collateral_value_exception` is always there, `null`
where no exception priced the value or left it unknown.

`is_visible` and `visibility_reason` are this market's: whether discovery
shows the token here, not whether this market offers it, which is what
`is_deprecated` says. Discovery decides by this market's decisions and this
market's value: a token this market's Comet hides is not shown here
(`hidden`), whatever else holds; otherwise a token it has deprecated is not
shown here (`deprecated`); and any other is shown when an administrator
marked it strategic on its chain (`strategic`), when this market's collateral
of it is worth at least USD 250,000, compared exactly (`collateral_threshold`),
or when that value cannot be read (`data_unavailable`), and is not shown
otherwise (`below_threshold`). What the other markets of the chain hold of
the token, or decide about it, takes no part, and every market the active
version serves is decided so, whatever its status, and whether or not it is
inactive: a token nobody marked strategic, which the chain's markets together
hold USD 250,000 of and each less, is shown in none of them.

A collateral its Comet hides, or has deprecated, stays in `collaterals` and in
`collateral_asset_symbols`, and counts in `total_collateral_value` as any
other collateral: the decisions change nothing of what was read of the market,
and only `is_visible` says whether discovery leaves its token out in this
market.

The decisions are read with every request. The deprecated and the hidden
ones are read as `/registry/v1/active` reads them: when the database cannot
be reached, they are the ones the API last recorded, beside the version it
last named, whose `X-Registry-Stale` and `Cache-Control: no-store` the answer
carries, as are the inactive markets ([Inactive markets](#inactive-markets)).
Where the database named the version but did not give the decisions,
`/registry/v1/active` answers `503`, and the summary counts them as decisions
it could not read. Decisions that cannot be read leave out the
fields they decide, and the summary is answered without them: without the
deprecated ones, `is_deprecated`, `is_network_deprecated` and
`deprecated_in`; without the hidden ones, `is_hidden` and `hidden_in`;
without the strategic ones, which nothing records for an outage,
`is_strategic`. The inactive markets decide nothing of a collateral, and
without them every market is answered active. `is_visible` and
`visibility_reason` take all three kinds, and each is written wherever the
decisions read settle it, whichever way the others went — a client told
nothing shows a token, and one that is not to be shown must not be shown for
want of another decision:

- `visibility_reason`, with `is_visible`, once every kind the rule asks up to
  the one that decides is read: `hidden` as soon as the hidden decisions are
  read, for a collateral whose Comet hides its token; `deprecated` once the
  deprecated ones are read as well, for one whose Comet has it deprecated and
  does not hide it; any other reason once all three kinds are read;
- `is_visible: false` alone where the token is not shown whichever way the
  unread decisions went, though why is not known: a collateral whose Comet
  has it deprecated, while the hidden decisions cannot be read, and one that
  is not strategic and is worth less than the threshold in this market, while
  the hidden or the deprecated ones cannot be read, as on a database without
  migration `0008` or `0007` (the hidden and the deprecated collateral
  routes, below);
- `is_visible: true` alone for a collateral whose Comet neither hides nor
  deprecates its token, worth at least the threshold in this market or of a
  value that cannot be read, while the strategic decisions cannot be read, as
  during an outage of the database;
- neither where a decision that could not be read could change whether the
  token is shown: a collateral its Comet neither hides nor deprecates, worth
  less than the threshold in this market, is told nothing while the strategic
  decisions cannot be read, as a strategic mark would show it.

weETH is a collateral of the USDC, WETH and USDT markets of mainnet. Marked
deprecated in USDT's alone, it is deprecated there, so not shown there, and
still offered by the two others; hidden in USDC's alone, it is not shown
there, and WETH's market, which decided neither, shows it for what it holds of
it. mETH, which USDT's market alone takes, is deprecated there, so across the
whole chain, and discovery does not show it. In USDT's market, whose
`collateral_value_block` is `{ "number": 23512342, "timestamp": 1791201587 }`,
its block of the minute:

```json
{ "address": "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee", "symbol": "weETH", "status": "success", "name": "Wrapped eETH", "decimals": 18, "is_deprecated": true, "is_network_deprecated": false, "deprecated_in": [ "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840" ], "is_hidden": false, "hidden_in": [ "0xc3d688B66703497DAA19211EEdff47f25384cdc3" ], "is_strategic": false, "network_roles": [ "collateral" ], "collateral_value_usd": "2930142.87", "collateral_value_status": "fresh", "collateral_value_exception": null, "is_visible": false, "visibility_reason": "deprecated" }
{ "address": "0xd5F7838F5C461fefF7FE49ea5ebaF7728bB0ADfa", "symbol": "mETH", "status": "success", "name": "mETH", "decimals": 18, "is_deprecated": true, "is_network_deprecated": true, "deprecated_in": [ "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840" ], "is_hidden": false, "hidden_in": [], "is_strategic": false, "network_roles": [ "collateral" ], "collateral_value_usd": "1204.5", "collateral_value_status": "fresh", "collateral_value_exception": null, "is_visible": false, "visibility_reason": "deprecated" }
```

In the weETH of the USDC market, `is_deprecated` is `false` and `is_hidden`
`true`, so discovery does not show it there: `is_visible` is `false`, and
`visibility_reason` `hidden`. Every field of the chain is the same, and its
value is what USDC's market holds, at USDC's block.

Were weETH marked deprecated in WETH's market as well, it would still not be
deprecated across the chain, `is_network_deprecated` being `false` while
USDC's market offers it; and no market would show it: USDC's, which hides it,
for `hidden`, and WETH's and USDT's, which have it deprecated, for
`deprecated`.

The base asset has two prices: its price in the market's unit, `base_price`,
through the version's base feed — or, where that reverts, through the feed
the Comet names at the block — which values `total_borrow_value` and
`total_supply_value`; and its price in USD, `base_usd_price`. On a market
quoted in USD that is the same read, with the same fallback, so the two fail
together, and only where neither feed answers. On one quoted in its base
asset it is read through the USD feed the version names, which the Comet
does not name, so nothing stands in for it. The market is `error` where
either could not be read, with the node's message for the first where it
failed, otherwise for the second, and still reports every field that does
not need a price that failed: it leaves out `base_price`,
`total_borrow_value` and `total_supply_value` where the first failed, and
`base_usd_price` where the second did. A total in USD is there where its
total is and, on a market quoted in its base asset, where `base_usd_price`
is as well. So an `error` reports neither `total_borrow_value_usd` nor
`total_supply_value_usd`, and reports `total_collateral_value_usd` on a
market quoted in USD, the same number as `total_collateral_value`, and on
one quoted in its base asset where `base_usd_price` is there. The totals
stay in the market's unit: on a market quoted in its base asset they are in
the unit its feeds answer in — ETH, wstETH or BTC — and without
`base_usd_price` nothing here converts them to USD. `total_collateral_value`
leaves out each collateral that is `error`, as in `partially`. A USDC market
whose base feed reverts, and which the version gives no rewards contract or
bulker:

```json
[ {
  "chain_id": 1,
  "comet": { "address": "0x…" },
  "deployment_key": "usdc-example",
  "display_name": "USDC",
  "base_asset_name": "USD Coin",
  "is_wrapped_native": false,
  "slug": "usdc-example",
  "is_default": false,
  "is_institutional": false,
  "is_inactive": false,
  "status": "error",
  "message": "execution reverted",
  "borrow_apr": "0.014999999976144",
  "supply_apr": "0.0",
  "total_collateral_value": "0.0",
  "total_collateral_value_usd": "0.0",
  "utilization": "0",
  "collateral_asset_symbols": [ "USDT", "WETH" ],
  "collateral_value_block": { "number": 23512343, "timestamp": 1791201599 },
  "collaterals": [
    { "address": "0xdAC17F958D2ee523a2206206994597C13D831ec7", "symbol": "USDT", "status": "success", "name": "Tether USD", "decimals": 6, … },
    { "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", "symbol": "WETH", "status": "success", "name": "Wrapped Ether", "decimals": 18, … }
  ]
} ]
```

The USDC market of mainnet, abridged to six of its collaterals, weETH among
them, hidden in this market as above:

```sh
$ curl 'localhost:8787/market/mainnet/0xc3d688B66703497DAA19211EEdff47f25384cdc3/summary'
```
```json
[ {
  "chain_id": 1,
  "comet": {
    "address": "0xc3d688B66703497DAA19211EEdff47f25384cdc3",
    "rewards": "0x1B0e765F6224C21223AeA2af16c1C46E38885a40",
    "bulker": "0xa397a8C2086C554B531c02E29f3291c9704B00c7"
  },
  "deployment_key": "usdc",
  "display_name": "USDC",
  "base_asset_name": "USD Coin",
  "is_wrapped_native": false,
  "is_default": true,
  "is_institutional": false,
  "is_inactive": false,
  "status": "success",
  "borrow_apr": "0.024456245200128",
  "supply_apr": "0.008780799134304",
  "total_borrow_value": "291934.56378333468",
  "total_supply_value": "802511.31504732864",
  "total_collateral_value": "736406.32667881067597418742582842",
  "total_borrow_value_usd": "291934.56378333468",
  "total_supply_value_usd": "802511.31504732864",
  "total_collateral_value_usd": "736406.32667881067597418742582842",
  "utilization": "363775913612426560",
  "base_usd_price": "0.99996",
  "base_price": "0.99996",
  "collateral_asset_symbols": [ "COMP", "WBTC", "WETH", "UNI", "LINK", …, "weETH", … ],
  "collateral_value_block": { "number": 23512341, "timestamp": 1791201575 },
  "collaterals": [
    {
      "address": "0xc00e94Cb662C3520282E6f5717214004A7f26888",
      "symbol": "COMP",
      "status": "success",
      "name": "Compound",
      "decimals": 18,
      "is_deprecated": false,
      "is_network_deprecated": false,
      "deprecated_in": [],
      "is_hidden": false,
      "hidden_in": [],
      "is_strategic": false,
      "network_roles": [ "reward", "collateral" ],
      "collateral_value_usd": "431926.105318",
      "collateral_value_status": "fresh",
      "collateral_value_exception": null,
      "is_visible": true,
      "visibility_reason": "collateral_threshold"
    },
    { "address": "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", "symbol": "WBTC", "status": "success", "name": "Wrapped BTC", "decimals": 8, … },
    { "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", "symbol": "WETH", "status": "success", "name": "Wrapped Ether", "decimals": 18, … },
    { "address": "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", "symbol": "UNI",  "status": "success", "name": "Uniswap", "decimals": 18, … },
    { "address": "0x514910771AF9Ca656af840dff83E8264EcF986CA", "symbol": "LINK", "status": "success", "name": "ChainLink Token", "decimals": 18, … },
    …,
    { "address": "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee", "symbol": "weETH", "status": "success", "name": "Wrapped eETH", "decimals": 18, …, "is_hidden": true, "hidden_in": [ "0xc3d688B66703497DAA19211EEdff47f25384cdc3" ], …, "is_visible": false, "visibility_reason": "hidden" },
    …
  ]
} ]
```

The USDC market is quoted in USD, so its totals and their USD form are the
same numbers. A WETH market is quoted in ETH, and reports, for instance:

```json
  "total_supply_value": "250000.5",
  "total_supply_value_usd": "625001250.0",
  "base_usd_price": "2500.0",
```

## `/market/{network}/{address}/historical/summary`
### description:

30 days of historical `/summary`s — two in stage, and one in a local run —
oldest first: each past UTC day at the first block of that day, and the
current day at the latest block. Each day carries its `date`, the
`timestamp` of the block it was read at, its totals in USD converted at
that day's price, and the fields of the summary but `base_price`, whether the
market is inactive ([Inactive markets](#inactive-markets)), what the
registry version says of it
([Market registry fields](#market-registry-fields)) — its `comet` is the
Comet's `address` alone — and what the summary says of each collateral's
token, its value and the block that value was read at
([Collateral tokens](#collateral-tokens)): a collateral is its `address`,
`symbol` and `status`, with its `message` where it is `error`.

Days before the market's creation block repeat its oldest day, with only
the `date` and `timestamp` moved back a day each: their totals, in USD as
well, and their prices are that day's, not values read on those dates.

A day whose base asset could not be priced reports only what identifies the
market, with the node's message ([Market status](#market-status)).

```sh
$ curl 'localhost:8787/market/mainnet/0xc3d688B66703497DAA19211EEdff47f25384cdc3/historical/summary'
```
```json
[
  {
    "chain_id": 1,
    "comet": {
      "address": "0xc3d688B66703497DAA19211EEdff47f25384cdc3"
    },
    "status": "success",
    "borrow_apr": "0.014999999976144",
    "supply_apr": "0.0",
    "total_borrow_value": "0.0",
    "total_supply_value": "0.0",
    "total_collateral_value": "0.0",
    "total_borrow_value_usd": "0.0",
    "total_supply_value_usd": "0.0",
    "total_collateral_value_usd": "0.0",
    "utilization": "0",
    "base_usd_price": "1.0",
    "collateral_asset_symbols": [ "COMP", "WBTC", "WETH", "UNI", "LINK" ],
    "collaterals": [
      { "address": "0xc00e94Cb662C3520282E6f5717214004A7f26888", "symbol": "COMP", "status": "success" },
      ...
    ],
    "timestamp": 1660504680,
    "date": "2022-08-14"
  },
  ...,
  {
    "chain_id": 1,
    "comet": {
      "address": "0xc3d688B66703497DAA19211EEdff47f25384cdc3"
    },
    "status": "success",
    "borrow_apr": "0.024456245200128",
    "supply_apr": "0.008780799134304",
    ...,
    "timestamp": 1663006848,
    "date": "2022-09-12"
  }
]
```

Every day reads the base asset's price from the base feed the active version
names, and where that feed does not answer — on a day before it was
deployed, or after Chainlink retired it while the version still names it —
from the feed the market's Comet named that day. The USD price of a market
quoted in its base asset is read from the USD feed the version names alone,
which its Comet does not name. A day is `error`
([Market status](#market-status)) only where neither feed gave the base
asset's price, or where its USD price could not be read. A collateral the
version remaps to another feed (`deprecated_price_remap`) is read from that
feed, and where it does not answer — on a day before it was deployed — from
the feed its Comet named that day; the collateral is `error`, and the day
`partially`, only when neither answers.

A market whose creation block is past the latest block has no day to
sample ([Market status](#market-status)). It reports the same days as the
other markets of its network, each as its `error` with the day's `date` and
`timestamp`:

```json
{ "chain_id": 1, "comet": { "address": "0x3Afd…0840" }, "status": "error", "message": "creationBlock 33400000 is past the latest block, 23400000", "timestamp": 1758012347, "date": "2025-09-16" }
```

## `/market/{network}/{address}/rewards/summary`
### description:

Point-in-time summary at the most-recently-sampled block (which may not be
the 'latest' block per se) of rewards rates and APRs for a v3 market.

A market the active registry version gives no rewards — the Scroll and Ronin
markets, and a Comet with no rewards configured, such as mainnet ciUSDCv3 —
answers `404` rather than a summary, because there is no reward price to
value its rewards with:

```json
{ "error": { "code": "REWARDS_NOT_AVAILABLE", "message": "Rewards are not available for this market", "requestId": "4f6c1a2e-…" } }
```

`/market/{network}/{address}/rewards/dapp-data` lists the markets whose
rewards can be valued and leaves the others out, so for such a market it
answers an empty list rather than `404`.

```sh
$ curl 'localhost:8787/market/mainnet/0xc3d688B66703497DAA19211EEdff47f25384cdc3/rewards/summary'
```
```json
{
  "status": "success",
  "supply_rewards_apr": "0.01753045422122093652885",
  "borrow_rewards_apr": "0",
  "supply_rewards_rate_per_second": "0.000011574074074",
  "borrow_rewards_rate_per_second": "0.001145833333333"
}
```

## `/governance/{network}/all/proposals`
### description:

Aggregate of all governance proposals across Governors alpha and bravo.

Each action of the page is described against the contracts this API knows
by name, with the markets of the active registry version merged in, every
token they name and every price feed they read, and the disabled markets it
holds, with theirs: a market is named by its contract name, or its label
where it has none, a token by its symbol and a feed as `PriceFeed`, each
linked at its checksummed address, and a cap or an amount of a token is
written at the decimals the version read for it. COMP, WETH on Ethereum,
Optimism and Base, ETH and the other underlyings of the V2 cTokens,
Arbitrum's bridged USDC (USDC.e), and on Ethereum the tokens and the two
feeds the constants write in lowercase (cbBTC, USDe, tBTC, LBTC, pumpBTC,
wstETH, cbETH, KNC and stETH) keep the names and links the constants give
them, a token at the decimals the version read where it holds one. A
market, token or feed that the version does not hold and the constants do
not name reads as its address. When the registry cannot be read, or no
version is active, every action is described against the constants alone:
every market, and every token and feed the constants do not name, then
reads as its address. The cap `updateAssetSupplyCap` sets for such a token,
and an amount of it bridged, are then written at 18 decimals, and any other
call that needs its scale, such as a transfer, is shown as it was made.
`addAsset` writes the new asset's cap at the decimals its configuration
states. `updateAssetSupplyCap` and the calls that bridge a token state
none, so the cap or the bridged amount of a token neither the constants nor
the version know — such as one added to a market since the version was
imported — is written at 18 decimals until a version describes it. A
contract the version lists as a token is named as the token even where it
is a price feed too. A Comet the version holds is a token too, at the
decimals of its base asset: a cap or an amount of it is written as a
token's is. Where another market lists such a Comet as a collateral, it
keeps its market's name if the version serves that market, and is named as
that token if it holds it disabled. A transfer of uint256's maximum is
shown as it was made, whatever the token: a Comet reads that amount as the
whole balance. An amount transferred, a cap or a V2 market's reserve
reduction that two decimals would write as 0.00, although it is not zero, is
written in full. Three feeds read as their address whether the registry
answers or not, since the constants no longer name them and no market of
the version reads them: COMP / wstETH on Ethereum
(`0x39b44c5d7469f50E9500A2de36d9e3DbB6f9278e`), AERO / USD on Base
(`0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0`) and USDe / USD on Mantle
(`0xc49E06B50FCA57751155DA78803DCa691AfcDB22`). Every name in the text of a
link, a constant's as well as one from the version, has a backslash before
each `\`, `` ` ``, `*`, `_`, `~`, `[`, `]`, `<`, `>` and `&` it holds,
which a Markdown renderer does not show, and a line break in it is written
as a space.

Query parameters:
- Pagination: `page_size`, `page_number`
- `proposal_ids=123,124,...` [optional] - filter proposals to only those
  having one of the given ids, separated by commas in one parameter.

```sh
$ curl 'localhost:8787/governance/mainnet/all/proposals'
```
```json
{
  "proposals": [{
    "eta": 0,
    "title": "Risk Parameter Updates for 3 Compound V2 Assets",
    "proposer": {
      "image_url": "https://profile.compound.finance/1I3iRJq3n4aVeBhYcyL7bhxUpZOHZL-9R/nzKJc1EDRNNO87PtFH0XxQdObjdeQ14LUpiupTgcz2U=",
      "account_url": "http://gauntlet.network",
      "display_name": "Gauntlet",
      "address": "0x683a4f9915d6216f73d6df50151725036bd26c02"
    },
    "end_block": 16555597,
    "start_block": 16535887,
    "description": "## Simple Summary\n\nA proposal to adjust three (3) risk parameters (collateral factor & borrow cap) across three (3) Compound V2 assets. [... elided for example ...]",
    "id": 147,
    "for_votes": "320010.010736308276631616",
    "against_votes": "0.0",
    "actions": [
      {
        "data": "{long hexadecimal abi-encoded calldata string}",
        "value": "0.0",
        "title": "[Comptroller](https://etherscan.io/address/0x3d9819210a31b4961b30ef54be2aed79b9c9cd3b)._setMarketBorrowCaps([\"[cYFI](https://etherscan.io/address/0x80a2ae356fc9ef4305676f7a3e2ed04e12c33946)\"], [30000000000000000000])",
        "target": "0x3d9819210A31b4961b30EF54bE2aeD79B9c9Cd3B",
        "signature": "_setMarketBorrowCaps(address[],uint256[])"
      },
      ...
    ],
    "states": [
      {
        "state": "pending",
        "start_time": 1675119155,
        "end_time": 1675277981,
        "transaction_hash": "0x2aa0c68b2f434610189d69fb8e2bdc0ac4cfd7a913f48ed0c6b7ea5d798b572c"
      },
      {
        "state": "active",
        "start_time": 1675277687,
        "end_time": 1675515881
      }
    ]
  }, ...],
  "pagination_summary": {
    "page_size": 100,
    "page_number": 1,
    "total_pages": 2,
    "total_entries": 147
  }
}
```

## `/governance/{network}/all/proposal_vote_receipts`
### description:

Aggregate of proposal vote receipts across Governors alpha and bravo. Must
be filtered by at least one of account (by address) or proposal (by id).

Query parameters:
- Pagination: `page_size`, `page_number`
- One of `account` or `proposal_id` is _required_
- `account` - voter account address for which to retrieve vote receipts
- `proposal_id` - proposal id for which to retrieve vote receipts
- `support` - `true` or `false` - [optional] - [default undefined]
  - `true` filters receipts to votes `For`;
  - `false` filters receipts to votes `Against`;
  - `undefined` returns receipts regardless of vote direction
- `with_proposal_data` - `true` or `false` - [optional] - [default false]
  - `true` populates the `"proposal"` field of the response; each proposal
    is described as the proposal list describes it
  - `false` sets the `"proposal"` field to `null` (this is the default)

Proposal:

```sh
$ curl 'localhost:8787/governance/mainnet/all/proposal_vote_receipts?proposal_id=147`
```
```json
{
  "proposal_vote_receipts": [
    {
      "proposal_id": 147,
      "proposal": null,
      "voter": {
        "image_url": "https://profile.compound.finance/1LFz91R1wl7kkYjjVFQ9uvB2h0jWPqb00/GtDl1nWWOiGk4SNbZ1+eEpNPU+8v6Nz/uVEVPWTMRhc=",
        "account_url": null,
        "display_name": "Robert Leshner",
        "address": "0x88fb3d509fc49b515bfeb04e23f53ba339563981"
      },
      "support": null,
      "votes": "186754.192640718136614743"
    },
    {
      "proposal_id": 147,
      "proposal": null,
      "voter": {
        "image_url": "https://profile.compound.finance/1vxjBH3ddZtM_p_Bi1TpcHvsaYP67nz7M/A+8p1Wj7ZbWuVMYfaR+IIkqZxvHcS9Y4rczaZiU/7eE=",
        "account_url": "https://twitter.com/MonetSupply",
        "display_name": "MonetSupply",
        "address": "0x8d07d225a769b7af3a923481e1fdf49180e6a265"
      },
      "support": true,
      "votes": "70005.238935992282967464"
    },
    ...
  ],
  "pagination_summary": {
    "page_size": 100,
    "page_number": 1,
    "total_pages": 1,
    "total_entries": 23
  }
}
```

Account:

```sh
$ curl 'localhost:8787/governance/mainnet/all/proposal_vote_receipts?account=0x8169522c2c57883e8ef80c498aab7820da539806`
```
```
{
  "proposal_vote_receipts": [
    {
      "proposal_id": 146,
      "proposal": null,
      "voter": {
        "image_url": "https://profile.compound.finance/19mpm2y_kPC8HdbzW50ercV93JE7Tnx_2/j3OputhhpMt8atjfg1M/pvLwYbAnQNqG1kf7bgxq6Ao=",
        "account_url": "https://twitter.com/justHGH",
        "display_name": "Geoffrey Hayes",
        "address": "0x8169522c2c57883e8ef80c498aab7820da539806"
      },
      "support": true,
      "votes": "101000.024654469732833014"
    },
    {
      "proposal_id": 129,
      "proposal": null,
      "voter": {
        "image_url": "https://profile.compound.finance/19mpm2y_kPC8HdbzW50ercV93JE7Tnx_2/j3OputhhpMt8atjfg1M/pvLwYbAnQNqG1kf7bgxq6Ao=",
        "account_url": "https://twitter.com/justHGH",
        "display_name": "Geoffrey Hayes",
        "address": "0x8169522c2c57883e8ef80c498aab7820da539806"
      },
      "support": true,
      "votes": "101000.024654469732833014"
    },
    ...
  ],
  "pagination_summary": {
    "page_size": 100,
    "page_number": 1,
    "total_pages": 1,
    "total_entries": 27
  }
}
```

## `/governance/{network}/comp/accounts`
### description:

Aggregate of COMP-holder account addresses that participate in governance,
ordered by their delegated voting power (not by their actual COMP
balance).

Query parameters:
- Pagination, which is checked and not applied: without `addresses`, the
  answer is the 20 accounts with the most voting power, as Tally ranks them.
  - `page_size` - at most 20
  - `page_number` - `1` only
- `addresses` - account addresses to filter down to from all accounts

A `page_size` over 20, another `page_number` or an address that is not one
is a `400` with a line of plain text.

```sh
$ curl 'localhost:8787/governance/mainnet/comp/accounts'
```
```json
{
  "accounts": [
  {
    "address": "0xea6C3Db2e7FCA00Ea9d7211a03e83f568Fc13BF7",
    "display_name": "Polychain Capital",
    "image_url": "https://static.tally.xyz/7b888910-fdfb-40af-84b1-09847c6054b2_400x400.jpg",
    "account_url": null,
    "balance": "0.11499365783869876",
    "votes": "330977.3351898968",
    "vote_weight": "330977.3351898968",
    "rank": 1,
    "proposals_voted": 39,
    "total_delegates": 160
    },
    {
    "address": "0x61258f12C459984F32b83C86A6Cc10aa339396dE",
    "display_name": "Bain Capital Ventures",
    "image_url": "https://static.tally.xyz/ec86fb34-7b21-4288-966f-37ace859bd9d_400x400.jpg",
    "account_url": null,
    "balance": "0",
    "votes": "256766.59314398907",
    "vote_weight": "256766.59314398907",
    "rank": 2,
    "proposals_voted": 4,
    "total_delegates": 60
    },
    {
    "address": "0x9AA835Bc7b8cE13B9B0C9764A52FbF71AC62cCF1",
    "display_name": "a16z",
    "image_url": "https://static.tally.xyz/c8cb82c3-dc7d-4abb-8944-681fb9367df0_400x400.jpg",
    "account_url": null,
    "balance": "0",
    "votes": "256018.63638743947",
    "vote_weight": "256018.63638743947",
    "rank": 3,
    "proposals_voted": 36,
    "total_delegates": 306
    },
    {
    "address": "0x8169522c2C57883E8EF80C498aAB7820dA539806",
    "display_name": "Geoffrey Hayes",
    "image_url": "https://static.tally.xyz/b561b1a4-f258-418f-9dab-c80220d7d7ab_400x400.jpg",
    "account_url": null,
    "balance": "0",
    "votes": "101000.02465446974",
    "vote_weight": "101000.02465446974",
    "rank": 4,
    "proposals_voted": 17,
    "total_delegates": 17
    },
    {
    "address": "0x8d07D225a769b7Af3A923481E1FdF49180e6A265",
    "display_name": "MonetSupply",
    "image_url": "https://static.tally.xyz/4d829585-3f22-4042-a21c-c14bec45e81a_400x400.jpg",
    "account_url": null,
    "balance": "0",
    "votes": "70002.9378630117",
    "vote_weight": "70002.9378630117",
    "rank": 5,
    "proposals_voted": 79,
    "total_delegates": 25
    }
    ...
  ]
}
```

## `/governance/{network}/comp/history`
### description:

High level metadata for COMP governance, including the COMP (governance token)
remaining to distributed, the number of votes delegated with COMP, the number
of addresses with votes, and the number of proposals created so far (to be voted on).

NOTE: `comp_remaining` is calculated as the sum of COMP balances across Timelock,
Comptroller and Reservior, which is slightly different from the corresponding field
`total_comp_allocated` in the equivalent V2 endpoint. This is OK as discussed in
https://discord.com/channels/402910780124561410/796451735803002900/1070420107429421076

```sh
$ curl 'localhost:8787/governance/mainnet/comp/history'
```

```json
{
  "votes_delegated": "2649756.603949650754462612",
  "voting_addresses": 4824,
  "proposals_created": 147,
  "comp_remaining": "2481940.263123554206402576",
}
```

## `/governance/{network}/comp/distribution`
### description:

High level data around COMP distribution, including the rate that COMP is
being distributed daily and the remaining COMP left to be distributed.
Also includes COMP distribution data per cToken market.

```sh
$ curl 'localhost:8787/governance/mainnet/comp/distribution'
```
```json
{
  "comp_rate": "0.176",
  "daily_comp": "1267.20",
  "markets": [
    {
      "address": "0xb3319f5d18bc0d84dd1b4825dcde5d5f7266d407",
      "symbol": "cZRX",
      "underlying_address": "0xe41d2489571d322189246dafa5ebde1f4699f498",
      "underlying_name": "0x",
      "underlying_symbol": "ZRX",
      "supplier_daily_comp": "0.00",
      "borrower_daily_comp": "0.00",
    },
    {
      "address": "0x5d3a536e4d6dbd6114cc1ead35777bab948e3643",
      "symbol": "cDAI",
      "underlying_address": "0x6b175474e89094c44da98b954eedeac495271d0f",
      "underlying_name": "DAI",
      "underlying_symbol": "DAI",
      "supplier_daily_comp": "241.20",
      "borrower_daily_comp": "241.20",
    },
    ...
  ]
}
```

## `/legacy/mainnet/ctokens`
### description:

Retreive Compound V2 CTokens data

```sh
$ curl 'localhost:8787/legacy/mainnet/ctokens'
```
```json
{
   "cToken":[
      {
         "name":"Compound 0x",
         "underlying_name":"0x",
         "symbol":"cZRX",
         "underlying_symbol":"ZRX",
         "token_address":"0xb3319f5d18bc0d84dd1b4825dcde5d5f7266d407",
         "underlying_address":"0xe41d2489571d322189246dafa5ebde1f4699f498",
         "borrow_rate":"0.04409829738476745",
         "supply_rate":"0.0019605539072082845",
         "borrow_cap":"1000000.0",
         "collateral_factor":"0.65",
         "comp_borrow_apy":"0",
         "comp_supply_apy":"0",
         "exchange_rate":"0.0206015410768160280046446513",
         "reserve_factor":"0.25",
         "reserves":"1788100.867423172906350829",
         "total_borrows":"464884.6338852752485902",
         "total_supply":"372902485.32525833",
         "underlying_price":"0.249232",
         "total_supply_value":"1914691.41028132422080528337928",
         "total_borrow_value":"115864.1270724949207566327264"
      },
      ...
   ]
}
```

## `/legacy/mainnet/gas-price`
### description:

Retreive gas prices for Ethereum mainnet.

```sh
$ curl 'localhost:8787/legacy/mainnet/gas-price'
```
```json
{
   "fastest":{
      "value":"23000000000"
   },
   "fast":{
      "value":"23000000000"
   },
   "average":{
      "value":"23000000000"
   },
   "safe_low":{
      "value":"23000000000"
   }
}
```

## `/account/{account_address}/transaction_history`
### description:

Retrieves comet transaction history for a given account address.

Query parameters:
- `limit` (optional): number of max items to retrieve. Default and max is 15.
- `markets[]` (optional): array of markets filter to be included in the response. Default is every market whose history the active version serves. A market of a testnet is refused with `TESTNET_NOT_SERVED` ([The market registry](#the-market-registry)), and one whose history the active version does not serve with a `400`, `Invalid market address …`. (e.g. filter only Ethereum cUSDCv3 market `markets[]=1_0xc3d688B66703497DAA19211EEdff47f25384cdc3`)
- `actions[]` (optional): array of actions to filter transactions by. Default is all actions. (e.g. filter only borrow actions `actions[]=Borrow`)
- `cursor` (optional): The first response (with no cursor parameter) will return with a cursor value, to pass that cursor value will allow request to get more transaction history further in the past.

Each action names its token by address, and by the symbol the active
registry version gives it, and states its amount at the decimals the version
read for the token. The token is looked up among every market of the network
that is not `disabled`, so a collateral a market listed after the version
was imported takes the symbol and decimals of another market that has it. A
token none of them has — such a collateral, or a reward token a market
started paying after the import — has an empty `symbol`, and its amount is
read at the decimals the token itself reports, until a version describes it
for one of them.

A cursor holds a position in the logs of every market whose history its
version serves, whatever `markets[]` keeps. Markets that share a rewards
contract are read together, in ranges of blocks counted from the earliest
creation block among them. A cursor stays valid across registry versions that
read the same markets from the same blocks — a rollback, a new import of the
same source, a market given a new label — and each page names the version
that answered it. A version that reads other markets ends it, and so does one
that counts their ranges from another block, as a corrected creation block
can; every version ends a cursor issued before the registry, whatever that
one reads. The request answers `409`, and the client restarts pagination
without a cursor. `markets[]` is checked first as far as it can be without
the registry, so a testnet market is refused as above, cursor or not. The
cursor is then judged before the filter's markets are resolved against the
active version: a version that no longer serves the history of a market the
filter names ends the cursor with this `409` too, and the first page of the
new pagination refuses that market. `cursorRegistryVersionId` names the
version the cursor was issued against, and is `null` for a cursor issued
before the registry:

```json
{
  "error": {
    "code": "REGISTRY_VERSION_CHANGED",
    "message": "the markets of the registry changed; restart pagination without a cursor",
    "requestId": "4f6c1a2e-...",
    "details": {
      "cursorRegistryVersionId": "8f1e0f3c-...",
      "registryVersionId": "b2c4d6e8-..."
    }
  }
}
```

A value that is not a cursor this API handed out is a `400` with the text
`Cursor is invalid`.

```sh
$ curl 'localhost:8787/account/0xcfc50541c3dEaf725ce738EF87Ace2Ad778Ba0C5/transaction_history?limit=30&actions[]=Borrow&markets[]=1_0xc3d688B66703497DAA19211EEdff47f25384cdc3'
```
```json
{
  "done": true,
  "cursor": "6e6069b3ebd443fef9538aa8f22ffc087e5429264f8dce214c7bda1efc5817cc",
  "item_count": 12,
  "item_limit": 15,
  "items": [
    {
      "transaction_hash": "0x0b10edd47ea1611a701579f0c4541da188c0c341b08808079d5f730c68e27234",
      "timestamp": 1678499891,
      "network": {
        "chain_id": 1,
        "alias": "mainnet"
      },
      "initiated_by": {
        "image_url": null,
        "account_url": null,
        "display_name": null,
        "address": "0xcfc50541c3deaf725ce738ef87ace2ad778ba0c5"
      },
      "item_type": "Bulk",
      "actions": [
        {
          "action_type": "Borrow",
          "event_type": "Withdraw",
          "contract": {
            "address": "0xc3d688b66703497daa19211eedff47f25384cdc3"
          },
          "token": {
            "address": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            "symbol": "USDC"
          },
          "amount": "500000.0"
        }
      ]
    },
    {
      "transaction_hash": "0x26c71588d841fb9826b4ffe0326b899bcf592453b7082d05094bd059f0e72595",
      "timestamp": 1678491743,
      "network": {
        "chain_id": 1,
        "alias": "mainnet"
      },
      "initiated_by": {
        "image_url": null,
        "account_url": null,
        "display_name": null,
        "address": "0xcfc50541c3deaf725ce738ef87ace2ad778ba0c5"
      },
      "item_type": "Unit",
      "actions": [
        {
          "action_type": "Borrow",
          "event_type": "Withdraw",
          "contract": {
            "address": "0xc3d688b66703497daa19211eedff47f25384cdc3"
          },
          "token": {
            "address": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            "symbol": "USDC"
          },
          "amount": "1440000.0"
        }
      ]
    }
    ...
  ]
}
```

# Registry v1

Everything under `/registry/v1` is answered by the registry, including its
errors, which use the [envelope](#errors) every endpoint uses:

```json
{ "error": { "code": "CONFLICT", "message": "...", "requestId": "...", "details": { "code": "SYNC_ALREADY_RUNNING" } } }
```

`error.code` is the kind of answer: `BAD_REQUEST` (400), `UNAUTHORIZED`
(401), `FORBIDDEN` (403), `NOT_FOUND` (404), `METHOD_NOT_ALLOWED` (405),
`CONFLICT` (409), `PAYLOAD_TOO_LARGE` (413), `UNPROCESSABLE` (422),
`RATE_LIMITED` (429), `REGISTRY_NOT_ACTIVE` (503), `UPSTREAM_UNAVAILABLE` (503)
and `INTERNAL` (500); the market endpoints add `REWARDS_NOT_AVAILABLE` (404),
`REGISTRY_VERSION_CHANGED` (409) and `TESTNET_NOT_SERVED` (400), described
with them. A failure the registry names more precisely — an import, a chain
read, an overlay, a move of the active version — carries its own code in
`details.code`, such as `SYNC_ALREADY_RUNNING`, `OVERLAY_FEED_UNREADABLE` or
`APPROVAL_REQUIRED`, under the kind of answer it is; a monitor matches
`details.code` for those. Besides
`REGISTRY_NOT_ACTIVE`, only a source or a node provider that did not answer,
a database that could not be reached, and a database without the migration of
the tables a route reads — the token policies' on the token policy routes,
the deprecated collaterals' on `/active`, the market reads and the deprecated
collateral routes, the hidden collaterals' on the same reads and the hidden
collateral routes, and the inactive markets' (`0009`) on the inactive market
routes alone — are a `503`, here as on every endpoint ([Errors](#errors)):
those are the answers worth trying again, but for a move or an approval,
which may have been made all the same: `GET …/versions/{version_id}` lists it
if it was, and is where to look before sending it again.

Every `CONFLICT` names in `details.code` the conflict it met, which is what a
script matches; the message says the same to a person, and may change. An
overlay write below is any of `PUT …/overlay` and `PUT …/overlays`:

| `details.code` | Answered by | Means |
|---|---|---|
| `SYNC_ALREADY_RUNNING` | `POST …/admin/sync` | an import is running: another invocation holds its run right now, or the request carries what only a new run takes — `sourceCommitSha`, `forceNewAttempt` or `holdForReview` |
| `SYNC_RUN_HELD` | `POST …/sync-runs/{sync_run_id}/cancel` | an invocation holds the run until the time the message names |
| `SYNC_RUN_ENDED` | `POST …/sync-runs/{sync_run_id}/cancel` | the run has already ended |
| `IMPORT_STILL_RUNNING` | `POST …/validate` | the candidate's import is still running |
| `CANDIDATE_CHANGED` | `POST …/validate` | an overlay was written to the candidate while it was being checked |
| `CANDIDATE_STATE_CONFLICT` | `POST …/approve`, `POST …/activate`, `POST …/rollback` | the version is not validated; `expectedActiveVersionId` no longer names the version that is on; another move was recorded while an activation or a rollback was deciding, even when the moves in between brought the same version back; an approval's `expectedSnapshotChecksum` is not the version's snapshot; or an approval names the version that is on |
| `APPROVAL_REQUIRED` | `POST …/activate` | no approval the activating token may use: one by another name, in force, given while the version now on was on, and neither used nor overtaken by a move recorded after it that switched the version on; or the one it was to use expired, by the database's clock, between the worker's check and the write |
| `ROLLBACK_TARGET_INVALID` | `POST …/rollback` | the version is not the one a rollback may restore now — the version the one on replaced when it was last activated, if that is older — which the message names, or says there is none |
| `VERSION_NOT_IMPORTING` | an overlay write | the version is no longer importing, so it cannot be changed |
| `OVERLAY_CHANGED` | an overlay write | a scope holds another overlay than the digest it was decided against, and `details.current` names the one it holds; or another write to the candidate landed in the middle of this one |
| `SLUG_TAKEN` | an overlay write | another market of the network keeps the slug a market's document names |
| `DEFAULT_TAKEN` | an overlay write | a market's document says `isDefault: true` while another market of the version is the default |
| `REWARD_FEED_WITHOUT_REWARD` | an overlay write | a market's document names a `rewardPriceFeed`, and its rewards contract names no reward token |
| `TOKEN_LEFT_REGISTRY` | `PATCH …/policy`, `POST …/token-policies/apply` | a version without the token, or without a token of the list, was activated while it was being written |
| `COLLATERAL_LEFT_REGISTRY` | `PATCH …/deprecated`, `POST …/deprecated-collaterals/apply`, `PATCH …/hidden`, `POST …/hidden-collaterals/apply` | a version whose market does not take the collateral, or a collateral of the list, was activated while it was being written |
| `MARKET_LEFT_REGISTRY` | `PATCH …/inactive`, `POST …/inactive-markets/apply` | a version without the market, or without a market of the list, was activated while it was being written |
| `DECISION_CHANGED` | `POST …/token-policies/apply`, `POST …/deprecated-collaterals/apply`, `POST …/hidden-collaterals/apply`, `POST …/inactive-markets/apply` | a decision apply found already as the list says, and so only checked, was no longer so when the list was written |

Public reads carry `X-Registry-Version` and `X-Registry-Checksum`, which a
browser can read. Every one of them is cacheable by its version, carries
an `ETag`, and answers `304` to an `If-None-Match` that names what it
would send; `/active` and the market reads are cacheable by the deprecated
and the hidden flags they carry as well, which their tag names. A tag
also names the revision of what this API sends for a version, which a
release moves on when it changes that for a version already active,
as the one that added those flags did: a copy an earlier release sent
is then sent again, not confirmed. The tags are compared weakly, as
RFC 9110 has it: `W/"…"`, which is what a browser sends back for a response
Cloudflare compressed, names the same as the tag itself; `*` names any; and a
list of tags names what any tag in it names. A header that is none of those
is answered with the body, and so is every request while an answer comes from
the cache because the database cannot be reached. They answer
`503 REGISTRY_NOT_ACTIVE` when no version is active, and
`503 UPSTREAM_UNAVAILABLE` when the database cannot be reached and no older
version may be served instead. A path is matched with or without a trailing
slash.

A public read that fails after the active version was read names that
version in the same two headers: a chain or a market it does not serve
(`404`), a malformed chain id or address on the market reads (`400`), and a
`503` that came after it, such as one for deprecated or hidden flags that
could not be read, with nothing recorded or beside a version the database
gave rather than the cache, or for a database without migration `0007` or
`0008`. When that version came from the cache because the database could not
be reached, the answer also carries `X-Registry-Stale` and
`Cache-Control: no-store`. An answer given before any version was read names
none: an unknown path, a method the route does not take, the two `503`s of
the paragraph above, and a version id `/registry/v1/versions/{version_id}`
does not know.

A `{chain_id}` is written in decimal without a leading zero — `1`, never
`01`, `0x1`, `1e0` or `1.0` — in every path that takes one and in the keys of
`PUT …/overlays`, and is at most 9007199254740991; anything else is `400`,
so that one resource has one URL.

Administrative routes require `Authorization: Bearer <token>` — a `401` names
the scheme in `WWW-Authenticate` — and answer no CORS headers at all. The
scheme is read in any case, and one space or more may follow it; a header
with anything after the token is answered as one without a token. The
examples below show each request alone: send a token to a deployed
environment as [REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#before-you-start)
does, behind its check of how Cloudflare routes the address, in the same
command.

They take requests over `https` only. A request under `/registry/v1/admin`
that comes over plain `http` — a preflight, or a path no route takes, among
them — is refused with `403 FORBIDDEN`, `details.code` `HTTPS_REQUIRED` and
the message `the administrative API takes requests over https only`, before
its token is read and before its address spends anything of its budget
(below). The worker never redirects it: a redirect would have the client
send its token again, and let a script given an `http` URL go on working.
On a custom domain, such a request reaches the worker only while the
domain's Cloudflare zone does not redirect `http` to `https` itself: the
zone's Always Use HTTPS setting, or a redirect rule, answers before any
worker runs ([REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#before-you-start)
says how to check). Either way, a token sent over `http` has crossed the
network in clear text: its entry is dropped from the list at once, as one
that may have leaked, not rotated out, and its holder is given a new one
([REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#the-admin-tokens)).
A worker run on one's own machine takes `http` at `localhost`, `127.0.0.1`
and `[::1]`.

What they answer is kept by no cache: every answer under
`/registry/v1/admin`, whatever it says, a refusal and a preflight included,
carries `Cache-Control: no-store` and `Pragma: no-cache`, so neither a
browser nor anything between it and the worker keeps a copy of the
registry's state or of who changed it.

Each token has a name and a role. The name is who holds the token, and every
change the token makes is recorded under it: the `actor` of an approval, an
activation, a rollback, an overlay event or the event of a decision about a
token, a collateral or a market, the `updatedBy` of that decision, the
`requestedBy` of an import it asks for and the `createdBy` of that import's
version, and the name in a cancelled run's `cancelled by <name>: <reason>`.
A validation, which decides nothing, is the one command that records no
name: it records the checks it ran. The role is what the token may call,
and each role may call everything the one before it may:

| Role | May call |
|---|---|
| `monitor` | `GET /registry/v1/admin/status` |
| `reader` | every `GET` under `/registry/v1/admin`, and the reviews of a list of decisions, which write nothing: `POST …/token-policies/review`, `POST …/deprecated-collaterals/review`, `POST …/hidden-collaterals/review` and `POST …/inactive-markets/review` |
| `operator` | besides, `POST …/sync`, `POST …/sync-runs/{sync_run_id}/cancel`, and the overlay writes: `PUT …/networks/{chain_id}/overlay`, `PUT …/markets/{chain_id}/{deployment_key}/overlay` and `PUT …/overlays` |
| `admin` | besides, `POST …/validate`, `POST …/approve`, `POST …/activate` and `POST …/rollback`, and the decisions about tokens, collaterals and markets: `PATCH …/policy`, `PATCH …/deprecated`, `PATCH …/hidden`, `PATCH …/inactive`, `POST …/token-policies/apply`, `POST …/deprecated-collaterals/apply`, `POST …/hidden-collaterals/apply` and `POST …/inactive-markets/apply` |

`POST …/validate` is not the only way a version validates: an import that is
not held for review validates its draft by itself once it completes, whoever
asked for it. What is served is decided by `POST …/activate` and
`POST …/rollback` alone.

A version is switched on by two people. An admin approves it
(`POST …/approve`), and an admin of another name activates it
(`POST …/activate`): names, not tokens, are people, so two tokens of one
holder — a token and the one rotated in for it — never approve each other's
activation. There is no role of its own for approving: any admin may approve
what another switches on. A rollback (`POST …/rollback`) needs nobody's
approval, so that undoing a bad version takes one person, but it goes back
one step only: to the version the one on replaced when it was last
activated, if that is older. Going further back is another rollback, and
going anywhere else is an activation. Every approval, and every move that
changes what is served, is announced (below).

A decision about a token, a collateral or a market is one admin's: a token
marked strategic, a collateral marked deprecated or hidden, a market marked
inactive, one at a time or by a list applied. It takes effect as soon as it
is made, needs nobody's approval, and is not announced.

An environment lists its tokens in the secret `COMET_REGISTRY_ADMIN_TOKENS`
([REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#the-admin-tokens)), and takes
no other token.

- A token the environment does not list is refused with `401`, the message
  `the bearer token is not valid` and `Bearer error="invalid_token"`; so is a
  token past its expiry, with the message `the bearer token has expired`.
- A token whose role does not reach the route is refused with
  `403 FORBIDDEN` and `WWW-Authenticate: Bearer error="insufficient_scope"`.
  The message names the token, its role and the role the route needs, which
  `details` carries as `role` and `requiredRole`. A method the path does not
  take is still `405`, whatever the role.
- An environment that lists no token — no list, a blank one, or `[]` — or
  whose list the worker cannot read, such as one with an entry that names a
  field twice, or two tokens of one name that both last more than 31 days by
  the worker's clock, which a rotation would leave taken for good, answers
  `403 FORBIDDEN` to every administrative request that reaches its token
  check, whatever it carries, and asks for no token: a malformed list refuses
  every token, those of its well-formed entries too. Step 4 of the runbook's
  "The admin tokens" holds a rotation to 30 days before it puts a list, a day
  short of it, for the clocks.
  The address limit below comes first, so a request past it is `429` all the
  same, and a path no route takes is `404`. The message says which: the API
  is not configured, or
  `COMET_REGISTRY_ADMIN_TOKENS is malformed`, for which the worker's log line
  `registry route refused`, under the answer's `requestId`, names the entry
  and what is wrong with it.

Every administrative request that comes over `https`, or over `http` to a
worker run on one's own machine, is rate limited twice, reads as well as
commands:

- First, before its token is checked or its path is matched, by the address
  it comes from: 60 a minute for each address — for each /64 of an IPv6
  one, since a client can send from any address of its /64. Guessing a token,
  or a path, costs as much as a request with the right one, and once an
  address has spent its budget the right token is refused from it as well.
- Then, once its token is checked and its role reaches the route, by its
  token: 30 a minute for each token and each family of routes. Every read
  shares one budget, and each kind of command has one of its own.
  `POST …/token-policies/review`, `POST …/deprecated-collaterals/review`,
  `POST …/hidden-collaterals/review` and `POST …/inactive-markets/review`,
  which write nothing, count as reads;
  the decisions an administrator makes about what the app offers and what
  discovery shows — `PATCH …/policy`, `POST …/token-policies/apply`,
  `PATCH …/deprecated`, `POST …/deprecated-collaterals/apply`,
  `PATCH …/hidden`, `POST …/hidden-collaterals/apply`, `PATCH …/inactive`
  and `POST …/inactive-markets/apply` — share one `policy` budget. The
  budgets are the token's: a monitor polling the status with a token of its
  own spends nothing of an operator's, and callers who share a token share
  its budgets.

Past either budget the answer is `429` `RATE_LIMITED`, saying in
`Retry-After` how many seconds to wait, and in its message which budget ran
out: `too many administrative requests from this address`, or
`too many <family> requests with this token`.

Both budgets are counted by Cloudflare's rate limiter, and its counts are
approximate. Each Cloudflare location counts on its own, and within one,
each request is checked against a copy of the count kept where it is
served, which is brought up to date in the background. Cloudflare's
[Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
page (last updated Nov 12, 2026): "Rate limits are approximate and apply
separately in each Cloudflare location. Requests can exceed your configured
limit while counts update in the background." Requests sent at an even pace
are refused once they pass a budget, give or take a request or two. A burst
sent faster than the counts are brought up to date gets more through before
the first `429` — about twice the address's budget, in a test of 120
requests from one address in about five seconds — and until the counts settle
only some of the requests after it are refused: the next one may still be
answered on its merits, such as a `401` for a wrong token. Wait out the
`Retry-After` of the first `429`, whatever is answered after it. This brings
no token within reach of guessing: a token made as
[the runbook](./REGISTRY_RUNBOOK.md#the-admin-tokens) says is 32 random
bytes, and twice the guesses come no nearer to one.

A command's body is at most 64 KiB — 512 KiB for `PUT …/overlays`, and 1 MiB
for `POST …/token-policies/review`, `POST …/deprecated-collaterals/review`,
`POST …/hidden-collaterals/review`, `POST …/inactive-markets/review` and their
`…/apply` — and a larger one is refused with `413`. A `reason`, wherever a
command takes one, is at most 1,000 characters and holds no NUL character: a
longer one, or one with a NUL, is refused with `400`.

The body is JSON, sent as `application/json` or as a `+json` type such as
`application/merge-patch+json`, or without a `Content-Type`. The type is read
in any case, and a body of any other type is refused with `400`.

A move of the active version that changes what the registry serves — an
activation or a rollback that answers `changed: true` — is announced to the
webhook the environment sets in the secret `COMET_REGISTRY_WEBHOOK_URL`, a
Slack incoming webhook
([REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#announcing-changes)), and so is
every approval, once it is given, so the channel most often hears of a change
before it goes live: nothing holds the activation back until it has. Nothing
else is: not a move that changed nothing or was refused, nor a refused
approval, an import, a validation, a cancel or an overlay write, whose
changes the approval and the move that switches them on report, nor a
decision about a token, a collateral or a market. Once the move or the
approval has committed, the worker posts:

```json
{
  "text": "[production] alice activated registry version c0d77dad-… (commit a34d9b5) at 2026-11-04T12:00:00.000Z, replacing d9698ddd-…, approved by bob. Markets: 1 added, 0 removed, 2 changed, 0 no longer served; networks: 1 added, 0 removed, 0 changed. Reason: \"switch on the new commit\"",
  "unfurl_links": false,
  "unfurl_media": false,
  "registryEvent": {
    "kind": "activate",
    "environment": "production",
    "at": "2026-11-04T12:00:00.000Z",
    "actor": "alice",
    "reason": "switch on the new commit",
    "version": { "id": "c0d77dad-…", "sourceRepository": "compound-foundation/comet", "sourceCommitSha": "a34d9b57…", "checksum": "1bd74ebe…" },
    "previousVersion": { "id": "d9698ddd-…", "sourceRepository": "compound-foundation/comet", "sourceCommitSha": "5d2e1f04…", "checksum": "748b4d56…" },
    "activationId": "3e96812b-…",
    "approval": { "id": "5b1f0c2e-…", "actor": "bob", "createdAt": "2026-11-04T11:00:00.000Z", "expiresAt": "2026-11-05T11:00:00.000Z" },
    "changes": {
      "networks": { "added": [ 8453 ], "removed": [], "changed": [] },
      "markets": { "added": [ "8453/usdc" ], "removed": [], "changed": [ "1/usdc", "1/weth" ], "unserved": [] }
    }
  }
}
```

- `text` is what Slack shows, on one line: who switched which version on,
  when (`at`), in place of which, who approved it, how many markets and
  networks that added, removed or changed, and last, why. A rollback reads
  `… rolled the registry back to version <id> (commit …) at <at> from
  <id>. …`, a move made while nothing was on says `with no version on
  before`, and an approval reads `… bob approved registry version <id>
  (commit …) at <at> until <expiresAt>, against <id>. …` — or `with no
  version on` — with what switching the version on would change.
  `What changed could not be read.` stands in for the counts when they
  could not be read. `&`, `<` and `>` are escaped as Slack asks, and every
  run of line breaks or other control characters in a value is one space,
  so a reason cannot use Slack's markup to mention anyone (`<!channel>`) or
  to show a link under a name of its own, nor write a line of its own; and
  as it comes last, nothing it says stands before the counts.
  `unfurl_links` and `unfurl_media` keep Slack from previewing a link a
  reason quotes.
- `registryEvent` is for a receiver that acts on the message, with every
  value as it is recorded, unescaped: `kind` (`activate`, `rollback` or
  `approve`), `environment`, `at` (when the move was made, or the approval
  given), `actor` (the token's name), `reason`, the version switched on or
  approved (`version`) and the one it replaced, or that was on when the
  approval was given (`previousVersion`, `null` when nothing was on), each as
  `id`, `sourceRepository`, `sourceCommitSha` and `checksum`, `activationId`
  (the move, as `GET …/versions/{version_id}` lists it under `activations`;
  `null` for an approval), `approval` (the approval an activation used, or
  the one given, as `id`, `actor`, `createdAt` and `expiresAt`; `null` for a
  rollback), and `changes`: the chain ids of the networks and the
  `chainId/deploymentKey` of the markets the move added, removed or changed —
  or that switching the approved version on would — between
  `previousVersion` and `version`, as recorded with the move or the
  approval, and under `markets.unserved` the markets the version replaced
  served and the one switched on does not.
  `GET …/versions/{version_id}/changes` tells how each changed, but compares
  the version with the one on when it is read: the same two versions while
  `previousVersion` is still on, as for an approval not yet used, and no
  longer once the move has switched `version` on. `changes` is `null` when
  it could not be read.

It is best effort. The message is sent once, and the command does not wait
for it: nothing about it fails or delays the command. Each is sent as soon
as its move or approval has been read, with what it changes, so messages go
in no promised order: an activation made moments after the approval it uses
can be announced first. Each says when its move was made, or its approval
given, for a reader to place one that came late. A message the webhook
has not answered in 5 seconds is given up rather than sent again, since a
message sent again could arrive twice. A redirect is never followed: the
message goes to the webhook's URL alone, and one answered with a `3xx` is
given up as one refused is. The record of what was approved and
switched on is the audit (`GET …/versions/{version_id}`); a message given up
is logged as `registry notification failed`, by the move or the approval and
the version it names, with why, never with the webhook's URL. A move or an
approval is handed over to be announced once its write has answered: one
whose command failed is not announced, even one the database made but
whose answer it lost, which the version's detail lists. A
`COMET_REGISTRY_WEBHOOK_URL` that is not an `https` URL, or that carries a
username or a password, is sent nothing, and the status names it under
`configuration-invalid`.

## `/registry/v1/active`
### description:

The whole activated snapshot: networks, their markets, and the presentation
and price-exception data an application needs to render them. This is the
bootstrap read; everything below serves parts of the same version.

A `disabled` market is part of the version but is served by no public read,
and a network whose every market is disabled is not listed at all: a chain
the source has just added arrives that way, under its canonical name and
with nothing about it reviewed, until a version decides to offer it.

Every collateral of every market says whether an administrator has marked it
deprecated in that market (`isDeprecated`), beside what the version says of
it. A deprecated collateral is one the app no longer offers in that market:
it leaves it out of the market's collateral and of what can be supplied, and
keeps showing it to a user who still holds some of it, so that it can be
withdrawn. The decision is about one collateral of one market, so a token can
be deprecated in one market and current in another. It is not the market's
`status`: a market whose status is `deprecated` is itself no longer offered,
while `isDeprecated` says so of one collateral of a market. Nor is the
market's `status` how a market the app no longer takes new deposits or loans
in is told apart: such a market keeps its status — `enabled` as a rule,
`deprecated` where a version says so — and is marked inactive, which only
`/summary` answers ([`is_inactive`](#inactive-markets)):

```json
{
  "schemaVersion": 1,
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "…": "…" },
  "networks": [ {
    "chainId": 1,
    "…": "…",
    "markets": [ {
      "deploymentKey": "usdt",
      "…": "…",
      "collateralAssets": [
        {
          "assetIndex": 1,
          "token": { "address": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", "symbol": "WETH", "name": "Wrapped Ether", "decimals": 18 },
          "priceFeed": { "address": "0x…", "decimals": 8 },
          "isDeprecated": false,
          "isHidden": false
        },
        {
          "assetIndex": 10,
          "token": { "address": "0xd5f7838f5c461feff7fe49ea5ebaf7728bb0adfa", "symbol": "mETH", "name": "mETH", "decimals": 18 },
          "priceFeed": { "address": "0x…", "decimals": 8 },
          "isDeprecated": true,
          "isHidden": false
        }
      ]
    } ]
  } ]
}
```

Every collateral also says, after `isDeprecated`, whether an administrator
has hidden it in that market (`isHidden`). A hidden collateral is one token
discovery does not show in that market
([Collateral tokens](#collateral-tokens)), whatever the other markets of its
chain decide about it. It stays a collateral of its market:
the market still takes it, and a user's positions in it and the actions on
them are shown as before. To stop offering a collateral in a market, an
administrator marks it deprecated instead.

The flags are not part of the version — a decision outlives every activation
(`PATCH …/collaterals/{token_address}/deprecated` and
`PATCH …/collaterals/{token_address}/hidden` below) — so they are read with
every answer, and the `ETag` names the flags an answer carries beside the
version, the deprecated and the hidden ones apart: a decision that changes
them changes the tag, and a client holding a copy made before it is sent the
new one rather than a `304`. A browser may still keep a copy for its
`max-age`. A tag is compared whole, and reads
`"v1-r5-snapshot+deprecated-<digest>+hidden-<digest>-<version id>-<checksum>"`:
the revision of what is sent — `5` since the release that added the flags —
and for each flag a digest of the collaterals it is set on; the market reads
tag their own part of the version the same way.

When the database cannot be reached, the flags are the decisions the API last
recorded, in a record of each kind. Every change records its kind's once it
has committed, as best it can, and `/active`, the market reads and `/summary`
keep both records in step: they check each against the decisions they read,
and write those where it differs, whenever they find the decisions changed and
at least every five minutes besides. A read that began before a decision can
still write after it and put back the decisions before it; the next check puts
that right, within about five minutes while any of them is read. Recorded
flags of either kind are answered only beside the version the database last
named, and so only within the fallback window after it named it, with that
version's `X-Registry-Stale` and `no-store`, as every answer from the cache
carries. The header gives the version's age, not the flags': they are the
decisions as last recorded. With either kind not recorded it is
`503 UPSTREAM_UNAVAILABLE`, and so it is when the database names the version
but does not give the decisions: the records stand in for an outage, not for a
read the database half answered.

```sh
$ curl 'localhost:8787/registry/v1/active'
```

## `/registry/v1/networks`
### description:

The networks of the active version that serve a market, without their
markets.

## `/registry/v1/networks/{chain_id}/markets`
### description:

The markets of one chain that are not `disabled`, in the same order the
snapshot lists them, each collateral with its `isDeprecated` and `isHidden`
as `/registry/v1/active` has them. A chain the active version does not list
answers `404`. The `ETag` names the flags of this chain's markets, so a
decision about another chain leaves it as it is.

## `/registry/v1/networks/{chain_id}/markets/{comet_address}`
### description:

One market, addressed by its Comet, each collateral with its `isDeprecated`
and `isHidden` as `/registry/v1/active` has them, and an `ETag` that names
this market's flags alone. A `disabled` market answers `404`; a `deprecated`
one is served, because positions and history in it must stay reachable.

## `/registry/v1/versions/{version_id}`
### description:

A validated version by id, so a session that pinned one can refetch exactly
what it pinned even after another version was activated. It is the version as
it was imported: the networks and markets `/registry/v1/active` serves for
the same version, without the `isDeprecated` and `isHidden` the active reads
add to every collateral, since a decision about a collateral is no part of a
version.
It has an `ETag` of its own, and a client that sends it back is answered
`304` without the version being read again.

## `POST /registry/v1/admin/sync`
### description:

Starts or continues an import. `sourceCommitSha` pins an explicit commit,
`forceNewAttempt` rebuilds an attempt, and `holdForReview` leaves the
candidate open once no root is left to attempt, so a market the source added
can be reviewed before the version validates (a run that gave roots up leaves
a draft that cannot validate, as below); each of the three is a decision
rather than routine scheduling, requires a `reason`, and is acted on when it
is sent — the daily discovery interval and the retry rules below apply only
to a request with none of them. A `reason` without one of the three is refused
with `400`: a routine sync has no decision to keep it with. The first import
of an environment is held regardless. `markets` bounds how many markets this
request imports, from 1 to 50, and defaults to 50. Answers with the run, the
version it is importing into, and `heldForReview`: `202` while the import has
work left for a later request (`running`), and `200` when this request is the
whole answer — the import `completed`, or there was nothing to do (`idle`).
`idle` says why in `reason`: discovery is not due, since the source is checked
once per interval, or the commit's candidate is held or was rejected, as
below. A held or rejected candidate is named in `registryVersionId`; discovery
that is not due names none, even when the hourly job has imported a commit
within the interval — `GET /registry/v1/admin/status` lists what it made under
`candidates`: a held draft, such as an environment's first, under `importing`,
and a version waiting to be switched on under `validated`.

A request that does read the source, and finds its commit — the one the
tracked ref names, or its `sourceCommitSha` — already imported as a version
that validated, imports nothing and starts no run, unless it carries
`forceNewAttempt`. It answers `200` `completed` with `outcome` `no_change`,
`syncRunId` `null`, that version in `registryVersionId`, and `reason`
`the commit is already imported`. While a newer draft of that commit is open
— one forced and held for review over that version, say — the answer is
`idle` instead, naming the draft, as above. Only `outcome` `imported` says
that the request's run produced a version, so a script that acts on a new
version branches on `outcome`, not on `status`.

Discovery does not import a commit again by itself once its newest attempt
imported every root and still ended invalid: the same source, chain and
decisions would fail the same way. It answers `idle`, naming that attempt in
`registryVersionId`, and `GET /registry/v1/admin/status` names the commit;
a request with `forceNewAttempt`, or a new commit on the tracked ref,
imports it. An attempt that ended invalid because some of its roots never
imported is tried again — an interval after it started, then two intervals
after the next one started, four, and at most eight — and until then the
answer is `idle`, with the time it is tried again in `reason`.

An import is resumable, and one request does not have to finish it. A request
that leaves work behind answers `running` with how far the run has got:

```json
{ "status": "running", "processed": 23, "expected": 29, "completed": 23, "outstanding": 6 }
```

`expected` is how many roots the commit has, `completed` how many are
imported, and `outstanding` how many are still to attempt — a root whose read
failed goes back into the pool and is attempted again by the next request, so
the count of markets one request processes varies. Send the same request with
an empty body until the answer says `completed`.

With `markets` left at its default, one request has the budget for the whole
source of today: its 29 markets take about 230 of the 10,000 subrequests a
Worker invocation has on the Workers Paid plan. Such a request answered
`running` was cut short, most often by a source or a node provider that did
not answer, or not in time, and the next request continues where it stopped.

A root gets five attempts, after which it is abandoned and the candidate
cannot validate. Those attempts are for the root being wrong. A request that
imports some markets and then loses the node provider, or runs out of what a
Worker is given in one invocation, fails the rest without spending their
attempts: that failure is about the invocation, not about them. An invocation
that imports nothing at all does spend them, so a source or a chain that
answers for nothing ends the run instead of holding it open forever. A root
the database fails under — restarted to update its code, say, or overloaded —
records `the database did not answer`, and a later request attempts it again.
It spends its attempt whether or not the request has imported a root, unless
D1 says the connection to it was lost or a statement ran out of its time or
CPU: such an attempt is given back once the request has imported a root, as
for the node provider. An
invocation stopped outright while it imports a root — by a deploy, or past
the time or CPU a Worker is given — writes nothing more, and spends that
root's attempt: the invocation that takes the run over records it as failed,
as `the invocation importing this root did not finish`.

A commit, an attempt and the decision to hold a candidate all belong to the
run that was created with them, so a request that would continue an existing
run and carries `sourceCommitSha`, `forceNewAttempt` or `holdForReview` is
refused with `409`, `details.code` `SYNC_ALREADY_RUNNING`, rather than
silently ignoring them. The same answer is given, before the source is asked
anything, to a request sent while another invocation holds the run's lease:
send it again once that invocation has finished its part. An invocation that
fails gives the lease back as it fails, unless the database is still not
answering when it tries; the worker then logs `registry lease not released`,
with the run's id. Such a lease, like that of an invocation stopped outright —
by a deploy, or past the time or CPU a Worker is given — is held until it runs
out (`COMET_SYNC_LEASE_SECONDS`, 15 minutes by default), and the answer is the
same although nothing is importing.

A held candidate is validated too, so its diagnostics can be read, but keeps
its `importing` status: `checksFailed` says how many of its checks failed, and
is `0` for one that would validate as it stands. A candidate is held once no
root is left to attempt, whether or not the run gave roots up. One that did —
a first import, say, that lost the node provider — answers with `completed`
below `expected`, and `reason` says how many it gave up: the candidate cannot
validate without them. A candidate another invocation is importing into is
not one held for review. An overlay written to a candidate while its import
is checking it stops that check rather than being decided by it: the answer
is `running`, and the next request checks the candidate as it then is.

When the import fails, the answer says whether trying again can help. A
request the registry refuses answers with the status its code maps to, and
the code in `details.code`: a `sourceCommitSha` the tracked ref cannot reach
is `422` with `SOURCE_COMMIT_UNREACHABLE`, and so is a source that answered
with something the import cannot use, such as a tree too large to list
(`SOURCE_TREE_TRUNCATED`) or a file past its size limit
(`SOURCE_CONTENT_TOO_LARGE`): it would answer the same way again. A candidate
that failed its checks is `422` with `syncRunId` and `registryVersionId` in
`details`, to read its validation by. A database that did not answer is
`503`, and so is GitHub not answering while the import looks for the commit
— the ref, its tree, or whether the ref reaches a `sourceCommitSha` — with
`SOURCE_REQUEST_FAILED`: both are worth trying again. So is one of those
requests that has not answered within 20 seconds, and GitHub refusing one
over its rate limit, whose message says until when. Such a request can be
sent again at once — after that time, for a rate limit — unless the database
was still not answering when the invocation tried to give its run back (see
above). One with `sourceCommitSha`, `forceNewAttempt` or `holdForReview` may
have started its run before it failed: sent again as it was, it is refused
with `409`, and an empty body continues the run. A market whose own reads
fail — its root from GitHub, or the chain through the node provider proxy,
which is given 30 seconds a batch — does not fail the request: its root
records why (`SOURCE_REQUEST_FAILED`, `CHAIN_REQUEST_FAILED`), the request
goes on with the next market, and a later request attempts the root again,
within its five attempts.
A setting of the environment the import does not take is `422` with
`SOURCE_CONFIGURATION_INVALID`, naming it. Anything else is a fault — most
often a database without the migrations the release needs — and answers
`500 INTERNAL` with a `requestId`; the worker logs it whole as
`registry sync failed unexpectedly`.

An invocation that fails while it holds the run keeps why as the run's
`lastError`, which `GET /registry/v1/admin/status` shows under
`sync.lastRun`, unless what failed was a service that did not answer. A run
that every invocation fails on the same way before it imports a root — on a
decision the active version stores that a later release no longer takes,
say — spends no attempt and never ends by itself. Every sync answers with
that failure: `400` with `OVERLAY_INVALID` and a message that names the
version rather than a root, for a stored decision, and `500 INTERNAL` for a
fault, whose `lastError` is `an unexpected error interrupted the import`.
`POST /registry/v1/admin/sync-runs/{sync_run_id}/cancel` ends such a run.

## `GET /registry/v1/admin/status`
### description:

Whether the registry is healthy, in one answer: the active version, who
switched it on (`active.activatedBy`, by the move the database recorded last
onto it) and who approved that (`active.approvedBy`, `null` for a rollback,
and for a move made before approvals existed), whether its bytes are cached (`cache.snapshotCached`) and the
cache could be read at all (`cache.readable`), when the source was last
checked, the last import run, the candidates still open, the registry
settings the environment sets to something they do not take
(`configuration.invalid`, by name), and whether moves and approvals are
announced (`notifications`). A database that cannot be reached answers
`503 UPSTREAM_UNAVAILABLE`, which a monitor tells apart from a fault, a `500`.
A daily check of the source that finds nothing to import starts no run: it
moves `sync.upstreamCheckedAt` alone, and `sync.lastRun` stays the last
import.

`chainCheck` is the last time the hourly job held a version against the chain:
`checkedAt` is the hour of the invocation that did, and `versionId` names the
version. Once a day, at the first hourly invocation of the day (UTC) —
whatever the import finds, an unchanged commit included, and whether that
invocation or an administrative sync checked the source — it reads again what
an import reads from each served market's Comet: the feed of its base asset,
and each collateral asset with the feed that prices it. The status reports
what that check found and asks the chain nothing itself:

- `drifts` lists each fact the chain now answers otherwise, with the network,
  the market (`chainId/deploymentKey`) and its Comet, the asset — the base
  asset, or a collateral by its index, with its token and symbol — the
  `field` (`priceFeed`, or `token` for a collateral the chain added, removed
  or replaced at that index), what the version stores (`stored`), what the
  chain answers (`current`), and when the chain last answered it so
  (`seenAt`).
- `unreadable` lists the networks whose chain did not answer, with why.
  Nothing new is known about them: a drift found there before stays in
  `drifts`, with the `seenAt` of the last read that found it, and nothing
  else is raised for them. They are read again at the next hourly invocation.

A version switched on is checked at the next hourly invocation, within the
hour. Until then `chainCheck` is still the check of the version before it,
under that version's `versionId`, and its drifts stay raised. `chainCheck` is
`null` until a version has been checked. Nothing is changed or switched on
because of it.

Each version under `candidates.validated` carries `unserved`: the markets of
the active version whose Comet it serves under no key of the same chain, by
their keys in the active version, or `[]`; and `approval`: the newest
approval an activation by another admin could use now, as `id`, `actor` and
`expiresAt`, or `null` — none given, or each expired, used, or given while
another version was on.

`notifications` says whether moves and approvals are announced: `webhook` is
`off` when `COMET_REGISTRY_WEBHOOK_URL` is not set, `on` when it is, and
`invalid` when it is set to something that is not an `https` URL, or to one
with a username or a password in it — never the URL itself. A message given
up is the log's to say, as `registry notification failed`.

`alerts` is that state reduced to the conditions worth acting on, so a monitor
can check that it is empty without knowing the registry's rules:

| Alert | Means |
|---|---|
| `configuration-invalid` | a registry setting is set to something it does not take — a number that is not a whole number in its range (`COMET_REGISTRY_APPROVAL_TTL_S` is one from 1 to 604800, a week), a repository or ref that names no source, or a `COMET_REGISTRY_WEBHOOK_URL` that is not an `https` URL, or carries a username or a password; `configuration.invalid` names each. The import refuses to start while one of its own is invalid, a read takes the default in its place, an approval given meanwhile lasts the default day, and nothing is announced to a webhook that is not one |
| `no-active-version` | nothing is activated, so every market route answers `503` |
| `candidate-awaiting-review` | a draft is held for review and no import is running: somebody has to review it and validate it, or discard it |
| `candidate-awaiting-activation` | a version newer than any ever switched on validated, and is waiting to be — what the scheduled import produces for a new commit; `candidates.validated` lists it. It holds until a version at least that new is switched on |
| `candidate-awaiting-approval` | the newest version `candidates.validated` lists has no approval an activation could use — none given, or each expired, used, or given while another version was on — so nobody can switch it on until an admin approves it (`POST /registry/v1/admin/versions/{version_id}/approve`). It is raised beside `candidate-awaiting-activation`, clears when the version is approved or a version at least that new is switched on, and comes back when the approval expires unused or another version goes on |
| `candidate-drops-markets` | a version `candidates.validated` lists would stop serving a market the active version serves: its `unserved` names each, by its key in the active version — a deployment the source dropped, renamed to a key nobody has reviewed, or whose key it gave to another Comet, or a market a review switched off. Nothing holds such a version back, and it can be switched on; `GET /registry/v1/admin/versions/{version_id}/changes` says where each Comet went (`markets.unserved`). It holds until a version at least that new is switched on |
| `commit-rejected` | the newest version imported every root of its commit and is invalid, so discovery no longer imports that commit by itself; `sync.rejectedCommit` names it. It holds until a newer version exists — a forced attempt, or a new commit |
| `chain-drift` | the version on stores a price feed or a collateral asset its market's Comet no longer answers with: governance changed the market on chain after the import, and the source did not move; `chainCheck.drifts` names each. It holds until a check of the version on finds it agrees with the chain — a version imported again with `forceNewAttempt`, which reads the chain anew, switched on, and checked at the next hourly invocation — or the chain changes back. A version switched on is taken to drift as the one before it did until it has been checked, and a network the check could not read keeps the drifts last found there |
| `last-sync-failed` | the most recent import run ended `failed`, and `sync.lastRun.lastError` says how: `validation failed` is a draft that failed its checks, which `GET /registry/v1/admin/versions/{version_id}` lists for the version `sync.lastRun.registryVersionId` names, and `cancelled by <actor>: <reason>` a run somebody cancelled. A root that fails does not fail the run, and neither do the checks of a run held for review: it completes, its draft left open |
| `sync-failing` | the import that is running keeps failing: the last root it attempted failed, or an invocation has failed since before attempting one, and the roots left failed have spent two attempts or more between them — two roots once, or one root twice. One failure raises nothing, and neither does an attempt given back because the invocation had imported a market before it lost GitHub, the node provider or its connection to the database. An attempt whose invocation was stopped in the middle of it — a deploy, or a Worker past its time or CPU — has failed too, once that invocation's lease has run out. Each attempt moves the run, so attempts that fail never leave it stalled. It ends once no root is left to attempt, each imported or given up after five attempts, and one that gave roots up then ends `failed`, its draft unable to validate without them, unless it is held for review: then it completes, its draft left open. An invocation that fails before it attempts a root moves nothing: a run every invocation fails on that way is `sync-stalled` as well |
| `sync-stalled` | a run says it is running, no invocation holds its lease — given back by an invocation that left work behind or failed, or run out — and none of its roots has moved for two hours, by when two hourly invocations should have continued it |
| `sync-overdue` | the source has not been checked for more than twice the configured interval, or never: a fresh environment raises it beside `no-active-version` until its first import records a check, from the hourly job or `POST /registry/v1/admin/sync` |
| `snapshot-not-cached` | the active version's bytes are not in the cache, so every cold isolate hydrates it from D1 again |
| `cache-unreadable` | the KV namespace did not answer at all: there is no cache, and no fallback if the database fails next |

```sh
$ curl --disable -s "$API/registry/v1/admin/status" -H "Authorization: Bearer $TOKEN" | jq
```
```json
{
  "environment": "production",
  "checkedAt": "2026-09-23T09:12:41.004Z",
  "configuration": { "invalid": [] },
  "active": {
    "versionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
    "checksum": "1bd74ebe00d845e0fa5e648b22a2c39e60d9a62bf6c58190320fa01cd9a26a4a",
    "activatedAt": "2026-09-21T18:44:02.881Z",
    "activatedBy": "alice",
    "approvedBy": "bob",
    "ageSeconds": 138518
  },
  "cache": { "snapshotCached": true, "pointerAgeSeconds": 412, "readable": true },
  "sync": {
    "lastRun": {
      "id": "0d0b3c4e-1d5c-4f0e-9d0a-2a2f2a9f0b61",
      "registryVersionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
      "status": "completed", "outcome": "imported",
      "startedAt": "2026-09-20T22:00:01.117Z", "completedAt": "2026-09-21T12:00:09.528Z",
      "ageSeconds": 162751, "failedCount": 0, "expectedCount": 29, "completedCount": 29,
      "lastError": null, "leaseExpiresAt": null
    },
    "upstreamCheckedAt": "2026-09-23T00:00:02.315Z",
    "upstreamAgeSeconds": 33159,
    "intervalSeconds": 86400,
    "rejectedCommit": null
  },
  "candidates": { "importing": [], "validated": [], "invalid": 0 },
  "chainCheck": {
    "versionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
    "checkedAt": "2026-09-23T00:00:00.000Z",
    "ageSeconds": 33161,
    "drifts": [],
    "unreadable": []
  },
  "notifications": { "webhook": "on" },
  "alerts": []
}
```

A drift, as `chainCheck.drifts` names it:

```json
{
  "chainId": 130,
  "network": "unichain-mainnet",
  "market": "130/weth",
  "comet": "0x6c987dde50db1dcdd32cd4175778c2a291978e2a",
  "asset": { "role": "collateral", "assetIndex": 5, "token": "0xc3eacf0612346366db554c991d7858716db09f58", "symbol": "rsETH" },
  "field": "priceFeed",
  "stored": "0x0090a563c4832e4e519f5f054483519b1a83c8c3",
  "current": "0x3fb418b74ec30bc3e940221f58a04e16afc6378b",
  "seenAt": "2026-09-23T00:00:00.000Z"
}
```

## `GET /registry/v1/admin/sync-runs/{sync_run_id}`
### description:

One import run and its per-root checkpoints, including why a root failed and
when the run becomes resumable. `requestedBy` is who started the run — the
name of the token an administrative sync was sent with, and
`registry-cron:<environment>` for the hourly job — and `reason` the reason
its request gave, if any.
`triggerKind` is `manual` for a run a request started with
`sourceCommitSha`, `forceNewAttempt` or `holdForReview`, and `scheduled` for
any other: the hourly job's, and one an administrative sync with none of the
three started because discovery was due — `requestedBy` tells those two
apart.

`lastError` is the latest failure the run recorded: an attempt at a root
that failed, or an invocation that failed outside its attempts at roots on
something other than a service that did not answer. An attempt at a root
that succeeds clears it, and a run that completes with every root imported
has none; one that gave roots up keeps the latest. A run that ended `failed`
says why: `validation failed`, or `cancelled by <actor>: <reason>`.

## `POST /registry/v1/admin/sync-runs/{sync_run_id}/cancel`
### description:

Ends a run that no invocation can finish. A run that every invocation fails
on the same way before it imports a root spends no attempt, so it never ends
by itself; the hourly job and every sync request take it up and fail on it
again, and a sync with `forceNewAttempt` is refused while it is running. Its
`lastError` says why.

Takes `{"reason": "…"}` and nothing else, and spends from the same budget
as `POST /registry/v1/admin/sync`. Only a run nobody holds is cancelled: a
run whose lease is live is `409` with `SYNC_RUN_HELD` until the lease has run
out — the message says when — since the invocation that holds it may be
importing into it, and a run that has already ended is `409` with
`SYNC_RUN_ENDED`. An unknown id is `404`, and a missing `reason` is `400`.

Answers with the run as `GET /registry/v1/admin/sync-runs/{sync_run_id}`
does: `failed`, with `lastError` `cancelled by <actor>: <reason>` and
`completedAt` set. A root still `processing`, which an invocation that was
stopped left behind, fails as `the invocation importing this root did not
finish`; the others keep their status and attempts.

The run's draft stays `importing`, so the status raises `last-sync-failed`
and `candidate-awaiting-review`, and discovery leaves its commit alone as
one held for review. Fix what failed the run, then send
`POST /registry/v1/admin/sync` with `forceNewAttempt`: a new attempt of the
commit the tracked ref names now. If that is still the run's commit —
`sourceCommitSha` in the cancel's answer — the attempt closes the draft once
it succeeds. If the ref has moved on since the run started, the attempt
imports the newer commit and leaves the run's draft open, as every draft of
an older commit is left, since reviews do not carry across commits: validate
that draft — `registryVersionId` in the cancel's answer — to close it (one
that is missing roots ends `invalid`), or, to keep what was reviewed on it,
send that `sourceCommitSha` with `forceNewAttempt` instead. Cancelling fixes
nothing by itself — a decision the active version stores, which a release no
longer takes, fails the new attempt the same way until a release reads it
again.

## `GET /registry/v1/admin/versions`
### description:

Every version, newest first, with the active one named. This is how an
operator finds the id of the draft they are working on, or of the version to
roll back to.

Query parameters:
- `status` — [optional] — `importing`, `validated` or `invalid`
- `limit` — [optional] — [default 20, max 100]
- `before` — [optional] — a version id: the page starts after that version

It is a summary per version, never a snapshot: what each was built from and
what became of it. The markets of one version are read by its id.

`createdBy` is who asked for the import that created the version, as its run
records them in `requestedBy`: for a version an administrative sync created,
the name of the token the sync was sent with, whatever its request asked for,
and `registry-cron:<environment>` for one the hourly job created.
Why a sync was asked for is kept with its run:
`GET /registry/v1/admin/sync-runs/{sync_run_id}` answers `requestedBy` and
`reason`, and the sync's own answer names the run as `syncRunId`.

A listing longer than `limit` is read a page at a time. `next` is the id to
pass as `before` for the page after this one, and `null` on the last page; a
`before` that names no version is `404`.

Once a newer attempt of a commit succeeds — validates, or is held for review
with every root imported — the commit's older attempts still `importing` are
closed as `invalid`; discovery closes leftovers older than the commit's newest
successful attempt. The reason is one failed check,
`superseded-by-newer-attempt`, added to the draft's latest validation attempt,
whose `details` name the replacing attempt. Drafts of other commits are not
closed this way: reviews do not carry across commits, so such a draft stays
open until it is validated.

```sh
$ curl --disable -s "$API/registry/v1/admin/versions?status=importing" -H "Authorization: Bearer $TOKEN" | jq
```
```json
{
  "activeVersionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
  "next": null,
  "versions": [
    {
      "id": "c0d77dad-b30e-495f-95aa-a9f457b39174",
      "status": "importing",
      "attempt": 2,
      "isActive": false,
      "sourceRepository": "compound-foundation/comet",
      "sourceCommitSha": "a34d9b571c833b5d77f052ab8e2dbdbe10df726d",
      "snapshotChecksum": null,
      "createdAt": "2026-09-23T08:12:44.019Z",
      "validatedAt": null,
      "createdBy": "olga"
    }
  ]
}
```

## `GET /registry/v1/admin/versions/{version_id}`
### description:

A version with its validation summary, activation history and approvals.

`activations` lists every move that switched the version on or off, newest
first in the order the database recorded them, which their `createdAt`
instants need not follow, and names both versions of each: `targetVersionId` is the one the move
switched on, and `previousVersionId` the one it switched off — `null` when
nothing was on before. A record whose `previousVersionId` is this version is
the move that switched it off. `approvalId` is the approval an activation
used, and `null` for a rollback and for a move made before approvals
existed.

`approvals` lists every approval of the version, newest first: who gave it
(`actor`) and why, the version that was on when it was given
(`activeVersionId`, `null` for none), which the activation it lets through
must replace, when it was given and until when it is in force (`createdAt`,
`expiresAt`), the activation that used it (`activationId`, `null` until one
does), and whether an activation by another admin could use it now
(`usable`).

```json
{
  "version": { "id": "c0d77dad-…", "status": "validated", … },
  "validation": { "attempt": 1, "passed": 42, "failed": 0, "checks": [ … ] },
  "activations": [
    {
      "id": "3e96812b-…",
      "action": "activate",
      "previousVersionId": "d9698ddd-…",
      "targetVersionId": "c0d77dad-…",
      "actor": "alice",
      "reason": "switch on the new commit",
      "createdAt": "2026-10-19T08:12:44.019Z",
      "approvalId": "5b1f0c2e-…"
    }
  ],
  "approvals": [
    {
      "id": "5b1f0c2e-…",
      "versionId": "c0d77dad-…",
      "snapshotChecksum": "1bd74ebe…",
      "activeVersionId": "d9698ddd-…",
      "actor": "bob",
      "reason": "read the changes: one market added",
      "createdAt": "2026-10-19T07:58:10.402Z",
      "expiresAt": "2026-10-20T07:58:10.402Z",
      "activationId": "3e96812b-…",
      "usable": false
    }
  ],
  "unreviewed": { "networks": [], "markets": [] }
}
```

## `POST /registry/v1/admin/versions/{version_id}/validate`
### description:

Re-runs validation over a candidate and records the result. A validation
that ran answers `200` with what it decided: `version.status` is `validated`,
or `invalid` with the checks that decided it in `summary`. A version that is
already decided, either way, answers the same again with `changed: false`.

It answers `409` only when it could not run: with `IMPORT_STILL_RUNNING`
while the candidate's import is still running, and with `CANDIDATE_CHANGED`
when an overlay was written to the candidate while it was being checked — the
checks would describe rows it no longer holds, so none of them is recorded;
validate it again.

```json
{ "version": { "id": "c0d77dad-…", "status": "invalid", "checksum": null }, "changed": true, "summary": { "attempt": 1, "passed": 41, "failed": 1, "checks": [ … ] } }
```

It takes no body. Validation decides nothing: it checks the stored candidate
and records every check it ran, and not who asked for it, exactly as the
scheduled import does unattended. The decisions people make about a version,
each with its reason, are the approval and the activation.

## `POST /registry/v1/admin/versions/{version_id}/approve`
### description:

Approves a validated version, so that an admin of another name may switch it
on. Requires a `reason`, stored with the approval, and what the approver read
in the version's changes (`GET …/versions/{version_id}/changes`):
`expectedActiveVersionId`, the version on they were read against —
`comparedWith` there, `null` when nothing is on — and
`expectedSnapshotChecksum`, the snapshot they were of — `snapshotChecksum`
there. An approval is of that snapshot, whose bytes no longer change once the
version is validated, so it covers exactly what goes live, against that
version, and is given only while both hold: one of changes read while the
version still imported, which name no snapshot, or decided against a version
somebody has replaced since, is refused, rather than given for a change
nobody read. It lets an activation through only while that version is on.

```json
{
  "reason": "read the changes: one market added",
  "expectedActiveVersionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
  "expectedSnapshotChecksum": "1bd74ebe5f0d8a2c7c3e6b9f4a1d2e8c0b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e"
}
```

It answers `200` with the approval, as `GET …/versions/{version_id}` lists
it under `approvals`, `usable` included, which is read as the approval is
written:

```json
{
  "approval": {
    "id": "5b1f0c2e-…",
    "versionId": "c0d77dad-…",
    "snapshotChecksum": "1bd74ebe…",
    "activeVersionId": "d9698ddd-…",
    "actor": "bob",
    "reason": "read the changes: one market added",
    "createdAt": "2026-10-19T07:58:10.402Z",
    "expiresAt": "2026-10-20T07:58:10.402Z",
    "activationId": null,
    "usable": true
  }
}
```

An approval is in force for `COMET_REGISTRY_APPROVAL_TTL_S` after it is given
— a day unless the environment sets otherwise, and a week at most — an expiry
stored with it, so changing the setting changes no approval already given.
Whether it is still in force is judged by the database's clock as well,
wherever it is read: by an activation, by the status and by a version's
detail (`usable`). It lets one activation through. It no longer counts once
it has expired, once an activation has used it, or once a move recorded
after it has switched its version on, in the order the database recorded
them, whatever instants the moves carry: switching a version on again after
a rollback needs a new approval. It is usable only while the version it was
given against is on: another version going on suspends it, and a move back
to that version, a rollback among them, makes it usable again. It cannot be
withdrawn: one given by mistake, or by a token that turns out to have
leaked, stays usable by any other admin until it expires, is used, or a move
switches its version on.

Every request records an approval of its own, and each is announced to the
environment's webhook, as [Registry v1](#registry-v1) describes, once its
write has answered. One answered `503` or `500` may have been given all the
same, and is then not announced; one not answered at all may have been
given, and announced or not. `GET …/versions/{version_id}` lists it under
`approvals` if it was given. Look there before asking again, since an
approval asked again is another one, and one asked again after its version
has been switched on since is usable where the first would have been
overtaken. A version that does not exist is `404`; a
version that is not validated, the version that is on — which is no change
to approve — an `expectedSnapshotChecksum` that is not the version's and an
`expectedActiveVersionId` that is no longer what is on are `409` with
`details.code` `CANDIDATE_STATE_CONFLICT`; a body without a `reason`,
`expectedActiveVersionId` or `expectedSnapshotChecksum`, with an
`expectedSnapshotChecksum` that is not 64 lowercase hex characters — `null`,
which the changes of a version not yet validated carry, among them — or with
another property, is `400`.

## `POST /registry/v1/admin/versions/{version_id}/activate`
### description:

Makes a validated version the one the API serves, once an admin of another
name has approved it; a version that is not validated is refused with `409`
and `CANDIDATE_STATE_CONFLICT`. Requires a `reason`, which is stored with the
audit event. Activating the version that is already active changes nothing,
and needs no approval.

The activation uses the newest approval of the version that is in force, was
given by another name than the activating token's, was given while the
version now on was on, and has not been used, or overtaken by a move
recorded after it that switched the version on. Without one it is refused
with `409` and `details.code` `APPROVAL_REQUIRED`, and nothing moves. The
database checks the approval again as it records the activation, its expiry
by its own clock, so one that expires between the worker's check and the
write refuses the activation the same way. The first activation of an
environment needs an approval too, given while nothing was on.

`expectedActiveVersionId` — [optional] — the version the move is decided
against, or `null` when nothing is on yet. When it is no longer the version
that is on, the move is refused with `409` and `CANDIDATE_STATE_CONFLICT`,
naming the one that is, instead of silently undoing a move somebody else made
in the meantime. A move whose target is already on changes nothing, whatever
it expected. A move is decided against the version on and the moves recorded
so far, and is written only while no other move has been recorded since: one
made by somebody else between the activation's reading of what is on and its
write refuses it the same way, `409` with `details.code`
`CANDIDATE_STATE_CONFLICT`, and nothing is recorded, even when the moves in
between bring the same version back; read the status and decide again. When
they leave the activation's own target on, it changes nothing instead, as
one sent a moment later would: `changed: false`. A move is recorded with the
instant it was decided at.

```json
{ "reason": "switch on the new commit", "expectedActiveVersionId": "d9698ddd-ab86-46bc-a412-c71df7d20414" }
```

It answers with the move it made, and the approval it used. One that changed
nothing answers `changed: false`, with `activationId`, `previousVersionId`
and `approvalId` null.

```json
{
  "action": "activate",
  "activationId": "3e96812b-…",
  "previousVersionId": "d9698ddd-…",
  "targetVersionId": "c0d77dad-…",
  "changed": true,
  "approvalId": "5b1f0c2e-…",
  "registryVersion": { "id": "c0d77dad-…", "checksum": "1bd74ebe…" }
}
```

A move that changed something is announced to the environment's webhook
once it has committed, as [Registry v1](#registry-v1) describes; the answer
does not wait for it. One that changed nothing is not. A move answered
`503` or `500` may have been made all the same, and is then not announced;
one not answered at all may have been made, and announced or not.
`GET …/versions/{version_id}` lists it under `activations` if it was made.
Look there before sending a move again: sent again while its target
is on, it changes nothing and answers `"changed": false`, which is not
announced, whoever's move switched the target on; but once another move has
switched the target off, the same request is a move of its own, decided,
made and announced as any other.

From an environment's first approval on, the database refuses an activation
without an approval it may use, a rollback the rule below does not allow,
and a move of the active version no activation records, whoever writes it
(migrations `0011` and `0012`). Before that first approval only the worker
holds the rule, and the release before approvals keeps working: it is what
is live while the migrations are applied. Someone who can write to the
database directly can still go around the rule, as around every other.

## `POST /registry/v1/admin/versions/{version_id}/rollback`
### description:

The same move in the other direction, recorded as a rollback, taking the
same `expectedActiveVersionId`, and announced the same way, as a rollback.

A rollback needs nobody's approval, so that undoing a bad version takes one
person: break-glass. It goes back one step. It restores only the version the
one on replaced when an activation last switched it on — in the
`activations` of the version on (`GET …/versions/{version_id}`), the
`previousVersionId` of the newest `activate` whose `targetVersionId` is the
version on — and only when that version is older, in the order
`GET …/versions` lists them. To go further back, roll back again from the
version restored: each step is a rollback of its own, and each is announced.
Any other validated version is refused with `409` and `details.code`
`ROLLBACK_TARGET_INVALID`, whose message names the version a rollback may
restore now, or says that none may: a version two steps back or more, one
never on, one newer than the version on, any rollback while nothing is on,
and any from a version an activation switched on in place of a newer one.
Such a version is switched on with an activation, once another admin has
approved it. A version that is not validated is refused with `409` and
`CANDIDATE_STATE_CONFLICT`, as an activation refuses it. A rollback to the
version on changes nothing, as an activation of it does. Its answer's
`approvalId` is `null`. Moves recorded between its reading and its write
refuse it as they refuse an activation, even when they bring the version on
back.

## `PUT /registry/v1/admin/versions/{version_id}/networks/{chain_id}/overlay`
### description:

Replaces the reviewed overlay of one network: display names, asset display
overrides, unwrapped collateral assets, and price exceptions. An overlay is a
complete document; a missing key is a missing decision, not a default.

The body is the document as `overlay`, the `reason` its audit event is
stored with, and — optionally — `expectedDigest`, described below. Any other
property is refused with `400`:

```json
{
  "reason": "describe Base",
  "overlay": { "displayName": "Base", "assetDisplayOverrides": [], "unwrappedCollateralAssets": [], "priceExceptions": [] },
  "expectedDigest": null
}
```

The overlay is applied to the rows the import wrote, and a network reviewed
this way stops being listed as unreviewed. A chain the candidate has not
imported yet answers `404`: the import writes every network it reaches, so
the answer is to let it continue. Only an importing candidate is writable:
any other version answers `409` with `VERSION_NOT_IMPORTING`.

A feed the overlay introduces — a remap's replacement feed — is read on the
chain for its decimals, unless the version already knows it on that chain.
A feed the chain answers for, but not with decimals — the read reverts, or
there is no contract at that address on that chain, which is what a feed of
another chain usually is — is refused with `422` and `details.code`
`OVERLAY_FEED_UNREADABLE`, naming the feed: the document has to change. A
node provider that did not answer is `503`, worth trying again.

A price exception's `expiresAt` is `null`, or an RFC 3339 timestamp with its
offset, such as `2027-01-01T00:00:00Z`; it is stored as the UTC instant it
names. A date without a time or an offset is refused with `400`, and so is an
expiry already past, which would apply to nothing — unless the network already
holds that exception exactly as sent: the overlay is replaced whole, so an
exception that has expired since it was written is sent again with every other
change to the network, and is kept.

The answer names the overlay the scope now holds by its `digest`.
`expectedDigest` — [optional] — is the digest of the overlay the document was
decided against, as the `GET` below answers it, or `null` for a scope nobody
has reviewed: when the scope holds another one, the document is refused with
`409` and `OVERLAY_CHANGED` rather than silently undoing a change made since.
A write that another write to the same candidate lands in the middle of is
refused with `OVERLAY_CHANGED` too; read again and resend.

```json
{ "versionId": "d9698ddd-ab86-46bc-a412-c71df7d20414", "changed": true, "overlayEventId": "0d0f3f7e-...", "digest": "5f0c...", "snapshotChecksum": null }
```

The `409` of a stale `expectedDigest` names the digest the scope holds now —
`null` for one nobody has reviewed — in `details.current`, under the scope's
type and key: `network 1` here, `market 1/usdc` on the market route. The key
after the type is the `scope` the scope's `GET` answers: read the scope again
there, redo the change on what it answers, and send that with its `digest`.

```json
{ "error": { "code": "CONFLICT", "message": "the overlay of network 1 is no longer the one this was decided against; read it again", "requestId": "8419...", "details": { "code": "OVERLAY_CHANGED", "current": { "network 1": "1cd5..." } } } }
```

## `GET /registry/v1/admin/versions/{version_id}/networks/{chain_id}/overlay`
### description:

The overlay a network of the version holds, in the form the `PUT` above
takes. A network overlay is replaced whole, so a change to it starts here
rather than from what the active version serves, which lacks whatever the
draft has added since: read it, change what is different in its `overlay`,
and send that back as the `overlay` of the `PUT` body with a reason and the
answer's `digest` as `expectedDigest`. A remap names its replacement as
`replacementPriceFeedAddress`, and an exception that has expired since it was
written is answered as it is held, which the `PUT` keeps. A network nobody
has reviewed answers with the provisional overlay its import wrote,
`reviewed: false` and `digest: null`, and a chain the version has not
imported answers `404`.

```json
{
  "versionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
  "scope": "1",
  "reviewed": true,
  "digest": "41c0e3c58b9a2d7f6e1b4a0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e",
  "overlay": {
    "displayName": "Ethereum",
    "assetDisplayOverrides": [ { "tokenAddress": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", "displayAddress": "0x0000000000000000000000000000000000000000", "symbol": "ETH", "name": "Ether" } ],
    "unwrappedCollateralAssets": [],
    "priceExceptions": [
      { "kind": "zero_price", "priceFeedAddress": "0xe3a409ed15cd53afdefdd191ad945cec528a2496", "provenance": "Deprecated wUSDM / USD feed (cUSDTv3 collateral wUSDM) reverts", "expiresAt": null }
    ]
  }
}
```

## `PUT /registry/v1/admin/versions/{version_id}/markets/{chain_id}/{deployment_key}/overlay`
### description:

The same for one market: its display name, status, capabilities, quote unit,
USD feed, and reward feed. A market the import wrote without a review is
disabled until this is applied to it, and
`GET /registry/v1/admin/versions/{version_id}` lists what is still
unreviewed. It takes the same body, with the market's document as
`overlay`, answers the market's `digest` and takes `expectedDigest` exactly
as the network route does, and reads the feeds it introduces — the USD feed
and the reward feed — the same way. A `rewardPriceFeed` on a market whose
rewards contract names no reward token is refused with `409` and
`REWARD_FEED_WITHOUT_REWARD`.

A `creationBlock` the document changes is held against the chain, unless it
is `0`: it must be the block the market's Comet was deployed in — the Comet
has code at that block and none at the block before it — and not past the
chain's latest block. Every index of the market starts there. One past the
latest block leaves none of the market's values to read, and the market
routes and `/account/{address}/rewards` answer it as `error` until the chain
reaches it ([Market status](#market-status)); one before the deployment
fails the history routes that read the market, those over all networks among
them, while the market is younger than the days they report. A block the
chain contradicts is refused with `422` and `details.code`
`OVERLAY_CREATION_BLOCK_WRONG`, whose message names the block and says
whether it is before the deployment, after it, or past the latest block, and
nothing is written; a node provider that did not answer is `503`, worth
trying again. A document that keeps the block the version holds reads nothing
of the chain for it, and a market switched off is held to the same rule, so
switching it on later keeps a block that was checked.

It also states how the frontend lists the market. `displayName` is its label,
`slug` — lowercase letters, digits, dots and hyphens, or `null` — is what the
frontend addresses it by where the label is shared with another market of
the same network, and `isInstitutional` lists it in the institutional section.
Within a network, no two markets that are not disabled may answer to the same
`slug`, or to the same label where they have none; validation refuses a
version where they do, and a slug another market of the network keeps is
refused with `409` and `SLUG_TAKEN`. So is `isDefault: true` while another
market of the version is the default, with `DEFAULT_TAKEN`: the default moves
with both markets in one `PUT …/overlays`, each decided against the `digest`
its `GET` answered (`expectedDigests`).

## `GET /registry/v1/admin/versions/{version_id}/markets/{chain_id}/{deployment_key}/overlay`
### description:

The overlay a market of the version carries, in the form the `PUT` above
takes: read it, change what is different in its `overlay`, and send that
back as the `overlay` of the `PUT` body with a reason — and with the
answer's `digest` as `expectedDigest`, so a change somebody made in between
is not undone. The answer itself is not a body the `PUT` takes: sent back
whole, its other properties are refused with `400`. The overlay of a similar
market is where describing a new one starts. A market nobody has reviewed
answers with the provisional decisions its import wrote, `reviewed: false`
and `digest: null`.

```json
{
  "versionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
  "scope": "8453/usdc",
  "reviewed": true,
  "digest": "9b2f1c6d0e3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c",
  "overlay": {
    "displayName": "USDC",
    "slug": null,
    "contractName": "cUSDCv3",
    "isDefault": false,
    "isInstitutional": false,
    "status": "enabled",
    "creationBlock": 11699480,
    "collateralValueQuote": "usd",
    "capabilities": { "rewards": true, "accountRewards": true, "transactionHistory": true },
    "baseAsset": { "displayName": "USD Coin", "isWrappedNative": false, "usdPriceFeedAddress": null },
    "rewardPriceFeed": { "address": "0x9dda783de64a9d1a60c49ca761ebe528c35ba428", "quote": "usd" }
  }
}
```

## `PUT /registry/v1/admin/versions/{version_id}/overlays`
### description:

Many overlays in one request: the way a new environment is reviewed, where
every network and market the first import wrote needs its decisions at once.
A first bring-up sends the checked-in seed,
[`c3-api/registry/seed/production.json`](./registry/seed/README.md), as this
body ([REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#3-send-the-seed)).

Network overlays are keyed by chain id and market overlays by
`chainId/deploymentKey`, the chain id written as a path writes it (`1`, never
`01`); each is the same complete document the one-scope routes take, decided
the same way, and `reason` is stored with every audit event the request
records. Up to 100 overlays, in a body of up to 512 KiB.

The request is applied all at once or not at all. Every document is parsed
and every network and market it names is found before anything is written,
and the writes are one D1 transaction: a document the parser refuses answers
`400` naming it, and scopes the candidate has not imported answer `404`
naming all of them, with nothing written in either case. A request may move
the default market or a slug between the markets it names, or swap two slugs,
in whatever order it names them. Only an importing candidate is
writable (`409` with `VERSION_NOT_IMPORTING` otherwise), and a request that
another write to the candidate lands in the middle of is refused with `409`
and `OVERLAY_CHANGED`, with nothing written: what it decided was decided
against what it read.

```json
{
  "reason": "first registry version: c3-api/registry/seed/production.json",
  "networks": { "1": { "displayName": "Ethereum", "assetDisplayOverrides": [], "unwrappedCollateralAssets": [], "priceExceptions": [] } },
  "markets":  { "1/usdc": { "displayName": "USDC", "contractName": "cUSDCv3", "...": "..." } }
}
```

`expectedDigests` — [optional] — is `expectedDigest` for a directory: keyed as
the documents are, by chain id for a network and by `chainId/deploymentKey`
for a market, the digest of the overlay each was decided against, as the
`GET` of its scope answers it, or `null` for a scope nobody has reviewed. A
request where any scope holds another overlay is refused with `409` and
`OVERLAY_CHANGED`, and nothing is written. Its `details.current` names each
such scope as the one-document routes do, with the digest it holds now: the
scope's type, then the key the request names it by (`"market 1/usdc"`). Read
each of them again through its `GET`, redo the change, and send the digests
read. A document it names nothing for is written whatever its scope holds; a
key that names no document of the request, or a value that is not a digest,
is refused with `400`. The default or a slug moving between two markets is
read from both and sent back this way:

```json
{
  "reason": "open the WETH market by default",
  "markets": {
    "1/usdc": { "displayName": "USDC", "isDefault": false, "...": "..." },
    "1/weth": { "displayName": "ETH", "isDefault": true, "...": "..." }
  },
  "expectedDigests": { "1/usdc": "9b2f...", "1/weth": "e7a4..." }
}
```

The answer says what each document changed — the networks first, by chain
id, then the markets in the order the request named them — and what the
candidate still has unreviewed. A document identical to
what is stored changes nothing and records no event, so sending the same
directory again is safe. A body with `expectedDigests` is not repeatable:
once a request has written a document, its scope holds that document's digest
rather than the one the request expected, so the same body sent again is
refused with `409`, naming each such scope in `details.current`. That is what
the seed's `null` for every document is for: it reviews a first draft once,
and is refused by a draft somebody has reviewed.

```json
{
  "versionId": "d9698ddd-ab86-46bc-a412-c71df7d20414",
  "changed": true,
  "snapshotChecksum": null,
  "documents": [
    { "scopeType": "network", "scopeKey": "1",      "changed": true,  "overlayEventId": "0d0f3f7e-...", "digest": "41c0..." },
    { "scopeType": "market",  "scopeKey": "1/usdc", "changed": true,  "overlayEventId": "5b1c2a90-...", "digest": "9b2f..." },
    { "scopeType": "market",  "scopeKey": "1/weth", "changed": false, "overlayEventId": null,           "digest": "e7a4..." }
  ],
  "unreviewed": { "networks": [], "markets": [] }
}
```

## `GET /registry/v1/admin/versions/{version_id}/changes`
### description:

What a version changes against the version that is on: the networks and
markets it adds or drops, and every fact and decision of the others that
differs. It is what to read before switching a newer version on.

It answers for a candidate that is still importing as well, because that is
when a market the source has added is described: such a market is listed
under `markets.added` whole, with everything its import read from the source
and the chain, and `reviewed: false` until someone describes it. With no
version on, `comparedWith` is `null` and everything is added. A network the
version adds is listed under `networks.added` whole but for its markets,
which `markets.added` lists, as `{ "chainId": …, "network": { … } }`: its
name, presentation and price exceptions are as much what an approval covers
as its markets are.
`snapshotChecksum` is the checksum of the snapshot these changes are of,
which a version has once it is validated and `null` before: what an approval
of them names (`expectedSnapshotChecksum`).

`markets.removed` lists the keys the version no longer has; `markets.unserved`
says what users of the version on lose. It names every Comet the version on
serves that this version serves under no key of the same chain: a deployment
the source dropped, one it renamed to a key nobody has reviewed yet, one whose
key it gave to another Comet, and one a review switched off. Each is named by
the `scope` the version on serves it under, with its `comet` and `now`: the
`scope` and `status` this version holds it under — always `disabled` — or
`null` where it holds it nowhere. So a Comet renamed and reviewed under its new
key is `removed` and `added` but not `unserved`, while a key given to another
Comet is not `removed`: the old Comet is `unserved`, and the new one is that
key's `contracts.comet` under `changed`, imported as a market nobody has
reviewed, with none of the old Comet's decisions.

A change is one field on a flattened path, with both answers. Lists are
compared by position with their length beside them, so a collateral the
source adds reads as a longer list and one more entry.

```json
{
  "versionId": "0b7c2e7a-1d5e-4f39-8c55-6f7b1c4f2a10",
  "status": "importing",
  "snapshotChecksum": null,
  "comparedWith": "d9698ddd-ab86-46bc-a412-c71df7d20414",
  "networks": { "added": [], "removed": [], "changed": [] },
  "markets": {
    "added": [
      { "scope": "8453/usdt", "reviewed": false, "market": { "deploymentKey": "usdt", "status": "disabled", "...": "..." } }
    ],
    "removed": [ "1/wbtc" ],
    "changed": [
      {
        "scope": "42161/usdc",
        "field": "baseAsset.priceFeed.address",
        "before": "0x50834f3163758fcc1df9973b6e91f0f0f0434ad3",
        "after": "0x880d36763bb470cd395b7d6c76b50446fa70ace5"
      }
    ],
    "unserved": [
      { "scope": "1/wbtc", "comet": "0xe85dc543813b8c2cfeaac371517b925a166a9293", "now": null }
    ]
  }
}
```

## `PATCH /registry/v1/admin/networks/{chain_id}/tokens/{token_address}/policy`
### description:

Marks a token strategic, or takes the mark away. `/summary` shows a strategic
token in every market that takes it as collateral, whatever that market holds
of it — unless that market's Comet hides it (`hidden`) or has it deprecated
(`deprecated`) — and reads the mark on every request, so a change is in its
next answer ([Collateral tokens](#collateral-tokens)). It answers only the
markets the version serves: a mark on a token only disabled markets name —
every token of a chain whose markets are all disabled, for one — shows once a
market that names it is served.

A policy belongs to the token — a chain id and an address — and not to a
registry version, so it survives every activation, and a version that drops
the token and a later one that brings it back bring its policy back with it.
It is decided only for a token of the active version: a chain or a token that
version does not hold answers `404`, and no active version answers
`503 REGISTRY_NOT_ACTIVE`. The address may be in any case; it is stored and
answered lowercase.

A change takes an `admin` token, whose name the audit records as its actor,
and takes effect as soon as it is made: it needs nobody's approval, and is
not announced ([Registry v1](#registry-v1)).

The body is exactly a boolean and the reason, which is required and stored
with the audit event beside the actor:

```json
{ "isStrategic": true, "reason": "Approved by governance" }
```

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 1,
  "tokenAddress": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  "isStrategic": true,
  "changed": true,
  "updatedAt": "2026-10-02T09:12:44.512Z"
}
```

A token nobody has decided about is not strategic. Asking for the decision
already in force answers `changed: false`, writes no decision or event and
keeps `updatedAt`, so a request sent again changes nothing while that
decision holds. Sent after someone has decided otherwise, it takes their
decision back: after an answer that was lost, read the decision with `GET` on
the same path, which lists who made each change and when, before sending it
again. `updatedAt` is `null` for a token nobody has ever decided about. A
change is committed with its audit event before it is answered, and the
answer names the version it was checked against, in the body and in
`X-Registry-Version`. If a version without the token is activated while the
change is being written, the write is rolled back, event and all, and the
request answers `409` with `TOKEN_LEFT_REGISTRY`.

```sh
$ curl --disable -X PATCH 'localhost:8787/registry/v1/admin/networks/1/tokens/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2/policy' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"isStrategic": true, "reason": "Approved by governance"}'
```

## `GET /registry/v1/admin/networks/{chain_id}/tokens`
### description:

Every token one network of the active version holds, with the decision in
force for each: `isStrategic`, and when and by whom it was made, both `null`
for a token nobody has decided about. It is what a reviewed list of policies
is compared against before it changes anything.

`retained` lists the decisions kept for tokens of the chain that the active
version does not hold. Each applies again as soon as a version that holds its
token, and serves a market that names it, is activated, so it is worth
reviewing before one is. A chain the active version does not hold at all
answers with `inActiveVersion: false`, no tokens, and what is kept for it; it
is `404` only when nothing is.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 1,
  "inActiveVersion": true,
  "tokens": [
    {
      "address": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      "symbol": "WETH",
      "name": "Wrapped Ether",
      "decimals": 18,
      "isStrategic": true,
      "updatedAt": "2026-10-02T09:12:44.512Z",
      "updatedBy": "alice"
    }
  ],
  "retained": [
    {
      "address": "0x57f5e098cad7a3d1eed53991d4d66c45c9af7812",
      "isStrategic": true,
      "updatedAt": "2026-09-30T14:20:11.903Z",
      "updatedBy": "alice"
    }
  ]
}
```

## `GET /registry/v1/admin/networks/{chain_id}/tokens/{token_address}/policy`
### description:

One token's decision and the changes that led to it, at most 100, newest
first in the order they were committed, so the first is always the change
that set the decision in force. `previousIsStrategic` is `null` for the first
decision about a token.

A decision stays readable while the active version does not hold its token,
with `inActiveVersion: false`; it applies again once a version that holds the
token is activated and serves a market that names it. Only a token the active
version does not hold and nobody has decided about answers `404`.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 1,
  "tokenAddress": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  "inActiveVersion": true,
  "isStrategic": false,
  "updatedAt": "2026-10-02T10:01:07.020Z",
  "updatedBy": "alice",
  "events": [
    {
      "id": "6f1e0c4e-2a7b-4d0e-9f61-2b8f5d1c9a33",
      "previousIsStrategic": true,
      "isStrategic": false,
      "actor": "alice",
      "reason": "No longer strategic",
      "createdAt": "2026-10-02T10:01:07.020Z"
    },
    {
      "id": "0c55b0f3-8b1e-4a54-b3f4-6a0d3c2e7f19",
      "previousIsStrategic": null,
      "isStrategic": true,
      "actor": "alice",
      "reason": "Approved by governance",
      "createdAt": "2026-10-02T09:12:44.512Z"
    }
  ]
}
```

## `GET /registry/v1/admin/token-policies`
### description:

Every token of every network of the active version with the decision in
force, as a list review and apply take back: the file an operator edits
instead of writing addresses by hand. Rows are ordered by chain, then symbol.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "reason": null,
  "policies": [
    { "chainId": 1, "tokenAddress": "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "symbol": "USDC", "isStrategic": false },
    { "chainId": 1, "tokenAddress": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", "symbol": "WETH", "isStrategic": true }
  ]
}
```

## `POST /registry/v1/admin/token-policies/review`
### description:

What applying a list would change, row by row, without writing anything. The
body is a list as the export answers it, edited, of 1 to 500 rows and at most
1 MiB:

- `policies[]`: `chainId`, `tokenAddress` (any case) and `isStrategic` are
  required; `symbol` is optional and only checked — a symbol that is not the
  token's is reported as the mistake it usually is; `reason` is optional.
- `reason` at the top is the reason for every row that changes and has none of
  its own. A row that changes a decision needs one or the other; a row that
  leaves its token as it is needs neither.
- `registryVersion` says where the list was exported from, and is not checked:
  a decision belongs to no version.

An export longer than that is reviewed and applied in parts, each a list of
at most 500 rows: a token a list does not name keeps its decision.

A malformed body answers `400` with every problem of every row in
`details.problems`. A well-formed one answers `200`, with each row's
`problem` in place of refusing:

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "change": 1, "unchanged": 96, "problems": 0 },
  "policies": [
    {
      "row": 2,
      "chainId": 1,
      "tokenAddress": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      "symbol": "WETH",
      "current": false,
      "requested": true,
      "action": "change",
      "reason": "Initial approved list",
      "problem": null
    }
  ]
}
```

A `problem` is one of: a chain or a token the active version does not hold, a
symbol that names another token, or a change without a reason.

## `POST /registry/v1/admin/token-policies/apply`
### description:

Applies a list — the same body as review — in one transaction: every decision
it changes is written with its own audit event, and the transaction requires
every row, the unchanged ones included, to hold what the list says once it is
done. A list is applied completely or not at all:

- a list with any `problem` answers `422`, naming each such row in
  `details.problems`, and writes nothing;
- a list answers `409` and writes nothing if a version without one of its
  tokens is activated while it is being written (`TOKEN_LEFT_REGISTRY`), or if
  a decision apply found already as the list says, and so only checks, is no
  longer so when the list is written (`DECISION_CHANGED`).

The list is compared with the decisions in force when it is applied, not when
it was reviewed, so review it right before applying it: a decision someone
made in between is changed like any other row the list contradicts, and shows
in the answer as a change. A list of only the rows the review shows as
changes, which is what the runbook applies
([A reviewed list of strategic tokens](./REGISTRY_RUNBOOK.md#a-reviewed-list-of-strategic-tokens)),
leaves every other decision as it is. A row the comparison finds unchanged is
not written, only checked, so a decision made on that token while the list is
being written is never reverted by it. Applying the same list again changes
nothing while its decisions hold. After an answer that was lost, review the
list again rather than apply it: rows the apply wrote show as unchanged, and
for a row still shown as a change, its decision's `GET` tells whether someone
decided it since.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "changed": 1, "unchanged": 96 },
  "policies": [
    {
      "row": 2,
      "chainId": 1,
      "tokenAddress": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      "symbol": "WETH",
      "isStrategic": true,
      "changed": true,
      "updatedAt": "2026-10-02T09:12:44.512Z"
    }
  ]
}
```

```sh
$ curl --disable -X POST 'localhost:8787/registry/v1/admin/token-policies/apply' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    --data @token-policies.json
```

Every token policy route answers `503 UPSTREAM_UNAVAILABLE` naming the D1
migrations when the environment's database does not have migration `0005`
yet: a release deployed before its migration.

## `PATCH /registry/v1/admin/networks/{chain_id}/markets/{comet_address}/collaterals/{token_address}/deprecated`
### description:

Marks a collateral of a market deprecated, or makes it current again. A
deprecated collateral is one the app no longer offers in that market; it
keeps showing it to a user who still holds some, so that it can be
withdrawn. `/active` and the market reads mark it with `isDeprecated` on that
collateral of that market; `/summary` answers it in that market with
`is_deprecated: true`, and, unless that market hides it, `is_visible: false`
and `visibility_reason: deprecated`, and names the market's Comet in the
token's `deprecated_in` in every market of the chain that takes it
([Collateral tokens](#collateral-tokens)). All of them read the decisions on
every request, so a change is in their next answer, and changes the `ETag` of
every read whose flags it changes.

A decision belongs to the collateral of the Comet — a chain id, the Comet's
address and the token's — and not to a registry version, so it survives every
activation, and a version that drops the collateral from its market and a
later one that brings it back bring the decision back with it. It is decided
only for a collateral of a market of the active version, of any status: a
chain the version does not hold, a Comet no market of that chain has there,
or a token that is not one of that market's collateral answers `404`, and no
active version answers `503 REGISTRY_NOT_ACTIVE`. Both addresses may be in any
case; they are stored and answered lowercase.

A change takes an `admin` token, whose name the audit records as its actor,
and takes effect as soon as it is made: it needs nobody's approval, and is
not announced ([Registry v1](#registry-v1)).

The body is exactly a boolean and the reason, which is required and stored
with the audit event beside the actor:

```json
{ "isDeprecated": true, "reason": "Deprecated collateral of the USDT market" }
```

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 1,
  "cometAddress": "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840",
  "tokenAddress": "0xd5f7838f5c461feff7fe49ea5ebaf7728bb0adfa",
  "isDeprecated": true,
  "changed": true,
  "updatedAt": "2026-10-08T09:12:44.512Z"
}
```

A collateral nobody has decided about is not deprecated. Asking for the
decision already in force answers `changed: false`, writes no decision or
event and keeps `updatedAt`, so a request sent again changes nothing while
that decision holds. Sent after someone has decided otherwise, it takes their
decision back: after an answer that was lost, read the decision with `GET` on
the same path, which lists who made each change and when, before sending it
again. `updatedAt` is `null` for a collateral nobody has ever decided about.
A change is committed with its audit event before it is answered, and the
answer names the version it was checked against, in the body and in
`X-Registry-Version`. If a version without the collateral is activated while
the change is being written, the write is rolled back, event and all, and the
request answers `409` with `COLLATERAL_LEFT_REGISTRY`. Once it has committed a
change, the command records the decisions in force for the active reads to
answer with while the database cannot be reached, as best it can: where it
cannot, it logs why, and the record holds the decisions as they were until a
later read records them.

```sh
$ curl --disable -X PATCH 'localhost:8787/registry/v1/admin/networks/1/markets/0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840/collaterals/0xd5F7838F5C461fefF7FE49ea5ebaF7728bB0ADfa/deprecated' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"isDeprecated": true, "reason": "Deprecated collateral of the USDT market"}'
```

## `GET /registry/v1/admin/networks/{chain_id}/markets/{comet_address}/collaterals/{token_address}/deprecated`
### description:

One collateral's decision and the changes that led to it, at most 100, newest
first in the order they were committed, so the first is always the change
that set the decision in force. `previousIsDeprecated` is `null` for the
first decision about a collateral.

A decision stays readable while the active version does not hold the
collateral in that Comet, with `inActiveVersion: false`; it applies again once
a version that holds it is activated and serves its market. Only a collateral
the active version does not hold and nobody has decided about answers `404`.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 1,
  "cometAddress": "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840",
  "tokenAddress": "0xd5f7838f5c461feff7fe49ea5ebaf7728bb0adfa",
  "inActiveVersion": true,
  "isDeprecated": true,
  "updatedAt": "2026-10-08T09:12:44.512Z",
  "updatedBy": "alice",
  "events": [
    {
      "id": "0c55b0f3-8b1e-4a54-b3f4-6a0d3c2e7f19",
      "previousIsDeprecated": null,
      "isDeprecated": true,
      "actor": "alice",
      "reason": "Deprecated collateral of the USDT market",
      "createdAt": "2026-10-08T09:12:44.512Z"
    }
  ]
}
```

## `GET /registry/v1/admin/deprecated-collaterals`
### description:

Every collateral of every market of the active version with the decision in
force, as a list review and apply take back: the file an operator edits
instead of writing addresses by hand. Rows are ordered by chain, then by the
market's deployment key, then by asset index, and a disabled market's
collaterals are listed too: a decision about one applies once the market is
served.

`retained` lists the decisions kept for collaterals the active version does
not hold in their Comet, each with when and by whom it was made. Each applies
again as soon as a version whose market takes the collateral, and is served,
is activated, so it is worth reviewing before one is.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "reason": null,
  "collaterals": [
    { "chainId": 1, "cometAddress": "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840", "deploymentKey": "usdt", "tokenAddress": "0xd5f7838f5c461feff7fe49ea5ebaf7728bb0adfa", "symbol": "mETH", "isDeprecated": true },
    { "chainId": 1, "cometAddress": "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840", "deploymentKey": "usdt", "tokenAddress": "0x68749665ff8d2d112fa859aa293f07a622782f38", "symbol": "XAUt", "isDeprecated": false }
  ],
  "retained": [
    {
      "chainId": 1,
      "cometAddress": "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840",
      "tokenAddress": "0x57f5e098cad7a3d1eed53991d4d66c45c9af7812",
      "isDeprecated": true,
      "updatedAt": "2026-10-08T09:20:11.903Z",
      "updatedBy": "alice"
    }
  ]
}
```

## `POST /registry/v1/admin/deprecated-collaterals/review`
### description:

What applying a list would change, row by row, without writing anything. The
body is a list as the export answers it, edited, of 1 to 500 rows and at most
1 MiB:

- `collaterals[]`: `chainId`, `cometAddress` and `tokenAddress` (both in any
  case) and `isDeprecated` are required; `deploymentKey` and `symbol` are
  optional and only checked — a market or a symbol that is not the one the
  active version names is reported as the mistake it usually is; `reason` is
  optional.
- `reason` at the top is the reason for every row that changes and has none of
  its own. A row that changes a decision needs one or the other; a row that
  leaves its collateral as it is needs neither.
- `registryVersion` and `retained` say where the list was exported from and
  what the active version does not hold, and are not read: a decision belongs
  to no version.

An export longer than that is reviewed and applied in parts, each a list of
at most 500 rows: a collateral a list does not name keeps its decision.

A first bring-up sends the collaterals the app hid by a list of its own,
checked in as
[`c3-api/registry/seed/production.deprecated-collaterals.json`](./registry/seed/README.md#the-deprecated-collaterals),
as this body once its first version is active, then applies what it changes
([REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md#8-mark-the-initial-deprecated-collaterals)).

A malformed body answers `400` with every problem of every row in
`details.problems`. A well-formed one answers `200`, with each row's
`problem` in place of refusing:

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "change": 1, "unchanged": 0, "problems": 0 },
  "collaterals": [
    {
      "row": 1,
      "chainId": 1,
      "cometAddress": "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840",
      "deploymentKey": "usdt",
      "tokenAddress": "0xd5f7838f5c461feff7fe49ea5ebaf7728bb0adfa",
      "symbol": "mETH",
      "current": false,
      "requested": true,
      "action": "change",
      "reason": "Deprecated collateral the app hid by its own list until the registry served it",
      "problem": null
    }
  ]
}
```

A `problem` is one of: a chain the active version does not hold, a Comet no
market of that chain has there, a token that is not one of that market's
collateral, a market or a symbol that names another, or a change without a
reason.

## `POST /registry/v1/admin/deprecated-collaterals/apply`
### description:

Applies a list — the same body as review — in one transaction, as
`POST …/token-policies/apply` applies one: every decision it changes is
written with its own audit event, and the transaction requires every row, the
unchanged ones included, to hold what the list says once it is done. A list
is applied completely or not at all:

- a list with any `problem` answers `422`, naming each such row in
  `details.problems`, and writes nothing;
- a list answers `409` and writes nothing if a version without one of its
  collaterals is activated while it is being written
  (`COLLATERAL_LEFT_REGISTRY`), or if a decision apply found already as the
  list says, and so only checks, is no longer so when the list is written
  (`DECISION_CHANGED`).

The list is compared with the decisions in force when it is applied, not when
it was reviewed, so review it right before applying it: a decision someone
made in between is changed like any other row the list contradicts, and shows
in the answer as a change. A list of only the rows the review shows as
changes, which is what the runbook applies
([A reviewed list of deprecated collaterals](./REGISTRY_RUNBOOK.md#a-reviewed-list-of-deprecated-collaterals)),
leaves every other decision as it is. A row the comparison finds unchanged is
not written, only checked, so a decision made on that collateral while the
list is being written is never reverted by it. Applying the same list again
changes nothing while its decisions hold. After an answer that was lost,
review the list again rather than apply it: rows the apply wrote show as
unchanged, and for a row still shown as a change, its decision's `GET` tells
whether someone decided it since. Once it has committed a change, the command
records the decisions in force as a single change does, as best it can.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "changed": 1, "unchanged": 0 },
  "collaterals": [
    {
      "row": 1,
      "chainId": 1,
      "cometAddress": "0x3afdc9bca9213a35503b077a6072f3d0d5ab0840",
      "deploymentKey": "usdt",
      "tokenAddress": "0xd5f7838f5c461feff7fe49ea5ebaf7728bb0adfa",
      "symbol": "mETH",
      "isDeprecated": true,
      "changed": true,
      "updatedAt": "2026-10-08T09:12:44.512Z"
    }
  ]
}
```

```sh
$ curl --disable -X POST 'localhost:8787/registry/v1/admin/deprecated-collaterals/apply' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    --data @deprecated-collaterals.json
```

Every deprecated collateral route answers `503 UPSTREAM_UNAVAILABLE` naming
the D1 migrations when the environment's database does not have migration
`0007` yet — a release deployed before its migration — and so do `/active`
and the market reads, which read the decisions. `/summary` is answered
without the fields they decide, `is_deprecated`, `is_network_deprecated` and
`deprecated_in`; without those of the hidden decisions, `is_hidden` and
`hidden_in`, which such a database has no table for either, `0008` coming
after `0007`; and without `visibility_reason`, which both take part in. It
says `is_visible: false` where the strategic decisions settle it, on a
collateral that is not strategic and is worth less than the threshold in its
market ([Collateral tokens](#collateral-tokens)). It answers every market
`is_inactive: false`, the table of inactive markets coming later still, in
`0009` ([Inactive markets](#inactive-markets)).

## `PATCH /registry/v1/admin/networks/{chain_id}/markets/{comet_address}/collaterals/{token_address}/hidden`
### description:

Hides a collateral of a market from token discovery, or takes that decision
back, which does not show it by itself: its market's deprecated decision, and
its strategic mark and its value in that market, decide it again. A hidden
collateral stays a collateral of its market: the market still takes it, and a
user's positions in it and the actions on them are shown as before; only
discovery leaves it out. To stop offering a collateral in a market, mark it
deprecated instead (`PATCH …/deprecated` above). `/active` and the market
reads mark it with `isHidden` on that collateral of that market; `/summary`
answers it in that market with `is_hidden: true`, `is_visible: false` and
`visibility_reason: hidden`, whatever else holds, and names the market's
Comet in the token's `hidden_in` in every market of the chain that takes it
([Collateral tokens](#collateral-tokens)): no other market's decision hides
it there. All of them read the decisions on every request, so a change is in
their next answer, and changes the `ETag` of every read whose flags it
changes.

A decision belongs to the collateral of the Comet — a chain id, the Comet's
address and the token's — and not to a registry version, as a deprecated
collateral's does: it survives every activation, and a version that drops the
collateral from its market and a later one that brings it back bring the
decision back with it. It is decided only for a collateral of a market of the
active version, of any status: a chain the version does not hold, a Comet no
market of that chain has there, or a token that is not one of that market's
collateral answers `404`, and no active version answers
`503 REGISTRY_NOT_ACTIVE`. A collateral a version adds can therefore be
hidden only once that version is active: from the activation until the
decision is written, discovery decides one nobody has decided about in that
market by its token's strategic mark and its value there, whatever the other
markets that take the token decide. Hide it right after activating
([Hiding a collateral](./REGISTRY_RUNBOOK.md#hiding-a-collateral)).
Both addresses may be in any case; they are stored and answered lowercase.

The token is the one the version holds, as `/summary` and
`GET …/hidden-collaterals` name it, not the one the app shows in its place.
Where the app shows a wrapped native token as the chain's own coin, at the
zero address — WETH as ETH on seven chains, WPOL as POL and WRON as RON — the
decision is about the wrapped token: hiding WETH is what keeps the app's ETH
out of discovery. On Ethereum the decision about wstETH is also the one about
the stETH the app lets a user supply in its place. A decision about an
address the app shows and the version does not hold answers `404`: no market
takes that token.

A change takes an `admin` token, whose name the audit records as its actor,
and takes effect as soon as it is made: it needs nobody's approval, and is
not announced ([Registry v1](#registry-v1)).

The body is exactly a boolean and the reason, which is required and stored
with the audit event beside the actor:

```json
{ "isHidden": true, "reason": "Not shown by discovery in the USDC market" }
```

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 1,
  "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3",
  "tokenAddress": "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee",
  "isHidden": true,
  "changed": true,
  "updatedAt": "2026-10-21T09:12:44.512Z"
}
```

A collateral nobody has decided about is not hidden. Asking for the decision
already in force answers `changed: false`, writes no decision or event and
keeps `updatedAt`, so a request sent again changes nothing while that
decision holds. Sent after someone has decided otherwise, it takes their
decision back: after an answer that was lost, read the decision with `GET` on
the same path, which lists who made each change and when, before sending it
again. `updatedAt` is `null` for a collateral nobody has ever decided about.
A change is committed with its audit event before it is answered, and the
answer names the version it was checked against, in the body and in
`X-Registry-Version`. If a version without the collateral is activated while
the change is being written, the write is rolled back, event and all, and the
request answers `409` with `COLLATERAL_LEFT_REGISTRY`. Once it has committed a
change, the command records the hidden decisions in force, apart from the
deprecated ones, for `/active`, the market reads and `/summary` to answer with
while the database cannot be reached, as best it can: where it cannot, it logs
why, and the record holds the decisions as they were until a later read
records them.

```sh
$ curl --disable -X PATCH 'localhost:8787/registry/v1/admin/networks/1/markets/0xc3d688B66703497DAA19211EEdff47f25384cdc3/collaterals/0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee/hidden' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"isHidden": true, "reason": "Not shown by discovery in the USDC market"}'
```

## `GET /registry/v1/admin/networks/{chain_id}/markets/{comet_address}/collaterals/{token_address}/hidden`
### description:

One collateral's hidden decision and the changes that led to it, at most
100, newest first in the order they were committed, so the first is always
the change that set the decision in force. `previousIsHidden` is `null` for
the first decision about a collateral.

A decision stays readable while the active version does not hold the
collateral in that Comet, with `inActiveVersion: false`; it applies again once
a version that holds it is activated and serves its market. Only a collateral
the active version does not hold and nobody has decided about answers `404`.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 1,
  "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3",
  "tokenAddress": "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee",
  "inActiveVersion": true,
  "isHidden": true,
  "updatedAt": "2026-10-21T09:12:44.512Z",
  "updatedBy": "alice",
  "events": [
    {
      "id": "3b8f2c1d-5e6a-4f7b-8c9d-0e1f2a3b4c5d",
      "previousIsHidden": null,
      "isHidden": true,
      "actor": "alice",
      "reason": "Not shown by discovery in the USDC market",
      "createdAt": "2026-10-21T09:12:44.512Z"
    }
  ]
}
```

## `GET /registry/v1/admin/hidden-collaterals`
### description:

Every collateral of every market of the active version with the hidden
decision in force, as a list review and apply take back: the file an operator
edits instead of writing addresses by hand. Rows are ordered by chain, then
by the market's deployment key, then by asset index, and a disabled market's
collaterals are listed too: a decision about one applies once the market is
served. The rows are under `hiddenCollaterals`, not `collaterals` as a list
of deprecated collaterals has them, so that neither kind's review takes the
other's file: one sent to the other kind's review or apply is refused with
`400`, `unexpected properties: …`.

`retained` lists the decisions kept for collaterals the active version does
not hold in their Comet, each with when and by whom it was made. Each applies
again as soon as a version whose market takes the collateral, and is served,
is activated, so it is worth reviewing before one is.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "reason": null,
  "hiddenCollaterals": [
    { "chainId": 1, "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3", "deploymentKey": "usdc", "tokenAddress": "0x514910771af9ca656af840dff83e8264ecf986ca", "symbol": "LINK", "isHidden": false },
    { "chainId": 1, "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3", "deploymentKey": "usdc", "tokenAddress": "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee", "symbol": "weETH", "isHidden": true }
  ],
  "retained": [
    {
      "chainId": 1,
      "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3",
      "tokenAddress": "0xae78736cd615f374d3085123a210448e74fc6393",
      "isHidden": true,
      "updatedAt": "2026-10-20T14:20:11.903Z",
      "updatedBy": "alice"
    }
  ]
}
```

## `POST /registry/v1/admin/hidden-collaterals/review`
### description:

What applying a list would change, row by row, without writing anything. The
body is a list as the export answers it, edited, of 1 to 500 rows and at most
1 MiB:

- `hiddenCollaterals[]`: `chainId`, `cometAddress` and `tokenAddress` (both
  in any case) and `isHidden` are required; `deploymentKey` and `symbol` are
  optional and only checked — a market or a symbol that is not the one the
  active version names is reported as the mistake it usually is; `reason` is
  optional.
- `reason` at the top is the reason for every row that changes and has none of
  its own. A row that changes a decision needs one or the other; a row that
  leaves its collateral as it is needs neither.
- `registryVersion` and `retained` say where the list was exported from and
  what the active version does not hold, and are not read: a decision belongs
  to no version.

An export longer than that is reviewed and applied in parts, each a list of
at most 500 rows: a collateral a list does not name keeps its decision.

A malformed body answers `400` with every problem of every row in
`details.problems`. A well-formed one answers `200`, with each row's
`problem` in place of refusing:

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "change": 1, "unchanged": 0, "problems": 0 },
  "hiddenCollaterals": [
    {
      "row": 1,
      "chainId": 1,
      "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3",
      "deploymentKey": "usdc",
      "tokenAddress": "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee",
      "symbol": "weETH",
      "current": false,
      "requested": true,
      "action": "change",
      "reason": "Not shown by discovery in the USDC market",
      "problem": null
    }
  ]
}
```

A `problem` is one of: a chain the active version does not hold, a Comet no
market of that chain has there, a token that is not one of that market's
collateral — an address the app shows in place of the token the version
holds among them — a market or a symbol that names another, or a change
without a reason.

## `POST /registry/v1/admin/hidden-collaterals/apply`
### description:

Applies a list — the same body as review — in one transaction, as
`POST …/deprecated-collaterals/apply` applies one: every decision it changes
is written with its own audit event, and the transaction requires every row,
the unchanged ones included, to hold what the list says once it is done. A
list is applied completely or not at all:

- a list with any `problem` answers `422`, naming each such row in
  `details.problems`, and writes nothing;
- a list answers `409` and writes nothing if a version without one of its
  collaterals is activated while it is being written
  (`COLLATERAL_LEFT_REGISTRY`), or if a decision apply found already as the
  list says, and so only checks, is no longer so when the list is written
  (`DECISION_CHANGED`).

The list is compared with the decisions in force when it is applied, not when
it was reviewed, so review it right before applying it: a decision someone
made in between is changed like any other row the list contradicts, and shows
in the answer as a change. A list of only the rows the review shows as
changes, which is what the runbook applies
([A reviewed list of hidden collaterals](./REGISTRY_RUNBOOK.md#a-reviewed-list-of-hidden-collaterals)),
leaves every other decision as it is. A row the comparison finds unchanged is
not written, only checked, so a decision made on that collateral while the
list is being written is never reverted by it. Applying the same list again
changes nothing while its decisions hold. After an answer that was lost,
review the list again rather than apply it: rows the apply wrote show as
unchanged, and for a row still shown as a change, its decision's `GET` tells
whether someone decided it since. Once it has committed a change, the command
records the hidden decisions in force as a single change does, as best it can.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "changed": 1, "unchanged": 0 },
  "hiddenCollaterals": [
    {
      "row": 1,
      "chainId": 1,
      "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3",
      "deploymentKey": "usdc",
      "tokenAddress": "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee",
      "symbol": "weETH",
      "isHidden": true,
      "changed": true,
      "updatedAt": "2026-10-21T09:12:44.512Z"
    }
  ]
}
```

```sh
$ curl --disable -X POST 'localhost:8787/registry/v1/admin/hidden-collaterals/apply' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    --data @hidden-collaterals.json
```

No list is applied when an environment is brought up: nothing is hidden until
an administrator hides it.

Every hidden collateral route answers `503 UPSTREAM_UNAVAILABLE` naming the D1
migrations when the environment's database does not have migration `0008`
yet — a release deployed before its migration — and so do `/active` and the
market reads, which read the decisions. `/summary` is answered without the
fields they decide, `is_hidden` and `hidden_in`, and without
`visibility_reason`, which they take part in; it says `is_visible: false`
where the other decisions settle it, on a collateral its Comet has deprecated
and on one that is not strategic and is worth less than the threshold in its
market ([Collateral tokens](#collateral-tokens)). It answers every market
`is_inactive: false`, the table of inactive markets coming after, in `0009`
([Inactive markets](#inactive-markets)).

## `PATCH /registry/v1/admin/networks/{chain_id}/markets/{comet_address}/inactive`
### description:

Marks a market inactive, or takes that decision back. An inactive market is
one the app takes no new deposits or loans in and lists apart, while those who
hold positions in it still withdraw and repay; the decision is how the app
tells it apart, in place of a list of chains of its own. Of the public reads,
only `/summary` carries it, as `is_inactive: true` on that market in all three
forms ([Inactive markets](#inactive-markets)), and reads the decisions on
every request, so a change is in its next answer. Nothing else the registry
serves changes: no public `/registry/v1` read carries the decision, so no
`ETag` moves, and the market's collaterals are decided and valued as any
market's. Under `/registry/v1/admin/`, only the inactive market routes answer
it, as `isInactive`.

It is not the market's `status`, which a registry version sets: a market
marked inactive keeps its status, `enabled` as a rule, and one whose status is
`deprecated` is not inactive unless it is marked so. A `disabled` market is
served by no read, and would cut off those who hold positions in it, so a
market the app should list apart is marked inactive, never disabled
([Marking a market inactive](./REGISTRY_RUNBOOK.md#marking-a-market-inactive)).

A decision belongs to the market as the chain knows it — a chain id and the
Comet's address — and not to a registry version, as a decision about a
collateral does: it survives every activation, and a version that drops the
market and a later one that brings it back bring the decision back with it.
The chain is part of it: one Comet can stand at the same address on two
chains, and is two markets, decided apart. It is decided only for a market
the active version holds, of any status: a chain the version does not hold,
or a Comet no market of that chain has there, answers `404`, and no active
version answers `503 REGISTRY_NOT_ACTIVE`. A decision is about one market at
a time: nothing marks every market of a chain, and the default market is
decided about as any other. The address may be in any case; it is stored and
answered lowercase.

A change takes an `admin` token, whose name the audit records as its actor,
and takes effect as soon as it is made: it needs nobody's approval, and is
not announced ([Registry v1](#registry-v1)).

The body is exactly a boolean and the reason, which is required and stored
with the audit event beside the actor:

```json
{ "isInactive": true, "reason": "Inactive market the app listed apart by its own list of chains until the registry served it" }
```

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 534352,
  "cometAddress": "0xb2f97c1bd3bf02f5e74d13f02e3e26f93d77ce44",
  "isInactive": true,
  "changed": true,
  "updatedAt": "2026-10-28T10:00:00.000Z"
}
```

A market nobody has decided about is not inactive. Asking for the decision
already in force answers `changed: false`, writes no decision or event and
keeps `updatedAt`, so a request sent again changes nothing while that
decision holds. Sent after someone has decided otherwise, it takes their
decision back: after an answer that was lost, read the decision with `GET` on
the same path, which lists who made each change and when, before sending it
again. `updatedAt` is `null` for a market nobody has ever decided about. A
change is committed with its audit event before it is answered, and the
answer names the version it was checked against, in the body and in
`X-Registry-Version`. If a version without the market is activated while the
change is being written, the write is rolled back, event and all, and the
request answers `409` with `MARKET_LEFT_REGISTRY`. Once it has committed a
change, the command records the inactive markets in force, every chain's, for
`/summary` to answer with while the database cannot be reached, as best it
can: where it cannot, it logs why, and the record holds the markets as they
were until a later read records them.

It answers, besides:

- `400` for a chain id or an address that is not one, a body with any other
  member (`unexpected properties: …`), `isInactive must be a boolean`, and a
  missing, blank, longer than 1,000 characters or NUL-holding reason;
- `401` without a token the environment lists, `403` with a `reader` one,
  `405` with `Allow: GET, PATCH, OPTIONS` for another method, `413` for a
  body past 64 KiB, and `429` past the `policy` budget, which it shares with
  every decision command;
- `503 UPSTREAM_UNAVAILABLE` when the database does not answer, or has no
  migration `0009` yet (below).

```sh
$ curl --disable -X PATCH 'localhost:8787/registry/v1/admin/networks/534352/markets/0xB2f97c1Bd3bf02f5e74d13f02E3e26F93D77CE44/inactive' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"isInactive": true, "reason": "Inactive market the app listed apart by its own list of chains until the registry served it"}'
```

## `GET /registry/v1/admin/networks/{chain_id}/markets/{comet_address}/inactive`
### description:

One market's inactive decision and the changes that led to it, at most 100,
newest first in the order they were committed, so the first is always the
change that set the decision in force. `previousIsInactive` is `null` for the
first decision about a market.

`inActiveVersion` says whether the active version holds the market, whatever
its status. It is not whether the market is inactive, which `isInactive`
says, nor whether a version is active. A decision stays readable while the
active version does not hold the market, with `inActiveVersion: false`; it
applies again once a version that holds it is activated and serves it. Only a
market the active version does not hold and nobody has decided about answers
`404`.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "chainId": 534352,
  "cometAddress": "0xb2f97c1bd3bf02f5e74d13f02e3e26f93d77ce44",
  "inActiveVersion": true,
  "isInactive": true,
  "updatedAt": "2026-10-28T10:00:00.000Z",
  "updatedBy": "alice",
  "events": [
    {
      "id": "3b8f2c1d-5e6a-4f7b-8c9d-0e1f2a3b4c5d",
      "previousIsInactive": null,
      "isInactive": true,
      "actor": "alice",
      "reason": "Inactive market the app listed apart by its own list of chains until the registry served it",
      "createdAt": "2026-10-28T10:00:00.000Z"
    }
  ]
}
```

## `GET /registry/v1/admin/inactive-markets`
### description:

Every market of the active version with the inactive decision in force, as a
list review and apply take back: the file an operator edits instead of
writing Comets by hand. Rows are ordered by chain, then by deployment key,
and a disabled market is listed too: a decision about one applies once the
market is served. The rows are under `inactiveMarkets`, so that no other
kind's review takes the file: one sent to another kind's review or apply is
refused with `400`, `unexpected properties: …`, and so is another kind's
file sent here.

`retained` lists the decisions kept for markets the active version does not
hold on their chain, each with when and by whom it was made. Each applies
again as soon as a version that holds the market, and serves it, is
activated, so it is worth reviewing before one is.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "reason": null,
  "inactiveMarkets": [
    { "chainId": 1, "cometAddress": "0xc3d688b66703497daa19211eedff47f25384cdc3", "deploymentKey": "usdc", "isInactive": false },
    { "chainId": 130, "cometAddress": "0x2c7118c4c88b9841fcf839074c26ae8f035f2921", "deploymentKey": "usdc", "isInactive": true }
  ],
  "retained": []
}
```

## `POST /registry/v1/admin/inactive-markets/review`
### description:

What applying a list would change, row by row, without writing anything. The
body is a list as the export answers it, edited, of 1 to 500 rows and at most
1 MiB:

- `inactiveMarkets[]`: `chainId`, `cometAddress` (in any case) and
  `isInactive` are required; `deploymentKey` is optional and only checked — a
  market the active version calls by another key is reported as the mistake
  it usually is; `reason` is optional. A row takes no other member: a
  `tokenAddress` or a `symbol`, which a list of collaterals has, is refused.
- `reason` at the top is the reason for every row that changes and has none
  of its own. A row that changes a decision needs one or the other; a row that
  leaves its market as it is needs neither.
- `registryVersion` and `retained` say where the list was exported from and
  what the active version does not hold, and are not read: a decision belongs
  to no version.

An export longer than that is reviewed and applied in parts, each a list of
at most 500 rows: a market a list does not name keeps its decision.

`registry/seed/production.inactive-markets.json` is such a list, the first
one an environment applies
([The initial list of inactive markets](./REGISTRY_RUNBOOK.md#the-initial-list-of-inactive-markets)).

A malformed body answers `400`, `the list of inactive markets is invalid`,
with every problem of every row in `details.problems` — `row 2 has unexpected
properties: tokenAddress`, `row 3: cometAddress must be an address`,
`row 6 repeats row 5 (chain 1, 0x…)` — and a body without 1 to 500 rows
`inactiveMarkets must be a list of 1 to 500 decisions`. A well-formed one
answers `200`, with each row's `problem` in place of refusing:

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "change": 1, "unchanged": 0, "problems": 0 },
  "inactiveMarkets": [
    {
      "row": 1,
      "chainId": 130,
      "cometAddress": "0x2c7118c4c88b9841fcf839074c26ae8f035f2921",
      "deploymentKey": "usdc",
      "current": false,
      "requested": true,
      "action": "change",
      "reason": "Inactive market the app listed apart by its own list of chains until the registry served it",
      "problem": null
    }
  ]
}
```

A `problem` is one of: a chain the active version does not hold
(`chain 130 is not part of the active registry`), a Comet no market of that
chain has there (`0x… is not a market of the active registry on chain 1`),
a deployment key that names another market
(`the list names 0x… usdt, which the active registry calls usdc`), or a
change without a reason (`0x… (usdc) changes, and needs a reason: its own or
the list's`).

## `POST /registry/v1/admin/inactive-markets/apply`
### description:

Applies a list — the same body as review — in one transaction, as
`POST …/hidden-collaterals/apply` applies one: every decision it changes is
written with its own audit event, and the transaction requires every row, the
unchanged ones included, to hold what the list says once it is done. A list is
applied completely or not at all:

- a list with any `problem` answers `422`, `<n> row(s) of the list cannot be
  applied; nothing was written`, naming each such row in `details.problems`
  as `{ row, chainId, cometAddress, problem }`, and writes nothing;
- a list answers `409` and writes nothing if a version without one of its
  markets is activated while it is being written (`MARKET_LEFT_REGISTRY`), or
  if a decision apply found already as the list says, and so only checks, is
  no longer so when the list is written (`DECISION_CHANGED`).

The list is compared with the decisions in force when it is applied, not when
it was reviewed, so review it right before applying it: a decision someone
made in between is changed like any other row the list contradicts, and shows
in the answer as a change. A list of only the rows the review shows as
changes, which is what the runbook applies
([A reviewed list of inactive markets](./REGISTRY_RUNBOOK.md#a-reviewed-list-of-inactive-markets)),
leaves every other decision as it is. A row the comparison finds unchanged is
not written, only checked, so a decision made on that market while the list is
being written is never reverted by it. Applying the same list again changes
nothing while its decisions hold. After an answer that was lost, review the
list again rather than apply it: rows the apply wrote show as unchanged, and
for a row still shown as a change, its decision's `GET` tells whether someone
decided it since. Once it has committed a change, the command records the
inactive markets in force as a single change does, as best it can. It spends
the `policy` budget, as every decision command does.

```json
{
  "registryVersion": { "id": "d9698ddd-ab86-46bc-a412-c71df7d20414", "checksum": "…" },
  "summary": { "changed": 1, "unchanged": 0 },
  "inactiveMarkets": [
    {
      "row": 1,
      "chainId": 130,
      "cometAddress": "0x2c7118c4c88b9841fcf839074c26ae8f035f2921",
      "deploymentKey": "usdc",
      "isInactive": true,
      "changed": true,
      "updatedAt": "2026-10-28T10:00:00.000Z"
    }
  ]
}
```

```sh
$ curl --disable -X POST 'localhost:8787/registry/v1/admin/inactive-markets/apply' \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    --data @inactive-markets.json
```

When an environment is brought up, the first list is applied right after its
first version is activated
([The initial list of inactive markets](./REGISTRY_RUNBOOK.md#the-initial-list-of-inactive-markets)):
the markets of the chains the app listed apart by its own list.

Every inactive market route answers `503 UPSTREAM_UNAVAILABLE` naming the D1
migrations when the environment's database does not have migration `0009`
yet — a release deployed before its migration. Nothing else reads the
decisions, so `/active` and the market reads answer as before, and `/summary`
answers every market `is_inactive: false`, logging that it could not read
them ([Inactive markets](#inactive-markets)).
