# Infura Worker

CloudFlare worker to proxy JSON-RPC requests needed for the v3 App.

## Important Notes
- A batch of JSON-RPC calls goes to the provider in pieces of at most 100 calls, and a batch of one call as that call alone. When the provider fails some pieces and answers the others, and `retryIndividualFailedRpcs` or `retryWithActiveFallback` is on, the answers are kept and only the calls of the failed pieces are asked of the next provider. With both settings off, on a network with no other provider, or when the next provider fails those calls too, the batch is answered `503` with `Retry-After`, as a request that fails whole is.
- When a provider fails a request and `pinActiveFallback` is on (the default), the next-ranked provider is pinned as the network's active fallback (KV key `provider:<app>:<network>:active-fallback`) for `defaultFallbackExpirationTtlSeconds`. `production-v3-api` turns it off because QuickNode cannot serve c3-api's workloads: each request starts at the top-ranked provider, and the retry settings still ask the fallback within the request. An `active-fallback` key an operator writes is read either way.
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

## Logs

`production-v3-api` has Workers Logs on, so its console output can be queried in the Cloudflare dashboard. Each failed upstream call is one entry with `message: "upstream request failed"` and its provider, network, attempt (`primary`, `fallback-retry-all` or `fallback-retry-failed`), call counts, latency, the provider's HTTP status and `Retry-After`, and the error text.

Log text is redacted as Sentry events are: every non-`SENTRY_*` string binding of 8 characters or more becomes `[Filtered]`, and endpoint URIs are never logged. A path's app key is redacted at any length and logged as `[app-key]` where the app is named.

Invocation logs are on, so each request's status, duration and URL (and with it the network) is recorded. The runtime cannot redact the request URL, which is safe here only because `production-v3-api` has no public route (callers reach it through a service binding) and no `allowedAppKey`, so no caller sends an app key in the path. Any environment that accepts path app keys must set `invocation_logs = false` under `[env.<name>.observability.logs]`.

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
