/*
 * these are all local packages, which are not published anywhere.
 */
import * as jsonRpc      from 'json-rpc';
import * as Fallible     from 'fallible';
import * as KnownNetwork from '@compound-finance/well-known-networks';

import type {
  Endpoints,
  ProviderEndpoint,
} from '@compound-finance/well-known-node-providers';

import type { Settings } from './settings.js';

/*
 * The most calls one upstream batch carries. Alchemy accepts up to 1000 and
 * recommends staying under 50; the registry import bounds its own batches at
 * the same 100 (c3-api/src/registry/enrichment.ts).
 */
const MAX_CALLS_PER_BATCH = 100;

/*
 * A batch an endpoint answered in part: the responses of the pieces it
 * answered, and the calls of the pieces it failed.
 */
class PartlyAnswered extends Error {
  constructor(
    readonly answered:   jsonRpc.Response[],
    readonly unanswered: jsonRpc.Request[],
    reason: unknown,
  ) {
    super(`${unanswered.length} calls were not answered: ${(reason as Error).message}`, { cause: reason });
  }
}

interface HandlerContext {
  kv:        KVNamespace,
  settings:  Settings,
  endpoints: Endpoints,
  allowedAppKey: string,
  allowedHosts: string[],
  // deferred asynchronous activity that we don't want to wait on
  defer: (_: Promise<any>) => void,
  // replaces every secret in text bound for the log (Workers Logs keeps it)
  redact: (text: string) => string,
}

// the selected endpoint, or the fallback retrying the whole request or its failed calls
type UpstreamAttempt = 'primary' | 'fallback-retry-all' | 'fallback-retry-failed';

/*
 * Validate and route EVM-compatible JSON-RPC requests to any supported
 * network to an appropriate node provider.
 */
export async function handleRequest(
  request: Request,
  context: HandlerContext,
): Promise<Response> {
  const { kv, settings, endpoints, allowedAppKey, allowedHosts } = context;

  // requests to EVM-compatible JSON-RPC nodes must be POST requests.
  if (request.method !== 'POST') { // 405: Method Not Allowed
    return new Response(`unexpected request`, { status: 405 });
  }

  /*
   * The node endpoint proxy supports requests like:
   *    {worker_host}/ethereum-mainnet[/{key}]
   *
   * where the path must have exactly 1-2 segments, and the first segment
   * must name a network in @compound-finance/well-known-networks.
   */
  const pathSegments = pathSegmentsOf(request);
  if (pathSegments.length > 2) { // 400: Bad Request
    return new Response(`unexpected request`, { status: 400 });
  }

  /*
   * extract the network and validate that it is a well-known network.
   */
  const name    = KnownNetwork.canonicalizeAlias(pathSegments[0]);
  const network = KnownNetwork.lookup({ name });
  if (Fallible.isFailure(network)) { // 404: Not Found
    return new Response(`unrecognized network`, { status: 404 });
  }

  /*
   * extract the application key and validate that it is well-formed.
   *
   * application keys are at least 20 characters long or more and may contain
   * letters, numbers, dashes, and underscores.
   *
   * so as not to leak information about which keys are valid, invalid
   * keys receive a 401: Not Authorized response, the same as if an
   * application key was used without proper authentication credentials.
   */
  let app = pathSegments[1];
  if(allowedAppKey && allowedAppKey.length > 0) {
    if (!app || app.length < 20) {
      return new Response(`key not authorized`, { status: 401 });
    }
    if (app !== allowedAppKey) {
      // 401: unauthorized
      return new Response(`key not authorized`, { status: 401 });
    }
  }

  /*
   * Check if there are only a specific set of allowed hosts
   * that are valid for this proxy and reject all others.
   */
  const requestOrigin = request.headers.get('origin') || '';
  if (allowedHosts.length > 0) {
    if (requestOrigin === '') {
      return new Response(`key not authorized`, { status: 401 });
    }
    const requestOriginUrl = (new URL(requestOrigin));
    const requestDomain = requestOriginUrl.hostname.replace('www.','');
    if (!allowedHosts.includes(requestDomain)) {
      return new Response(`host not authorized`, { status: 401 });
    }
  }

  /*
   * if there was no application key, resort to the 'default' app.
   */
  app ??= 'default';

  /*
   * given a valid network, look up its available endpoints.
   */
  const canonicalName      = KnownNetwork.canonicalNameOf(network);
  const availableEndpoints = endpoints[canonicalName];

  /*
   * Parse, validate, and normalize JSON RPC data from the request body.
   */
  let jsonRpcRequestBody: jsonRpc.Request | jsonRpc.Request[]; try {
    // TODO(jordan): maybe don't swallow the internal error?
    jsonRpcRequestBody = await jsonRpc.expectRequest(request);
  } catch { // 400: Bad Request
    return new Response(`invalid JSON-RPC payload`, { status: 400 });
  }

  // Normalize a single raw RPC into a single-item array of RPCs.
  const rawRpcs = (
    jsonRpcRequestBody instanceof Array
      ?   jsonRpcRequestBody
      : [ jsonRpcRequestBody ]
  );

  // Filter RPCs to reduce the number of requests forwarded.
  const rpcs:      jsonRpc.Request[]  = [];
  const responses: jsonRpc.Response[] = [];
  for (const rpc of rawRpcs) {
    /*
     * detect and intercept eth_chainId requests.
     */
    if (rpc.method === `eth_chainId`) {
      responses.push({
        id: rpc.id,
        jsonrpc: rpc.jsonrpc,
        result: `0x${network.chainId.toString(16)}`,
      });
    } else { // otherwise, forward the RPC call as-is.
      rpcs.push(rpc);
    }
  }

  /*
   * Select a node provider.
   *
   * Provider selection keys are named according to the format:
   *    provider:${application}:${canonicalName}:${selector}
   *
   * This enables developers to list keys by prefix to enumerate active
   * provider selectors for a given application. Applications may extend
   * the hierarchy by using `:`s in their selectors.
   *
   * For the 'default' application, the key hierarchy is simply:
   *  provider:
   *    default:
   *      active-fallback: JSON filter the selected endpoint must match
   */
  const prefix = `provider:${app}:${canonicalName}`;
  // the active-fallback key as logged: the app key is never logged
  const logKey = `provider:${appLabel(app)}:${canonicalName}:active-fallback`;
  const activeFallback = await kv.get(`${prefix}:active-fallback`);
  // default to the top-ranked endpoint for the target chain network.
  let nodeEndpoint = availableEndpoints[0];
  // if there is a valid active-fallback, treat it as a JSON filter.
  if (activeFallback !== null) {
    const filter   = JSON.parse(activeFallback);
    const selected = findMatchingEndpoint(filter, availableEndpoints);
    // if an endpoint matches the active-fallback filter, use it
    if (selected != null) {
      nodeEndpoint = selected;
    } else { // otherwise, deactivate the invalid active-fallback
      console.log(`performing deferred delete: ${logKey}`);
      context.defer(kv.delete(`${prefix}:active-fallback`).catch(error => {
        console.error(`deferred delete failed: ${logKey}: ${context.redact(errorText(error))}`);
      }));
    }
  }

  /*
   * Perform the JSON-RPC call against the selected endpoint.
   *
   * If there is only one call to make, unwrap it. This improves the
   * analytics data and can reduce latency for some node providers.
   *
   * NOTE that this may surprise a user of the node-provider-proxy who
   * expects that if they send a one-item batch, then the node provider
   * will receive a batch request.
   *
   * In this case we willfully disregard the user's (possible) intent to
   * simplify billing and improve the detail of node provider analytics.
   * However, even if internally the batch was unwrapped, we always
   * still return a batch response to a batch request.
   */
  async function performRpcs(
    rpcs: jsonRpc.Request[],
    nodeEndpoint: ProviderEndpoint
  )
    : Promise<jsonRpc.Response[]>
  {
    // fail fast if there are no rpcs
    if (rpcs.length === 0) {
      return [];
    }
    // if there's one rpc, don't batch it
    if (rpcs.length === 1) {
      const response = Fallible.must(await jsonRpc.post({
        endpoint: nodeEndpoint.uri,
        call: rpcs[0],
      }));
      return [ response ];
    }
    /*
     * otherwise, post an RPC batch, in pieces a provider serves reliably. A
     * client that batches every market of a network sends a couple of
     * hundred calls at once; the pieces cost this invocation's subrequests,
     * not the client's, and each piece's responses come back in its order.
     *
     * Every piece is waited for, whether or not another fails. When some are
     * answered and others are not, the answers are kept and only the calls
     * of the failed pieces are left to ask again (PartlyAnswered).
     */
    const pieces: jsonRpc.Request[][] = [];
    for (let index = 0; index < rpcs.length; index += MAX_CALLS_PER_BATCH) {
      pieces.push(rpcs.slice(index, index + MAX_CALLS_PER_BATCH));
    }
    const outcomes = await Promise.allSettled(pieces.map(async piece => Fallible.must(await jsonRpc.postBatch({
      endpoint: nodeEndpoint.uri,
      calls: piece,
    }))));
    const answered   = outcomes.flatMap(outcome => outcome.status === 'fulfilled' ? outcome.value : []);
    const unanswered = pieces.filter((_, index) => outcomes[index].status === 'rejected').flat();
    const failure    = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (failure === undefined) {
      return answered;
    }
    // nothing was answered: the endpoint failed the request as a whole
    if (unanswered.length === rpcs.length) {
      throw failure.reason;
    }
    throw new PartlyAnswered(answered, unanswered, failure.reason);
  }
  async function performRpcs_reportLatency(
    rpcs: jsonRpc.Request[],
    nodeEndpoint: ProviderEndpoint,
    attempt: UpstreamAttempt,
  ) {
    const timeSince = (start: number) => performance.now() - start;
    const upstream_markStart = performance.now();
    try {
      const responses = await performRpcs(rpcs, nodeEndpoint);
      const latency = timeSince(upstream_markStart);
      console.log(`${nodeEndpoint.provider} responded in ${latency}ms`);
      return responses;
    } catch (error) {
      // one structured entry per failed call, queryable in Workers Logs
      console.error(upstreamFailure({
        app,
        network:   canonicalName,
        endpoint:  nodeEndpoint,
        attempt,
        calls:     rpcs.length,
        latencyMs: Math.round(timeSince(upstream_markStart)),
        error,
        redact:    context.redact,
      }));
      throw error;
    }
  }

  // the calls of a batch's failed pieces, when the endpoint answered the rest
  let unanswered: jsonRpc.Request[] = [];
  try {
    responses.push(...await performRpcs_reportLatency(rpcs, nodeEndpoint, 'primary'));
  } catch (error) { // 503: Service Unavailable (please retry)
    // the failure itself was logged by performRpcs_reportLatency
    /*
     * It's possible a request can fail upstream, even though we validated
     * our JSON-RPC payloads. In that case:
     *
     * 1. when settings.pinActiveFallback is on, set the next-ranked provider
     *    endpoint as the active fallback for the application. If there is
     *    no next-ranked provider, no-op. Set the fallback to expire after a
     *    certain time-to-live. When it is off, write nothing.
     *
     * 2. obscure the upstream error to prevent clients from depending on
     *    any particular upstream's formatting of errors.
     *
     * When the provider proxy fails to serve a request, clients are
     * expected to retry until it succeeds. By default, failure responses
     * will set a Retry-After header asking the client to wait some time.
     *
     * A fallback set here does not shorten the wait: a 503 asks for the
     * same Retry-After, and the client's retry goes to the fallback.
     *
     */
    // TODO: per-app-key configurable settings.
    const expirationTtl = settings.defaultFallbackExpirationTtlSeconds;
    const fallback = findNewProvider(nodeEndpoint, availableEndpoints);
    if (fallback == null) {
      // respond 503 with Retry-After to encourage clients to retry.
      // TODO: per-app-key configurable settings.
      const retryAfter = settings.defaultRetryAfterUpstreamErrorSeconds;
      return retryResponse({ retryAfter });
    }
    // pinning stays on when the setting is omitted
    const pinned = settings.pinActiveFallback !== false;
    if (pinned) {
      logFallback(nodeEndpoint, fallback, { pinnedForSeconds: expirationTtl });
      activateFallback(fallback, { kv, prefix, logKey, expirationTtl, defer: context.defer, redact: context.redact });
    }
    /*
     * A batch the endpoint answered in part keeps those answers, whichever
     * setting retries it. Only the calls of the failed pieces are asked of
     * the fallback: asking for the whole batch again would spend the
     * answered pieces twice.
     */
    const answered    = error instanceof PartlyAnswered ? error.answered   : [];
    const failedCalls = error instanceof PartlyAnswered ? error.unanswered : rpcs;
    if (error instanceof PartlyAnswered && settings.retryIndividualFailedRpcs) {
      // asked below, with the calls that fail one by one
      responses.push(...answered);
      unanswered = failedCalls;
    } else if (settings.retryWithActiveFallback) {
      // retry with fallback on behalf of client
      if (!pinned) {
        logFallback(nodeEndpoint, fallback, { pinnedForSeconds: null });
      }
      try {
        responses.push(...answered, ...await performRpcs_reportLatency(failedCalls, fallback, 'fallback-retry-all'));
      } catch {
        // respond 503 with Retry-After to encourage clients to retry.
        // TODO: per-app-key configurable settings.
        const retryAfter = settings.defaultRetryAfterUpstreamErrorSeconds;
        return retryResponse({ retryAfter });
      }
    } else {
      // respond 503 with Retry-After to encourage clients to retry.
      // TODO: per-app-key configurable settings.
      const retryAfter = settings.defaultRetryAfterUpstreamErrorSeconds;
      return retryResponse({ retryAfter });
    }
  }

  /*
   * Analyze RPC errors where the upstream responded with an error code
   */
  const erroredRpcs: jsonRpc.Request[]       = [];
  const maskedResponses: jsonRpc.Response[]  = [];
  const erroredResponses: jsonRpc.Response[] = [];
  for (const response of responses) {
    if (!isFailure(response)) {
      maskedResponses.push(response);
      continue;
    }
    if (!settings.retryIndividualFailedRpcs) {
      erroredResponses.push(response);
    }
    const rpc = rpcs.find(({ id }) => id === response.id)!;
    erroredRpcs.push(rpc);
    logRpcError({
      app,
      rpc,
      error: response.error,
      network: canonicalName,
      endpoint: nodeEndpoint,
      redact: context.redact,
    });
  }

  /*
   * If some RPCs errored, or were in a piece that failed, try to fallback
   * and retry them.
   */
  const retried: jsonRpc.Response[] = [];
  const retrying = [ ...erroredRpcs, ...unanswered ];
  if (settings.retryIndividualFailedRpcs && retrying.length > 0) {
    // TODO: per-app-key configurable settings.
    // const expirationTtl = settings.defaultFallbackExpirationTtlSeconds;
    const fallback = findNewProvider(nodeEndpoint, availableEndpoints);
    if (fallback != null) {
      // never pinned: the calls that failed are asked again for this request only
      logFallback(nodeEndpoint, fallback, { pinnedForSeconds: null });
      try {
        retried.push(...await performRpcs_reportLatency(retrying, fallback, 'fallback-retry-failed'));
      } catch (error) {
        if (error instanceof PartlyAnswered) {
          retried.push(...error.answered);
        }
      }
      for (const rpc of retrying) {
        const response = (
             retried.  find(({ id }) => id === rpc.id)
          ?? responses.find(({ id }) => id === rpc.id)
        );
        /*
         * A call of a failed piece that the fallback did not answer either
         * has no answer to give. One made up would read as the node failing
         * the call, which a client counts against the call itself, so the
         * request fails as it would have whole: 503, to be retried.
         */
        if (response === undefined) {
          // TODO: per-app-key configurable settings.
          const retryAfter = settings.defaultRetryAfterUpstreamErrorSeconds;
          return retryResponse({ retryAfter });
        }
        if (!isFailure(response)) {
          maskedResponses.push(response);
          continue;
        }
        erroredResponses.push(response);
        logRpcError({
          app,
          rpc,
          error: response.error,
          network: canonicalName,
          endpoint: fallback,
          redact: context.redact,
        });
      }
    } else {
      // with no other provider to ask, the errors are the answer
      erroredResponses.push(...responses.filter(response => erroredRpcs.some(({ id }) => id === response.id)));
    }
  }

  /*
   * Mask upstream errors so clients are not able to depend on the error
   * formatting of any specific upstream.
   */
  maskedResponses.push(...erroredResponses.map(response => {
    return {
      ...response,
      error: (
        // masking upstream errors can be disabled for debugging
        context.settings.maskUpstreamErrors
          ? { code: -32000, message: 'upstream error' }
          : response.error!
      ),
    };
  }));

  /*
   * Respect the format of the inbound request: return a batch if the
   * inbound request was a batch request.
   */
  return new Response(
    jsonRpcRequestBody instanceof Array
      ? JSON.stringify(maskedResponses)
      : JSON.stringify(maskedResponses[0])
  );
}

// the request path's segments: the network, then the app key, if any
export function pathSegmentsOf(request: Request): string[] {
  return new URL(request.url).pathname.split('/').filter(s => s.length > 0);
}

// the app as logged: an app key, checked by allowedAppKey or not, is never logged
function appLabel(app: string): string {
  return app === 'default' ? 'default' : '[app-key]';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/*
 * A response the provider failed: an error, other than a revert. A revert is
 * the contract's answer, not the provider failing — every provider gives the
 * same one — so it is neither retried nor masked, whichever provider answered
 * it, and a client can tell a call that reverts from one that was not served.
 */
function isFailure(response: jsonRpc.Response): response is jsonRpc.Response & { error: NonNullable<jsonRpc.Response['error']> } {
  return response.error !== undefined && !jsonRpc.isExecutionReverted(response.error);
}

function findMatchingEndpoint(
  filter:       object,
  endpointList: ProviderEndpoint[],
) {
  return endpointList.find(endpoint => {
    return Object.entries(filter)
      .every(([ key, value ]) => (true
        && key in endpoint
        && (endpoint[key as (keyof typeof endpoint)] === value)
      ));
  });
}

function findNewProvider(
  failedEndpoint:     ProviderEndpoint,
  available: ProviderEndpoint[],
) {
  const failedRank = available.indexOf(failedEndpoint);
  for (let rank = failedRank + 1; rank < available.length; rank++) {
    const nextEndpoint = available[rank];
    if (nextEndpoint.provider !== failedEndpoint.provider) {
      return nextEndpoint;
    }
  }
}

// pinnedForSeconds is null when the fallback is asked within this request only
function logFallback(
  failedEndpoint: ProviderEndpoint,
  fallback: ProviderEndpoint,
  { pinnedForSeconds }: { pinnedForSeconds: number | null }
) {
  console.log(
    `!! ${failedEndpoint.provider} failed,`
    + (pinnedForSeconds === null
      ? ` retrying on ${fallback.provider} for this request only`
      : ` falling back on ${fallback.provider} for ${pinnedForSeconds}s`)
    + ` start [${(new Date()).toISOString()}]`
  );
}

/*
 * A failed upstream call as a structured log entry. `status` and `retryAfter`
 * are the provider's error status and Retry-After, else null. The URI, which
 * holds the provider key, is never logged.
 */
function upstreamFailure({ app, network, endpoint, attempt, calls, latencyMs, error, redact }: {
  app:       string,
  network:   string,
  endpoint:  ProviderEndpoint,
  attempt:   UpstreamAttempt,
  calls:     number,
  latencyMs: number,
  error:     unknown,
  redact:    HandlerContext['redact'],
}) {
  const partly    = error instanceof PartlyAnswered;
  const cause     = partly ? error.cause : error;
  const notServed = jsonRpc.isNotServed(cause) ? cause : null;
  const text      = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  return {
    message:    'upstream request failed',
    app:        appLabel(app),
    network,
    provider:   endpoint.provider,
    attempt,
    calls,
    // fewer than calls for a batch answered in part
    unanswered: partly ? error.unanswered.length : calls,
    latencyMs,
    status:     notServed?.status ?? null,
    retryAfter: notServed?.retryAfter ?? null,
    error:      redact(text),
  };
}

function activateFallback(
  fallback: ProviderEndpoint,
  { kv, prefix, logKey, expirationTtl, ...context }: {
    prefix:        string,
    logKey:        string,
    expirationTtl: number,
    // runtime bindings
    kv:     HandlerContext['kv'],
    defer:  HandlerContext['defer'],
    redact: HandlerContext['redact'],
  }
) {
  /*
   * do a deferred write to the active-fallback key. What is deferred is the
   * write itself, so the runtime keeps the invocation alive until it settles;
   * nothing waits on its outcome, so a write that fails is logged here.
   */
  console.log(`performing deferred write: ${logKey}`);
  context.defer(kv.put(
    `${prefix}:active-fallback`,
    JSON.stringify(fallback),
    { expirationTtl },
  ).catch(error => {
    console.error(`deferred write failed: ${logKey}: ${context.redact(errorText(error))}`);
  }));
}

function retryResponse({
  retryAfter,
  message: bodyText = 'upstream error',
}: {
  message?: string,
  retryAfter: number,
}) {
  return new Response(bodyText, {
    status: 503,
    headers: { 'Retry-After': retryAfter.toString() },
  });
}

function logRpcError({ app, rpc, error, network, endpoint, redact }: {
  app:      string,
  rpc:      jsonRpc.Request,
  error:    jsonRpc.Error,
  network:  string,
  endpoint: ProviderEndpoint,
  redact:   HandlerContext['redact'],
}) {
    // FIXME(jordan): use a debug logger that can toggle on/off
    console.warn(`json-rpc error:`, {
      app:      appLabel(app),
      network,
      provider: endpoint.provider,
      rpc:      redact(JSON.stringify(rpc)),
      error:    redact(JSON.stringify(error)),
    });
}