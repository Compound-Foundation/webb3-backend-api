# Infura Worker

CloudFlare worker to proxy JSON-RPC requests needed for the v3 App.

## Important Notes
- A batch of JSON-RPC calls goes to the provider in pieces of at most 100 calls, and a batch of one call as that call alone. When the provider fails some pieces and answers the others, and `retryIndividualFailedRpcs` or `retryWithActiveFallback` is on, the answers are kept and only the calls of the failed pieces are asked of the next provider. With both settings off, on a network with no other provider, or when the next provider fails those calls too, the batch is answered `503` with `Retry-After`, as a request that fails whole is.
- With `reportResponseTooLarge` on, an `eth_getLogs` a provider refuses because its logs do not fit one answer, or because its range spans more blocks than the provider reads at once — Alchemy's "Log response size exceeded", Infura's "query returned more than 10000 results", QuickNode's "limited to a 10,000 blocks range" — is answered with the proxy's own error, `{ "code": -32005, "message": "response too large" }`, whatever `maskUpstreamErrors` says, and is not asked of the next provider: the client reads the range in parts instead. Such a refusal is not answered so when it answers a call the proxy asks again of the next provider, one by one, after the first provider failed it for another reason, such as a rate limit (`retryIndividualFailedRpcs`): that call is masked as before, since its parts would go to the first provider again. For c3-api's reads, QuickNode's refusals are answered so while it is Ethereum's active fallback. Every other error is retried and masked as the other settings say. Of the deployed proxies only `production-v3-api`, which c3-api reads the chain through, turns it on, and so does the local default, for a local c3-api. c3-api's transaction history reads such a range again in finer ranges, as it does any answer longer than 256 KiB, and its other routes fail with 503 on it. Without this report a range over the provider's cap fails, so this proxy is deployed before a c3-api that needs it.
- A request with the header `X-Single-Provider: true` is answered by the network's top-ranked provider, or not at all: it does not follow the active fallback, and none of its calls is asked of another provider, whatever `retryIndividualFailedRpcs` and `retryWithActiveFallback` say, since another provider's chain can differ from that one's near the head. A call the provider fails is answered with its error, masked as `maskUpstreamErrors` says, and a request it fails whole, or in part, with `503` and `Retry-After`; the fallback such a failure activates takes the next requests that do not ask so. c3-api's transaction history asks so for what it reads at and near the head: the head itself and the account's DeFi Saver proxies, the ranges near the head and the blocks and balances of the items near it, and the head it checks them against. So while the top-ranked provider is down, a history page that reads the network fails with `503`.
- When inspecting an RPC request, we currently only filter on the first element, if `params` is an array.

## Getting Started

First, install dependencies with Node.js 22 or newer:

```sh
npm install
```

## Configuration

The provider keys are secrets, and never go into `wrangler.toml`: its `[vars]` keep a placeholder for each (`ALCHEMY_XXX`, `QUICK_NODE_XXX`), and a key left at its placeholder fails its network.

- Locally, they go in `.dev.vars` next to `wrangler.toml`, which git ignores: copy `.dev.vars.example` to `.dev.vars` and set one `NAME=value` per line. `npm start` reads it, and a value there takes the place of the placeholder of the same name.
- A deployed worker takes each as a secret: `npx wrangler secret put <NAME> --env <environment>`.

The keys, as `src/providers.ts` reads them:

- `alchemyEthMainnet`, `alchemyArbMainnet`, `alchemyPolygonMainnet`, `alchemyBaseMainnet`, `alchemyScrollMainnet`, `alchemyOptMainnet`, `alchemyMantleMainnet`, `alchemyLineaMainnet`, `alchemyUnichainMainnet` and `alchemyRoninMainnet` - the Alchemy key of each network. Alchemy serves every network, and the testnet names are served from `alchemyEthMainnet`.
- `quicknodeEthMainnet` and `quicknodeEthMainnetSubdomain` - the QuickNode key, and the subdomain of the endpoint it belongs to, for Ethereum mainnet alone: the provider it falls back to when Alchemy fails.

Every provider secret named in `src/providers.ts` must be set. Without one, every request is answered `500 unexpected error`, and the worker's log names the missing secret.

Two more settings restrict who may use the proxy:

- `allowedAppKey` - Optional application key for the proxy to check for on all proxied requests. The proxy has the url format of `http://hostname/{network}/{optional_appkey}`; an empty key accepts any.
- `allowedHosts` - Optional hostnames array to check for on all proxied requests. Can be used to aid in checking the origination of a proxy request comes from a known source.

`allowedHosts` and `[vars.settings]` are not secrets, and stay in `wrangler.toml`: `.dev.vars` holds strings only.


## Error Monitoring

The proxy reports errors and traces to the Sentry project
[`webb3-node-provider-proxy-server`](https://compound-foundation.sentry.io/projects/webb3-node-provider-proxy-server/).
`SENTRY_DSN` and `SENTRY_ENVIRONMENT` in `wrangler.toml` turn reporting on for
`production-v3-app` and `production-v3-api`; local development and the retired
`production-v2` report nothing. To try Sentry locally, put `SENTRY_DSN` in
`.dev.vars`, and every trace is sampled. [`src/sentry.ts`](./src/sentry.ts)
holds the SDK options. Deployed, it samples 10% of traces. It leaves out client
IP addresses, cookies, HTTP bodies, console output and every request header
except `user-agent`, `content-type` and `origin`. It replaces the app key and
every provider secret with `[Filtered]` in everything it sends. Requests to node
providers carry no Sentry trace headers.

`npm run deploy:production-v3-app` and `npm run deploy:production-v3-api` deploy
through [`../scripts/deploy-with-sentry.sh`](../scripts/deploy-with-sentry.sh),
which tags the release with the git commit and uploads source maps so stack
traces show the TypeScript source. The script reads the Sentry auth token from
1Password (`op://Engineering/sentry-deployments-auth-token/credential`) with the
[1Password CLI](https://developer.1password.com/docs/cli/get-started/), so sign
in with `op signin` first. Set `SENTRY_AUTH_TOKEN` instead to skip 1Password, or
`SENTRY_AUTH_TOKEN_OP_REF` to read another item. Never commit the token.

The Sentry token only uploads releases and source maps; it cannot deploy.
`wrangler deploy` still needs your own Cloudflare access to the worker, through
`wrangler login` or `CLOUDFLARE_API_TOKEN`. Access to the 1Password vault alone
is not enough to deploy.

## Running Locally

To start a local server for the Web3 Worker, run:

```
npm start
```

A local run of c3-api reads the chain through this one, bound by the name of
its default environment, `node-provider-proxy-local` (c3-api's README,
Getting Started). Beside it, start the proxy on a port of its own, since
c3-api takes 8787:

```
npm start -- --port 8788
```

## Testing

To test the Web3 Worker, run:

```sh
npm test
```

The tests run on the compiled output, so build first; `npm run build` builds and then runs them. CI builds and tests the proxy on every push that changes it, the shared libraries under `c3-api/lib`, the fetch mock its tests use, or what those compile with: `c3-api/tsconfig.json` and the shim under `c3-api/shim`.
