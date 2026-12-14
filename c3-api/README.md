# Compound III API

A serverless worker for building cacheable incremental computations over
historical blockchain data.

An API is exposed for querying computations against deployed v3 markets,
used by the Compound III frontend. See [./API.md](./API.md).

# Getting Started

Install dependencies with Node.js 22 or newer:

```sh
npm install
```

The worker reads its markets from the registry in its D1 database, and the
chain through the node provider proxy, so a local run needs both.

Create the local database, with every migration applied:

```sh
npm run d1:migrate:local
```

Run the node provider proxy on this machine, in a terminal of its own, with
its provider keys in `../node-provider-proxy/.dev.vars` (see
[Configuration](../node-provider-proxy/README.md#configuration) in its
README). It is a package of its own, so its dependencies are installed there,
the first time, before it starts:

```sh
cd ../node-provider-proxy
npm install
npm start -- --port 8788
```

Then, in a second terminal and from this directory, run a local
auto-reloading development build of the worker bound to it:

```sh
npx wrangler dev --local -c wrangler.local-proxy.toml entrypoint.ts
```

[`wrangler.local-proxy.toml`](./wrangler.local-proxy.toml) is the local
environment of `wrangler.toml` with the proxy bound to the worker, as stage
and production bind theirs. `npm start` runs the worker without it, against
the proxy that `NODE_PROXY_HOST` and `NODE_PROXY_KEY` in `.dev.vars` name — a
deployed one, reached over HTTPS ([.dev.vars.example](./.dev.vars.example)).
With neither, every read of the chain fails.

Every market route answers `503 REGISTRY_NOT_ACTIVE` until a registry
version is active. Bring one up as an operator brings up an environment: put
the hashes of two admin tokens of your own into `.dev.vars`, as entries of
`COMET_REGISTRY_ADMIN_TOKENS` with the role `admin` under two names — one
approves the version and the other switches it on — before starting the
worker ([The admin tokens](./REGISTRY_RUNBOOK.md#the-admin-tokens)), and follow
[Bringing an environment up for the first time](./REGISTRY_RUNBOOK.md#bringing-an-environment-up-for-the-first-time)
from the root of the checkout, with your first token in `TOKEN`, and your
second in it for step 5, the scripts its requests check the routing with
built,
`(cd c3-api && npx tsc -p tsconfig.scripts.json)`, and
`export API=http://localhost:8787 NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1`:
`NO_PROXY` and `no_proxy` keep the token off any proxy set for plain http.

Then hit an endpoint:

```
curl 'http://localhost:8787/market/{network}/{contract}/summary'
```

Substituting the address of a Comet the active version serves for
`{contract}` — `/registry/v1/networks/{chain_id}/markets` lists them — and a
network (e.g. mainnet) for `{network}`.

See [API.md](./API.md) for documentation of routes with examples.

# Application Database (D1)

The worker binds one Cloudflare D1 database as `APP_DB`, shared by every
D1-backed feature. Each environment in `wrangler.toml` points `APP_DB` at
its own physical database, and all of them apply the single ordered
migration stream in [./migrations](./migrations). Never renumber a
migration that has been applied anywhere.

Migrations are numbered in the order they are applied, not by feature:
`0001` is the Comet registry schema, `0002` marks the markets nobody has
reviewed yet, `0003` adds how the frontend lists a market — its slug and
whether it is institutional — `0004` drops the columns and indexes nothing
uses, `0011` adds the approvals an activation needs, and `0012` takes
approvals and moves in the order the database recorded them, and an
approval's expiry by the database's clock as well. `0005` to `0010` are left
to work merged later, which an environment applies after `0012`:
`wrangler d1 migrations apply` applies every file not applied yet, by name.

Apply migrations to the local Miniflare database under `.wrangler/state`:

```sh
npm run d1:migrate:local
npx wrangler d1 execute APP_DB --local --command "PRAGMA foreign_key_check;"
```

Remote migrations always name the environment and must run before the
worker release that needs them:

```sh
npm run d1:migrate:stage
npm run d1:migrate:production
```

The Comet registry also binds `kv_registry` for its snapshot cache and its
last check of the chain, two rate limiters for its administrative routes,
and an hourly Cron trigger for its resumable sync.
`REGISTRY_ADMIN_AUTH_RATE_LIMITER` counts every request under
`/registry/v1/admin/` that comes over `https`, or over `http` to a worker
run on your own machine, before its token is checked, 60 a minute for each
client address (`CF-Connecting-IP`; an IPv6 client by its /64), so wrong
tokens and unknown paths are paid for too; `REGISTRY_ADMIN_RATE_LIMITER`
counts every authenticated one on a route its token's role reaches, reads as
well as commands, 30 a minute for each admin token and route family. Every
environment gives each its own namespace id. Both are Workers Rate Limiting
bindings, and count approximately: each Cloudflare location counts on its
own, and, in the words of Cloudflare's
[Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
page (last updated Nov 12, 2026), "Counts are eventually consistent: each
check uses a local count, and updates reach other running instances in the
background." A fast burst therefore gets past a budget before the refusals
start ([API.md](./API.md#registry-v1)). A strict count would take a Durable
Object in front of every administrative request, which tokens of 32 random
bytes do not need. One invocation imports
`COMET_SYNC_MARKETS_PER_INVOCATION` markets and leaves the rest to the next
one, resuming from the checkpoints in `APP_DB`; upstream is checked for a new
commit once per `COMET_UPSTREAM_CHECK_INTERVAL_S`. The chain is read again for
the version that is on as often, by the first invocation of each such
interval — of each day (UTC), with the day every environment sets — and
within the hour for a version switched on;
`GET /registry/v1/admin/status` reports it as `chainCheck` and raises
`chain-drift` where the two differ.

An invocation whose import fails — GitHub not answering while it looks for
the commit to import, D1 not answering, or a setting the import refuses —
fails the Cron, so the Cron's metrics and past events in the dashboard show
it. The platform does not run it again: the next invocation resumes from the
checkpoints. A market whose own reads fail — its root from GitHub, or the
chain through the node provider proxy — fails only its root: the invocation
records why on the run, goes on with the next market and succeeds, and
`GET /registry/v1/admin/status` raises `sync-failing` once such failures
repeat. An invocation that finds another one importing, such as an
administrative sync, has nothing to do and succeeds too. A request to GitHub
that has not answered within 20 seconds, or a batch to the node provider
proxy within 30, is given up as a service that did not answer, so a
connection nobody answers cannot hold the import, and every sync waiting for
it, open.

The registry's numbers — `COMET_SYNC_LEASE_SECONDS`,
`COMET_SYNC_MARKETS_PER_INVOCATION`, `COMET_UPSTREAM_CHECK_INTERVAL_S`,
`REGISTRY_SNAPSHOT_CACHE_TTL_S`, `REGISTRY_STALE_FALLBACK_MAX_S` and
`COMET_REGISTRY_APPROVAL_TTL_S`, how long an approval lets its version be
switched on, a day by default and a week at most — are whole numbers, and
unset or empty is the default. A value that is not one is
never used: the import refuses to start over one of its own, a read takes
the default in its place, and `GET /registry/v1/admin/status` names it under
the alert `configuration-invalid`, as it does a `COMET_SOURCE_REPOSITORY` or
`COMET_SOURCE_REF` that names no source, and a `COMET_REGISTRY_WEBHOOK_URL`
that is not an `https` URL, or carries a username or a password, to which
nothing is announced. That one is a
secret: correct it by putting it again, as step 3 of
[Announcing changes](./REGISTRY_RUNBOOK.md#announcing-changes) does, rather
than by a deploy.

The secrets, and every other value an environment sets outside
`wrangler.toml` — the registry's among them, such as
`COMET_GITHUB_TOKEN` and `COMET_REGISTRY_WEBHOOK_URL` — are listed in
[./.dev.vars.example](./.dev.vars.example). Copy it to
`.dev.vars` for local runs. Deployed environments set them, never in
`wrangler.toml`, from `c3-api`, with the account check of
[Before you start](./REGISTRY_RUNBOOK.md#before-you-start) first:
`npx tsc -p tsconfig.scripts.json && ENVIRONMENT=<environment> node dist/scripts/environment-address.js > /dev/null && npx wrangler kv key list --binding kv_mainnet --env <environment> --remote --prefix account-check > /dev/null && npx wrangler secret put <NAME> --env <environment>`.
The admin token list, `COMET_REGISTRY_ADMIN_TOKENS`, goes in
only as step 4 of [The admin tokens](./REGISTRY_RUNBOOK.md#the-admin-tokens)
puts it, after its check. Every deployed environment sets
`COMET_GITHUB_TOKEN`: without a
token GitHub allows 60 API requests an hour per address, and a Worker shares
its address with every other Worker that leaves Cloudflare through it.

Run the worker with the scheduled-event test route and trigger the Cron
handler locally — with the node provider proxy on this machine, add
`--test-scheduled` to the command in [Getting Started](#getting-started)
instead of `npm run start:scheduled`:

```sh
npm run start:scheduled
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+*+*+*+*"
```

# Workers Plan

Stage and production run on the Workers Paid plan, and need it. An
invocation there may make 10,000 subrequests — every `fetch`, every request
through a service binding, and every KV operation and D1 statement or batch
counts — and spend 30 seconds of CPU, or 15 minutes in the hourly Cron. The
Free plan gives an invocation 50 subrequests and 10 milliseconds of CPU,
which the registry's import does not fit: an administrative sync of the
whole source makes about 230 subrequests, seven for each of its 29 markets —
its root from GitHub, three rounds of reads from the node, three D1
statements or batches — and about thirty for the run.

`wrangler.toml` sets no `[limits]`, so stage and production have the plan's
defaults: an import of the whole source, or the summary of every market — four
calls to the node provider proxy per network — stays far inside its
subrequests. The history of every market, with none of its days cached,
stays inside them as well: three calls to the proxy per market and one per
network, beside four KV operations for each day of each market — about 3,600
subrequests for the 29 markets of the source over 30 days. A `[limits]`
section changes them for one Worker, for example to a million subrequests
and 60 seconds of CPU an invocation.

A page of an account's transaction history reads at most 200 ranges of logs
across its markets, whether KV holds them or not.
`TRANSACTION_HISTORY_RANGES_PER_PAGE` lowers that for one Worker, but a page
reads one range of each group of markets it reads whatever it is set to:
markets that share a rewards contract are read together. A range costs at
most one KV read, two calls to the proxy and one KV write, and no more than
256 KiB of each answer is read, about 390 logs. No page caches a range that
ends within about 15 minutes of the head its pagination started from, the
latest block its first page read (`CONFIRMATIONS` in
`lib/symbolic/index/transaction-history-index.ts`: 75 blocks on Ethereum,
more than the 64 slots of two epochs, and 4,500 on Base), since a reorg can still
change it and KV would keep it as it was for good: every page that reads
such a range asks the proxy for it, even one the page before it loaded
ahead, and asks for it with `X-Single-Provider: true`, so that the proxy
answers it from the network's top-ranked provider, even while another stands
in as its fallback, or fails the page with `503`: the fallback, and the
provider the proxy asks a call one provider failed of, on Ethereum
QuickNode, can be on another chain near the head than the one the head
check below asks. A first page asks for the head itself so too, and every
page for the account's DeFi Saver proxies, which a first page reads at the
head. Nor does a
page cache an item in a block that near the head enriched, whose time a
reorg can change with its block: every page that answers it enriches it
anew, and asks for its block, and for the account's balances at it, so too.
Items are kept enriched under version 8 of
`enrichTransactionHistoryItem`, and none kept under an older one is read,
since those were kept however near the head their blocks were. A range the proxy answers
with `response too large`, because it holds more of the account's logs than
a provider answers at once or spans more blocks than the provider reads at
once, or whose answer is longer than 256 KiB, is read again as ten ranges a
tenth its size, and each of those that is refused too, or whose answer is
longer than 256 KiB, as ten again, down to ranges of one block (two on
Polygon); one of those refused too, or still longer than 256 KiB, fails the
page with `503` every time. Each is a range of its own: cached, unless it
ends near the head as above, counted against the budget, and kept in the cursor, so a page can stop among
them and the next goes on there. A cursor also names the block of the item it
stopped at: when the proxy refuses the range it stopped in on the next page,
as QuickNode, standing in for Alchemy, refuses a range Alchemy answered
whole, that page goes on in the finer range that holds the item. A cursor
whose item a reorg near the head has dropped from its range, or moved into a
block of another hash, which the cursor tells by the hash it keeps of its
item's block, is ended with `409 REGISTRY_VERSION_CHANGED`, once, and so is
any cursor once a reorg has replaced the head its pagination started from, even
past the range the cursor stopped in, which it tells by the hash it keeps of
that head: every page, once it has read, asks the proxy for the head's
block, past every cache and of the top-ranked provider, as it asks for what
it reads near the head, once for each network the pagination reads, even one whose
streams it has read to their first blocks, so that it answers nothing read
across a reorg that stands then, whether the reorg came before the page or
while it read. A first page read across one
answers `409` too, and the client asks for it again. A page whose proxy has
no block at the head fails with `503`, the first one too: the proxy can be
behind the node that answered the head, or a reorg can have left the chain
shorter than the head, and the client asks again. A reorg that breaks
one of a page's reads, as an item's block that no longer holds its
transaction, or one near the head whose hash is not the one the item's log
names, fails the page before it asks for the heads, with `500` or
`503`, and asked again it answers `409`, or, without a cursor, the chain as
it is now. Where the cursor keeps no hash of the head, the head is not asked
for, and where it keeps none of its item's block, that block's hash is not
compared. A stream that
takes a finer range of 80
logs or more lines up its later ranges at that level, until it takes one
with fewer; a range already started or lined up, and a page's first range,
keep their own level, so the coarser range just past a refused one can still
be asked for and refused. Nothing is lined up past a coarser range a stream
goes back up to until it is taken, so its refusal drops no range loaded
ahead; the refusal of any other range drops those loaded ahead past it,
whose blocks the stream reads again once it reaches them, as the same ranges
or, past dense finer ones, at the finer level, so a range can be asked for
more than once on a page. A range holds at most about 1.6 MB while it
loads, and a page loads at most ten ranges ahead across its streams, besides
the one each of them reads next, so a very active account's pages take less
than 128 MB of a Node heap, the memory a Worker's isolate has
(tests/e2e/transaction-history/dense-history.test.ts). A range that has
loaded holds only its items, and no longer counts among the ten. A stream
that holds an item to answer loads no range until it needs one. A refusal is
not kept: a range loaded ahead that a page does not reach is asked for again
by a later page that loads ahead past it. A page starts no range once it has
built items from 50,000 logs, about four seconds of CPU, and those it is
still loading add at most about 800 logs each: one whose ranges hold logs
that make no item it keeps stops there, empty and not `done`. An item the
page enriches costs at most a KV read and a KV write, a call for its block,
and two calls for each supply, withdrawal or absorbed debt in it. A page
enriches at most 51 items, with up to ten more in flight for each rewards
contract it reads, so it makes at most about 650 KV operations, and its
calls keep it far inside 10,000 subrequests. Cloudflare's KV limits page
allows an invocation, on either plan, "up to 1,000 operations to external
services (for example, 500 Workers KV reads and 500 R2 reads)", fewer than
the 10,000 subrequests its Workers limits page gives the Paid plan; the
budget keeps a page under the lower figure. A first page, whatever its
`limit`, reads every market whose history is quiet down to its creation
block, which costs a KV read for each range KV holds: about 130 to 145 ranges
for an account without history, with the markets served in November 2026.
With `markets[]`, a page reads only the markets read together with one it
names. Lowered below what a first page needs to reach an item, or, for an
account without history, to read its markets down to their creation blocks,
the budget leaves the page empty and not `done`, and since the ranges KV
holds count as well, first pages stay so for as long as the budget is that
low.

# The Comet Market Registry

Markets, their tokens, and their price feeds come from the registry in
`APP_DB`, not from the static constants. One activated version answers a
whole request: the router that answers it loads the version once, hands the
same catalog to every computation of that request, and reports which version
answered in `X-Registry-Version` and `X-Registry-Checksum` on the response.

A computation takes a market in one form: the Comet the catalog materialized
for it (`RegistryComet`, in
[lib/model/comet-registry.ts](./lib/model/comet-registry.ts)) — the contract
shape the static constants used, carrying the version's description of the
market. Its units, its labels, its reward feed and the price exceptions of
its network are read from that description, and every computation that
reads it, or hands its market to one that does, is typed to take nothing
else. The constants name no market of a mainnet any more, but their `Comet`
key still types a Comet read from them as `['Comet'][alias]`, and such a read
does not compile there: [the consumers test](./tests/lib/registry/consumers.test.ts)
holds one of that type to every refusal. What the compiler cannot type — a
cast, or a name computed at run time — it cannot refuse either.

What that means for the endpoints:

- a route that resolves a market — `/market/...`, `/account/.../rewards`,
  `/account/.../transaction_history` — answers `503` when no version is
  active. There is no static market list to fall back to, and serving one
  nobody reviewed would be worse than failing;
- an address the active version does not describe is not a market, and is
  refused with `400`, on any network;
- transaction history cursors carry the version they were issued against,
  the markets it reads, the block their ranges of logs are counted from,
  and the size of those ranges. A cursor stays valid across versions that
  read the same markets from the same blocks in ranges of the same size;
  one from a version that read others, or counted from another block, is
  refused with `409 REGISTRY_VERSION_CHANGED`, whatever mainnet market its
  `markets[]` names, and the client restarts pagination. So is a cursor
  issued before the registry, which carries no version, whatever it reads,
  and one that names another size of its ranges or none, names no account,
  or stops at an item without naming the item's block, whatever version
  answers it;
- routes that resolve no market — V2 and gas price — never read `APP_DB`,
  and governance reads it only to name the markets of proposal actions,
  which the static constants do not. The proposal list, and the vote
  receipts with their proposals (`with_proposal_data`), describe the
  actions of the page they answer again, with the markets of the active
  version merged in, so they read the registry once on every request that
  answers an action. The version names the markets it serves, with their
  base and reward tokens, and the disabled markets it holds without serving
  them, each by its contract name, or its label where it has none, linked
  at its address checksummed. A Comet the active version does not hold
  shows as its address. While the registry cannot be read, so does every
  market: the actions keep the description the proposal list computed,
  which names no market, or the constants' name where the list cached it
  before they stopped naming markets; the answer is given all the same. A
  governance path that names a Comet as its contract, such as
  `/governance/ethereum-mainnet/{comet}/proposals`, is refused with `400`
  `Error: Contract address not known`, as any address the constants do not
  know is.

A commit can be imported more than once — discovery tries again after an
attempt that did not import every root, each time later, and an operator can
force a new attempt. An attempt that imported every root and still failed
validation is not tried again by itself: it would fail the same way, so the
status names the commit until a person forces an attempt or the source moves
on. Once a newer attempt
of a commit succeeds — validates, or is held for review with every root
imported — the commit's older attempts still importing are closed as
`invalid`. Discovery closes any it finds left over, older than the commit's
newest successful attempt, before it decides what is held. A draft is never
closed by an attempt that has merely started, so a forced attempt that fails
leaves the draft before it open and still validatable. The reason is one
failed check, `superseded-by-newer-attempt`, added to the draft's latest
validation attempt with the replacing attempt in its details, so the draft
still reports what had failed on it before. A draft left open would otherwise
be listed as work to review and would stop discovery at it.

Only attempts of the same commit replace each other. Reviews are inherited
between attempts of one commit — a later attempt takes what earlier ones
reviewed, and a newer review of the same market wins — but not across
commits, so a draft of a commit the tracked ref has moved past is left open:
validate it to close it. What an earlier attempt hands down is what an
overlay was written for in it, which its audit events name; the rest of its
rows are copies of the version that was on when it was imported, and come
from the version on now instead, so a hotfix or a rollback activated between
two attempts is not undone by the second — except where the first was
reviewed: a document is handed down whole, with what the version on then
decided for its network or market. Nor is the rollback of an attempt
of the commit: once one has been switched off, neither it nor an attempt
before it hands anything down, because what they reviewed was switched on
with it and off again. Where the merged decisions name two default markets,
the one an attempt decided is kept and the other is merged as not the
default, and an import that would still write a second default is refused as
`OVERLAY_INVALID`, naming both.

## What a request reads

A version never changes once it exists, and only the pointer to the active
one moves. So a request reads the pointer from D1 — one statement — and
everything else from somewhere cheaper. The registry's own routes and the
market routes read it the same way:

- the isolate holds in memory the versions it has served, and the catalog it
  built from each, and reuses them for as long as the pointer names them. The
  active version has a place of its own, so reading pinned versions by id
  never pushes it out;
- the bytes of a version are cached in the `kv_registry` namespace under a key
  that names the version and its checksum, so an isolate that has never seen
  it pays a KV read rather than hydrating the snapshot out of D1. What KV
  holds is trusted only when it names the version as the version's row does —
  id, source repository and commit, checksum — and its content matches that
  checksum, and only those parts are served; anything else is refused,
  answered from D1, and written over. Market ids are the one part the
  checksum does not cover;
- an entry is written once and never expires: it is never wrong, only
  unwanted, and the hourly job removes those of versions nothing is about to
  serve — every version but the active one, the one an outage would fall back
  to, and the validated ones newer than the active one. A version switched on
  while the job runs is cached again, by the job, by the activation or by the
  first read;
- a validated candidate is cached before it is activated — by the import that
  validated it, by `POST .../validate`, and by the activation itself — so an
  activation is a pointer move and no request pays the serialization;
- `REGISTRY_SNAPSHOT_CACHE_TTL_S` is the `max-age` public reads advertise to
  browsers and proxies.

When D1 cannot be reached at all, a request is answered from the version D1
last named, for up to `REGISTRY_STALE_FALLBACK_MAX_S` after that. Such a
response carries `X-Registry-Stale` with its age in seconds and
`Cache-Control: no-store`, so nothing downstream keeps it and no client
mistakes it for the current version; the outage itself is logged as an
error, once a minute per isolate. Set the window to `0` in an environment that
would rather fail than answer from an older version. Past the window, or with
nothing cached, every route answers `503 UPSTREAM_UNAVAILABLE`. A D1 that
answers "no version is active" is an answer, not an outage: it is served as
`503 REGISTRY_NOT_ACTIVE`, never from the cache; and a D1 that answers with a
fault, such as a table a migration has not created yet, is a `500`, never
masked by the cache.

An operator changes what the API serves by importing, reviewing, validating,
approving and activating a version; see the admin routes in
[./API.md](./API.md). Each administrative token has a name and a role, and
an environment lists its tokens in the secret `COMET_REGISTRY_ADMIN_TOKENS`
([The admin tokens](./REGISTRY_RUNBOOK.md#the-admin-tokens)); without that
list, the admin API refuses every request. It takes requests over `https`
only, and refuses one sent over plain `http` before reading its token —
anywhere but at `localhost`, `127.0.0.1` and `[::1]`, where a worker run on
your own machine is reached over `http`. Every change a token makes is
recorded under its name, but for a validation, which decides nothing and
records only its checks; its role — `monitor`, `reader`, `operator` or
`admin` — bounds the routes it may call. The step-by-step procedure, with
what to expect at each step and what to do when something else happens, is
[./REGISTRY_RUNBOOK.md](./REGISTRY_RUNBOOK.md).

A version is switched on by two people: an admin approves it, and an admin
of another name activates it while the approval is in force, a day unless
`COMET_REGISTRY_APPROVAL_TTL_S` says otherwise. The approval names the
version on that its giver read the changes against and the snapshot those
changes were of, is of the change from that version to that snapshot, and
lets one activation through. A
rollback needs nobody's approval, so that undoing a bad version takes one
person, but it goes back one step only: to the version the one on replaced
when it was last activated, if that is older. Going further back takes
another rollback, and each is announced. The code holds these rules for
every move, and migrations `0011` and `0012` hold them in the database too
from an environment's first approval on.

Every activation and rollback that changes what is served is announced
once its command has answered — one whose command failed is not, even one
the database made — to the webhook `COMET_REGISTRY_WEBHOOK_URL` names — a
Slack incoming webhook for the team's channel: who switched which version
on, in place of which, who approved it, which networks and markets that
added, removed or changed, and last, why ([API.md](./API.md#registry-v1)).
So is every approval, once it is given. The message is best
effort, sent once and given up after 5 seconds, and fails no command; the
audit is the record, and a message given up is logged as
`registry notification failed`
([Announcing changes](./REGISTRY_RUNBOOK.md#announcing-changes)).

## Bringing a registry up from nothing

An import writes every market it finds. What the source and the chain state
— addresses, tokens, decimals, feeds, collateral — it reads itself; what they
cannot state — names, whether a market is served, its capabilities, the unit
its base is quoted in, its reward feed, price exceptions — is a reviewed
decision, inherited from the active version, a market's for the Comet they
were made for. A market no version has reviewed — a deployment key the source
has given another Comet among them — is written disabled, with every
capability off, and marked unreviewed: its rows exist and can be reviewed in
place, and until then it changes nothing the API serves.

The first import of an environment has nothing to inherit, so every market
arrives unreviewed. That run imports the whole source and then holds the
candidate open instead of validating it, because a version of nothing but
unreviewed markets could only end invalid.

There are ten networks and twenty-nine markets to review, and every value is
one this API acted on before the registry: the static constants named the
markets and their feeds, the branches the registry replaced decided their
capabilities, quote units and price exceptions, and the frontend lists them
under its labels.
Those decisions are checked in as the body of `PUT /versions/{id}/overlays`,
[`registry/seed/production.json`](./registry/seed/README.md), with each
market's Comet beside it in `production.comets.json`. The operator checks
that the candidate holds the seed's markets and sends the file, and nothing
runs outside the environment but the requests, which the runbook sends
behind a check of the routing, each in the same command:

```sh
# 1. import the whole source in one request. The run ends "heldForReview";
#    note the registryVersionId it answers
curl --disable -X POST .../registry/v1/admin/sync -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{}'

# 2. check that the candidate holds every market of the seed, under the Comet
#    production.comets.json names for it
curl --disable .../registry/v1/admin/versions/$VERSION/changes -H "Authorization: Bearer $TOKEN" \
  | jq -r '.markets.added[] | "\(.scope) \(.market.contracts.comet)"'

# 3. send the seed: every decision, one transaction
curl --disable -X PUT .../registry/v1/admin/versions/$VERSION/overlays \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data-binary @registry/seed/production.json

# 4. validate; one admin reads the changes and approves them, by the
#    snapshot they are of, and another activates. The first approval and
#    activation expect nothing to be on; later ones name the version that is
curl --disable -X POST .../registry/v1/admin/versions/$VERSION/validate ...
curl --disable .../registry/v1/admin/versions/$VERSION/changes ...
curl --disable -X POST .../registry/v1/admin/versions/$VERSION/approve ... \
  -H "Authorization: Bearer $APPROVER_TOKEN" \
  -d '{"reason": "read its changes", "expectedActiveVersionId": null, "expectedSnapshotChecksum": "<snapshotChecksum of the changes>"}'
curl --disable -X POST .../registry/v1/admin/versions/$VERSION/activate ... \
  -d '{"reason": "first registry version", "expectedActiveVersionId": null}'
```

An administrative sync imports up to fifty markets per request (`markets`
bounds it); the Cron keeps to `COMET_SYNC_MARKETS_PER_INVOCATION` an hour,
which is what the steady state needs. Either way each root is attempted at
most once per request, so a node provider that is briefly down costs one
attempt of each root, not all five.

[The file's README](./registry/seed/README.md) says where each kind of value
came from, and why a value departs from its rule where one does. The quote
units were read from the chain rather than the constants, which were wrong
about them in places; labels and presentation data — asset display overrides
and unwrapped collateral pairs — existed nowhere but the frontend, and were
copied once from it at a named commit. Nothing in this API reads the
presentation, but the first version already serves it, and the frontend stops
being where it is decided. The seed also turns on the transaction history of
eight markets that had none: each shares its rewards contract with a market
whose history was served, so its logs come in the same two requests per
range of blocks. How many ranges a page reads still depends on the items it
finds, which these markets add to.

Each document is complete, in the form the registry stores it, which is how
`GET …/overlay` answers. The `PUT` writes all of them or none, in one D1
transaction, after every document is parsed, every network and market it
names is found, and the chain has confirmed what only the chain can: each
creation block, by the Comet's code at that block and none at the block
before, and the scale of each feed the candidate does not know yet. A market
of the candidate the file does not describe stays switched off and
unreviewed, and is described with the market overlay route; a market of the
file the candidate does not hold refuses the whole file, which step 2 shows
first. `expectedDigests` is `null` for every document, so the file is taken
only by a candidate nobody has reviewed: sent again, or to a draft that
inherited decisions, it is refused with `409`.

A correction to the file is a pull request, which the seed's tests hold to
what the route and validation would refuse
([Changing it](./registry/seed/README.md#changing-it));
[the preflight](./REGISTRY_RUNBOOK.md#the-preflight) holds it against the
real chain before an environment depends on it. Once a version is active, the
registry is where the decisions live, and a later version inherits them: the
file is not sent again, and a decision is changed with the overlay routes.

### A market the source adds later

A new deployment in the Comet repository arrives with the next commit as one
more unreviewed market: disabled, not failing anything, while the rest of the
commit validates and can be activated as usual. A deployment on a chain no
version described yet arrives the same way, and so does its network: under
its canonical name, unreviewed, and listed by no public read while it serves
nothing. To serve it, import the commit again with the candidate held, review
the new market — and the new network with it, since validation refuses a
network nobody reviewed that serves a market — and validate:

```sh
curl --disable -X POST .../registry/v1/admin/sync ... \
  -d '{"forceNewAttempt": true, "holdForReview": true, "reason": "review the new market"}'
# a market of a chain no version described yet needs its network reviewed too
curl --disable -X PUT  .../registry/v1/admin/versions/$VERSION/networks/<chain>/overlay ...
curl --disable -X PUT  .../registry/v1/admin/versions/$VERSION/markets/<chain>/<key>/overlay ...
curl --disable -X POST .../registry/v1/admin/versions/$VERSION/validate ...
```

A new attempt at the same commit inherits what was reviewed for the attempts
before it, so a candidate that ended invalid does not mean reviewing it all
again.

# Testing

Run unit and e2e dump tests with:

```
npm test
```

Note that the node-tap test runner has been configured to run tests on the compiled js files
instead of ts files using ts-node. This creates a significant performance improvement. However,
it means that to run an individual test, one must use the path to the js file directly. Eg.

```sh
# ❌ this fails
npm test tests/lib/computations/market/historical-market-day-summaries.test.ts

# ✅ this is good
npm test dist/tests/lib/computations/market/historical-market-day-summaries.test.js
```

Tests that need real Workers bindings run the worker in workerd with local
D1, KV, and rate-limit bindings through Wrangler's test harness, applying
the migrations to fresh storage for every test. They need no Cloudflare
account or network access:

```sh
npm run test:worker
```

Node-side tests build their worker environment with
[`makeTestEnv`](./tests/util/test-env.ts). Its D1 and rate-limit bindings
throw when used, so code that needs them must be tested through the
harness.

Every test that needs neither a node provider nor the R2 dumps runs with one
command, which is what CI runs: the registry suites above, and the unit tests
of the rest of the worker.

```sh
npm run test:offline
```

[`tests/offline.sh`](./tests/offline.sh) names each test it leaves out by
its file, and says why. A new test runs there, in whichever directory it
lives, unless it is added to that list as one that needs either.

## How to Update E2E test dumps

The E2E tests have been configured with dumps in order to significantly cut down on requests to
node providers. There are two types of dump files which are used in tests

1. Cache seed dumps
2. Result dumps

Tests use the cache seed dumps are used to populate the in memory cache, thus bypassing any requests
to node providers. When computations are run, they hit the cache directly and the result of the computations / handlers
are written to result dump files. The test then compares the result of the result of the computation
with the result dump file.

Using this approach is great, however it means that there is a bit more work needed when updating tests
since the dumps will go out of sync. To update the dumps, one may follow these steps:

```sh
# Allow fetch passthrough to hit node providers and regenerate the result dump file
# NOTE: it is necessary to sync the dumps first with ./tests/dumps/sync.sh
TEST_FLAGS_ALLOW_FETCH_PASSTHROUGH=true TEST_FLAGS_REGENERATE_DUMP=true npm test <path to test file>

# Regenerate the cache seed for the test
TEST_FLAGS_REGENERATE_CACHE_SEED=true npm test <path to test file>
```

Every branch reads the dumps from the same place in R2. Two tests pin the
SHA-256 of their expectation in `EXPECTATION_SHA256`, and their dumps are
named by it: the all-networks historical summary
([`historical-summary.test.ts`](./tests/e2e/market/all-networks/all-contracts/historical-summary.test.ts))
and the historical market day summaries
([`historical-market-day-summaries.test.ts`](./tests/lib/computations/market/historical-market-day-summaries.test.ts)).
Regenerating them writes new files, named by the new hash, and the test
prints the hash; pin it in the test, run the test again without the flags,
upload the files with the sync script below, and commit the pin. A dump that
changed in R2 without its pin fails the test instead of being compared
against, and a branch that regenerates these dumps never replaces the ones
another branch pins. The other tests' dumps are not pinned: each is one file
for every branch, and regenerating it replaces it for all of them, so a test
is pinned this way before a change to its output is recorded.

A regeneration reads the chain without a cache seed, which takes minutes, so
it needs a longer timeout than tap's default of 30 seconds. Name the tests
whose dumps you regenerate:

```sh
npm run build
TEST_FLAGS_ALLOW_FETCH_PASSTHROUGH=true TEST_FLAGS_REGENERATE_DUMP=true TEST_FLAGS_REGENERATE_CACHE_SEED=true \
  npx tap --disable-coverage --timeout=900 \
  dist/tests/e2e/market/all-networks/all-contracts/historical-summary.test.js \
  dist/tests/lib/computations/market/historical-market-day-summaries.test.js
```

At this point, you should now have some updated dump files. Due to the large size of these files, we don't
store them in git. Instead, they are stored in a cloudflare R2 bucket. To update the files in the bucket, we
have a script that does a bidirectional sync with `rclone`. First install `rclone`

```sh
brew install rclone # May need to install it from somewhere else depending on your OS
```

You will then need to add a configuration file for `rclone` to access cloudflare

```sh
# ~/.config/rclone/rclone.conf

[{your.r2.domain}]
type = s3
provider = Other
env_auth = true
# R2 credentials
access_key_id = 🤐
secret_access_key = 🤐

endpoint = https://<r2-id>.r2.cloudflarestorage.com
```

After setting that up, you can now run the sync script. This will update the files in the r2 bucket.

```sh
./tests/dumps/sync.sh
```

# Error Monitoring

The worker reports errors and traces to the Sentry project
[`webb3-c3-api-server`](https://compound-foundation.sentry.io/projects/webb3-c3-api-server/).
`SENTRY_DSN` in `wrangler.toml` turns reporting on for `stage` and
`production`; local development reports nothing. To try Sentry locally, put
`SENTRY_DSN` in `.dev.vars`, and every trace is sampled.
[`lib/sentry.ts`](./lib/sentry.ts) holds the SDK options. Deployed, it samples
10% of traces. It leaves out client IP addresses, cookies, HTTP bodies, console
output and every request header except `user-agent`, `content-type` and
`origin`. It replaces the node-proxy, Tally and Blocknative keys, and the
registry's GitHub token and webhook URL, with `[Filtered]` in everything it
sends. Only requests to the node-provider proxy
carry Sentry trace headers, so traces continue into the proxy. In `stage` and
`production` those requests go through a service binding, and
[`lib/request-counting-fetch.ts`](./lib/request-counting-fetch.ts) adds the
headers there.

`npm run deploy:stage` and `npm run deploy:production` deploy through
[`../scripts/deploy-with-sentry.sh`](../scripts/deploy-with-sentry.sh), which
tags the release with the git commit and uploads source maps so stack traces
show the TypeScript source. The script reads the Sentry auth token from
1Password (`op://Engineering/sentry-deployments-auth-token/credential`) with the
[1Password CLI](https://developer.1password.com/docs/cli/get-started/), so sign
in with `op signin` first. Set `SENTRY_AUTH_TOKEN` instead to skip 1Password,
or `SENTRY_AUTH_TOKEN_OP_REF` to read another item. Never commit the token.

The Sentry token only uploads releases and source maps; it cannot deploy.
`wrangler deploy` still needs your own Cloudflare access to the worker, through
`wrangler login` or `CLOUDFLARE_API_TOKEN`. Access to the 1Password vault alone
is not enough to deploy.

# Network Compatibility

The API should support any EVM-compatible networks where Comet is
deployed. It serves the mainnets the registry imports from Compound's
source — Ethereum, Polygon, Arbitrum, Optimism, Base, Scroll, Mantle, Linea,
Unichain and Ronin (`src/registry/source/roots.ts`).

Testnets are not served: the registry does not import them, so no market of
one can be resolved. A request that names one — a testnet network of a
market route, `testnets=include`, or a testnet market in the transaction
history — is answered `400` with the code `TESTNET_NOT_SERVED`
([API.md](./API.md#the-market-registry)). Which networks are testnets is what
`lib/well-known/networks` defines.

## Adding a New Network

Adding support for a new network requires configuring the API with a
network description, a list of required contracts, and some node
endpoint(s) that support the new network.

NOTE that the node endpoint for the network _must_ support all of the
`eth_*` JSON-RPCs corresponding with the computations defined in
`lib/computations/evm`. For example, `lib/computations/evm/eth-call.ts`
requires `eth_call` support; `lib/computations/evm/eth-get-logs.ts`
requires `eth_getLogs` support, with block ranges of any size; a range
whose logs do not fit a single answer, or that spans more blocks than the
provider reads at once, which the node provider proxy answers with
`response too large` when it knows the provider's refusal
(`isRefusalForSize` in `node-provider-proxy/src/handler.ts`), is read again
in finer ranges by the transaction history, and fails the other routes that
read logs; and so on.

1. Adding a network description

In `./lib/eth-constants.ts` there is a `Networks` constant. Networks are
described by:

- `chainId`, numeric unambiguous EIP-155 identifier
- `chain`, the common name of the chain to which the network belongs
- `network`, the specific name of the network on that chain corresponding
  to the `chainId`.

For example: `{ chainId: 137, chain: 'polygon', network: 'mainnet' }`.

2. Adding node endpoints

In `./lib/eth-constants.ts` there is a `NodeEndpoints` constant map.
Networks are mapped by name to the node endpoints which are available to
the API that support the network.

If multiple available endpoints support the new network, enumerate as many
as desired, and order them by preference. Earlier-ranked node endpoints
will generally be used over later-ranked ones for a given network.

For example:

```
const NodeEndpoints: { [name in NetworkName]: string[] } = {
  // ...
  'ethereum-goerli': [
    'https://goerli.infura.io/v3/<infura_secret>',
  ],
  // ...
};
```

3. Add some block time estimates and well-known timestamps

In some areas of the API, an estimate of the number of seconds it takes to
confirm a block is used to extrapolate timestamps. Two configuration maps
enable this:

- `estimatedAverageBlockTimeStepChanges`: NetworkName -> ordered pairs of [ block, blockTime ]
- `wellKnownTimestampSnapshots`: NetworkName -> ordered pairs of [ block, timestamp ]

Adding more and more accurate steps to the
`estimatedAverageBlockTimeStepChanges` map may significantly affect the
overall accuracy of estimated timestamps for that network. Grossly
inaccurate estimates can result in the API computing answers affected by
time skew, which can present as user-facing bugs in some circumstances.

You should add test-cases to `./tests/lib/timestamp-estimate.test.ts` for
your new network to ensure that estimations don't error too widely.

The historical market summary does not rely on them: it finds the first
block of each UTC day from the blocks' own timestamps
(`lib/computations/market/day-opening-block.ts`), and takes the estimate only
as its first guess.

The accuracy of `Eth.estimateBlockTimestampRelative(..)` should not error
more than 1hr (3,600s) for a new network when performing estimates
relative to the 'latest' block

The epsilon accuracy of `Eth.estimateBlockTimestamp(..)` is configurable
per-network, but in general should not exceed ~3hrs (10,800s).

4. Add well-known contracts

Under `lib/well-known/contracts` each network has a module where the
well-known contracts on that network are described.

Markets do not belong there any more. Comet deployments, their base,
collateral and reward tokens, and their price feeds come from the Comet
registry: add the network to the allowlist in
`src/registry/source/roots.ts`, import it, review its overlay, validate the
version, have it approved, and activate it. Nothing about a new market
requires a Worker release.

What a new network still needs here is everything the registry does not
describe: the governance contracts, a `BridgeReceiver` corollary where
governance is bridged, and any V2 or tooling contracts the API names.

See `lib/well-known/contracts/polygon-mainnet.ts` for an example.

Depending on how governance is implemented for a network, you may also
require a corollary to the `BridgeReceiver` contract, in order to
properly format proposal actions for governance.

5. If necessary: update `describeContractCallForHumans(...)`

In `lib/well-known/contracts/utils.ts`, there is a large function defined
called `describeContractCallForHumans`. This is responsible for properly
formatting proposal actions for governance endpoints by filtering on
function names, payloads, networks addressed, etc. to construct speficic
case-by-case human-readable descriptions of the actions taken by a
proposal.

If you are adding a new network with bridged governance from Ethereum
mainnet, proposals targeting that network will not have human-readable
actions on the proposal overview page of the governance site unless you
update this function appropriately.

Search for references to `'PolygonBridge'` and `'sendMessageToChild'` to
identify areas of this function related to formatting proposals across
chains between Ethereum and Polygon. Each cross-chain network can require
its own custom logic, but this can at least provide a starting point for
reference.

If you are adding a new network on an existing already-configured chain,
like 'ethereum' or 'polygon', you can likely skip this step. However, if
this network belongs to a new chain, step 5. will be very important to
ensuring that the proposal to activate the new market is readable and
accessible for the community to review.

6. Handle new network for cross-chain proposals

In `lib/well-known/contracts/utils.ts`, there is a function called
`getNetworkIfCrossChain` that needs to be modified to recognize the
new network for cross-chain proposals targetting the network.

In `src/governance-handlers/proposals.ts`, there is a function called
`hydrateCrossChainProposalsWithMoreStates` that also needs to be modified
to support the new network.

# Request Routing

The server accepts requests at the Cloudflare worker
[entrypoint](./entrypoint.ts), which decides by the path, and nowhere else,
which of two routers answers a request:

- everything under `/registry/v1` goes to the
  [registry router](./src/registry/router.ts): the registry's public reads
  and its administrative routes, with their preflights, their errors and
  their CORS headers;
- every other path goes to the legacy [router](./src/router.ts) and its
  handlers: the market routes in [./src/market.ts](./src/market.ts), and the
  governance, account, transaction history and V2 routes in their
  directories under `./src`. The entrypoint answers their preflight itself,
  and adds their CORS headers.

A router either fails the request (typically with a 4xx error because the URI
path is malformed), or passes it to a handler, which invokes the symbolic
computation engine to produce a response. The entrypoint adds the security
headers to every response, and what each kind of route answers a browser
with is in [./src/http/cors.ts](./src/http/cors.ts).

Basically:
`curl /example -> entrypoint -> router -> handler -> Response`.

# Symbolic Computations

The v3-api is written on top of a symbolic computation evaluator. The
evaluator replaces symbols in an expression with values until the
computation is complete.

In this case, the symbols are the names of computations. This is like
dependency injection: rather than invoking a function like:

```ts
utilization({ blockNumber: 123 });
```

You can reference the utilization at block 123 symbolically:

```ts
pull({ utilization: { blockNumber: 123 } });
```

A 'pull' is a special type of expression that symbolizes looking up the
results of referenced computations. The symbolic computation evaluator
knows how to interpret a `pull`, and so to evaluate this expression it
looks up the utilization at block 123.

Since we aren't invoking the utilization function directly, the evaluator
gets to decide:

- _how_ to pull the utilization at block 123, and
- _when_ to pull the utilization at block 123.

For our purposes, the evaluator can decide to read the utilization at
block 123 out of a cache, for example. The evaluator could also:

- defer and batch together computations that do I/O, like JSON-RPCs
- unroll recursive computations up to a recursion depth limit
- identify independent computations that can be performed in parallel
- anticipate resource exhaustion, like exceeding the subrequest limit.

Expressions containing symbols are called "reducible expressions," or
"redexes." `pull({ utilization: { blockNumber: 123 } })` uses the `pull`
redex, which is actually shorthand for a special kind of `pipe` redex.
Every redex can be rewritten as one of the two generalized redex types:

- `pipe` redexes, which are functions of symbols; and
- `join` redexes, which are functions of other redexes.

A `pipe` looks up some symbols by name in a given context and computes
something out of the results. So, for example:

```ts
pipe([{ ethGetBlock: { blockReference: "latest" } }, ({ ethGetBlock: block }) => block.timestamp]);
```

The above `pipe` gets the `'latest'` block and extracts its timestamp.
`ethGetBlock` is the symbol to look up, `{ blockReference: 'latest' }` is
the context, and the function is the expression that uses the symbol to
compute something (in this case, the timestamp). The first item in the
tuple, the map of symbols and contexts, is also called a "lookup". The
second item is just called the "pipe function".

Remembering our example, we mentioned that `pull` is shorthand for a kind
of `pipe`: specifically, a `pull` is a `pipe` where the "pipe function" is
a no-op: it just returns values for symbols in the "lookup."

A `join`, on the other hand, is recursive: it reduces an array of other
redexes and computes something out of the results. So, for example:

```ts
const blockTimestamp = (blockReference: Eth.BlockReference) =>
  pipe([{ ethGetBlock: { blockReference } }, ({ ethGetBlock: block }) => block.timestamp]);

join([
  [
    blockTimestamp({ blockReference: 10000 }),
    blockTimestamp({ blockReference: 20000 }),
    blockTimestamp({ blockReference: 30000 })
  ],
  ([t1, t2, t3]) => (t2 - t1 + (t3 - t2)) / 20000
]);
```

The above `join` computes the average time between blocks for blocks
10,000 through 30,000 sampling one block every 10,000 blocks. The first
item of the tuple is the "redexes" or the "map", and the second item of
the tuple is the "join function" or the "reduce".

You can also think of redex as a recursive type, where `pipe`s are the
base-case and `join`s are the recursive case. Every `join` eventually ends
in a series of `pipe`s.

In addition to `pull`, there are many other shorthand redexes for common
types of `pipe` and `join`. Notably:

- `pull` is a `pipe` that returns the result of the lookup unchanged
- `split` is a `join` that returns the results of its redexes unchanged
- `value` is a `pipe` with an empty lookup that just returns a value
- `pull1` is a `pull` that looks up only one symbol and unwraps it
- `pipe1` is a `pipe` that looks up only one symbol and unwraps it

An example for each expression:

```ts
pull({ ethGetBlock: { blockReference: "latest" } });
// reduces to `{ ethGetBlock: <latest block> }`

pull1({ ethGetBlock: { blockReference: "latest" } });
// reduces to <latest block> (unwrapped from `{ ethGetBlock: ... }`)

pipe1([{ ethGetBlock: { blockReference: "latest" } }, (latestBlock) => latestBlock.timestamp]);
// note that with pipe1, you don't need to unwrap the result of the lookup

split([pull1({ ethGetBlock: { blockReference: 0 } }), pull1({ ethGetBlock: { blockReference: "latest" } })]);
// reduces to [ <block 0>, <latest block> ]

value(5);
// reduces to 5
// equivalent to pipe([ {}, ({}) => 5 ])
```

In all the above examples, we have omitted a key detail: reducible
expressions are constrained so that they can only reference symbols that
are in "scope". So the general type looks less like (pseudocode):

```ts
// pipe-type: [ Lookup, (results: any) => Return | Redex<Return> ]
// join-type: [ Redex<Return>[], (results: any[]) => Return | Redex<Return> ]
type Redex<Return> = [Lookup | Redex<Return>[], (results: any) => Return | Redex<Return>];
```

and more like (pseudocode):

```ts
// pipe-type: [ Lookup<Scope>, (results: any) => Return | Redex<Scope, Return> ]
// join-type: [ Redex<Scope, Return>[], (results: any[]) => Return | Redex<Scope, Return> ]
type Redex<Scope, Return> = [Lookup<Scope> | Redex<Scope, Return>[], (results: any) => Return | Redex<Scope, Return>];
```

The `Scope` type is a union of the `Compute.Spec`s upon which the
expression may depend. A `Compute.Spec` specifies a computation as the
following:

```ts
type SpecLike = {
  name: string; // e.g. 'utilization'
  depends: Spec[]; // e.g. [ EthCall ]
  expects: Key.ProducesKey; // string|number|boolean|Array<...>|...
  returns: Json.Representable; // Json values and implementors of toJSON()
};
```

Every computation has a `Spec` which "narrows" or "extends" the generic
type `SpecLike` above. So in practice, an exact spec type for the
utilization computation might look like:

```ts
type Utilization = {
  name: "utilization";
  depends: [EthCall];
  returns: BigNumber;
  expects: {
    network: "ethereum-mainnet" | "ethereum-goerli";
    blockNumber: number;
    contract: {
      address: `0x${string}`;
      creationBlock: number;
    };
  };
};
```

Taking note of the base type, we see that each value satisfies the value
from the base type but is more specific: the `name` field is a `string`
literal type; the `depends` array references the `Spec`s of other
computations that will be in `Scope` for any reducible expressions used by
the computation; and the `returns` type must be either a primitive JSON
value or otherwise `JSON.stringify`able. The `expects` type has to satisfy
`ProducesKey`, which is similar to `Json.Representable` but instead of a
type that `ProducesKey` producing JSON it produces a string key. Every
computation implements a `key(...): string` function that must produce a
uniquely-identifiable key for the computation; this is used to create
human-readable cache keys for invocations of the computation.

Going back to redex `Scope`s, if we consider the scope for our original
example it would need to be written:

```ts
pull<Utilization>({ utilization: { blockNumber: 123, ... } })
```

You may already be thinking "writing out the `Scope` for every redex is a
lot of boilerplate." Yes! But in practice, you never need to specify the
`Scope` of a redex during its construction because the `Scope` has already
been provided by use of a `Functor`.

A `Functor` is a concept borrowed from OCaml, where it is used to
instantiate abstract modules for a type. This is similar to instantiating
a class with values passed into its constructor, but more general: since
you're instantiating a type, you still have to implement the _module_
returned by the `Functor` for that type. It's more similar to implementing
a generic abstract class.

For example, we can use a `Functor` to generate redex factory functions:

```ts
function RedexFunctor<Scope>() {
  return {
    pull(lookup: Lookup<Scope>) { ... },
    // ...
  };
}

const { pull } = RedexFunctor<EthGetBlock | Utilization>();

// now this type-checks:
pipe1([
  { ethGetBlock: { blockReference: 'latest' } },
  latest => pull1({ utilization: { blocNumber: latest.number } })
]);

// but this still does not:
pull({ somethingElse: { what: 'even is this' } });
```

This way it's not necessary to write code by constantly passing in the
same generics. So you should never need to write:

```ts
pull<EthGetBlock>({ ethGetBlock: { blockReference: "latest" } });
```

which would indeed be pretty tedious.

We can not only use `Functor`s to instantiate redex factories, but also to
implement computation `Spec`s:

```ts
// Compute.Spec is a constructor for SpecLike types
// NOTE that we do not provide a `depends`, it defaults to empty: []
type A = Compute.Spec<{
  name: "a";
  expects: number;
  returns: string;
}>;

const a = Compute.Functor<A>().implement({
  // No need to annotate types here, we passed in `A` to the `Functor`
  // So `num` is type `A['expects']` or `number`...
  // ... and the return type must be `A['returns']` or `string`.
  compute(num) {
    return num.toString();
  }
});
```

Depending on the type of computation, a `Functor` implementation may
require methods other than `compute`. The `AbiFunction` computation
`Functor` is implemented with a `signature` and a `parser`. For example,
we can look at `./lib/computations/comet/get-price.ts`:

```ts
import { BigFixnum } from "../../bigfixnum.js";
import * as Eth from "../../eth-constants.js";
import * as AbiFunction from "../abi-function.js";

type GetPrice = AbiFunction.Spec<{
  name: "getPrice";
  expects: { priceFeed: Eth.Address };
  returns: BigFixnum;
}>;

const { implement } = AbiFunction.Functor<GetPrice>();
const getPrice = implement({
  signature: `function getPrice(address) view returns (uint256)`,
  parameters: ({ priceFeed }) => [priceFeed],
  parser: ([u256]) => BigFixnum.from({ decimals: 8, value: u256 })
});

export { GetPrice, getPrice };
```

An `AbiFunction` computation is not implemented by writing a `compute`
method, but by providing:

1. An ABI signature, like `function getPrice(address) returns (uint256)`
2. A transformation from context to function parameters
3. A parser from the raw ABI response into the desired return type
4. Optionally, what a revert of the call answers (`reverted`). Without it a
   revert fails the computation, as any other error of the call does; the
   real `getPrice` answers one, to report a price feed Chainlink retired
   instead of failing every summary that reads it

Behind the scenes, a `compute` function is generated for you that uses the
implemented methods to abstract away the boilerplate involved in invoking
an ABI function -- which includes encoding the input parameters, decoding
the result, and constructing and performing a JSON-RPC call to an Ethereum
node provider.

Thanks to the `AbiFunction.Functor`, we don't have to provide type
annotations anywhere in our implementation logic -- they were already
provided when we instantiated the module and before we implemented it.

Now in order to actually run these computations, we need an `Evaluator`.
Like a redex, an `Evaluator` has a scope that describes which computations
it is capable of computing:

```ts
const abcEvaluator = Evaluator<A|B|C>({ a, b, c });
const getPriceEvaluator = Evaluator<GetPrice>({ getPrice });

abcEvaluator.evaluate(abcEvaluator.pull1({ a: 5 }));
TBD TBD TBD
```
