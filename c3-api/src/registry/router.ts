import type { Env } from '../../entrypoint.js';

import { corsHeaders } from '../http/cors.js';
import { ApiError, ApiErrorCode, failureResponse } from '../http/errors.js';
import { knownFailure } from '../http/failures.js';

import type * as Evaluator from '../evaluator.js';

import { routeAdmin } from './admin-router.js';
import type { CachedSnapshot } from './cache.js';
import { activeSnapshot, cacheDepsOf, isUnreachable, versionSnapshot, warmSnapshot } from './cache.js';
import { readMarks } from './collateral-decisions.js';
import { registryConfig, turnkeyKeyOf } from './config.js';
import { recordDecisions } from './decision-records.js';
import { RegistryErrorCode, isRegistryError } from './errors.js';
import { Approvals, RegistryContext } from './handlers.js';
import { notifyRegistryEvent } from './notifications.js';
import { routePublic } from './public-router.js';
import type { ServeCheck } from './serve-check.js';
import { cachedSignedMessages, isTurnkeyUnavailable, readSignedMessages } from './turnkey-reader.js';
import type { ReaderDeps } from './turnkey-reader.js';
import { registryHeaders } from './version-headers.js';

/*
 * The registry entry point: everything under /registry/v1 is answered here,
 * including its preflight, its errors and its CORS headers, and nothing else
 * is.
 *
 * Errors become the versioned envelope rather than propagating: nothing past
 * this router answers a throw, and a D1 or upstream message must never reach
 * a client.
 */
const PREFIX = '/registry/v1';

/*
 * Whether a path is the registry's to answer. The entrypoint asks this once,
 * and hands every path it claims to this router and every other path to the
 * legacy one, so no path is answered by both or by neither.
 */
function isRegistryPath(pathname: string): boolean {
  return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
}

/*
 * Whether a registry path is an administrative one, which decides both the
 * router that answers it and the CORS headers it answers with. It is matched
 * as a prefix, so anything that only starts like an administrative path is
 * answered as one: over https alone, without CORS headers, and after the
 * address limiter.
 */
function isAdminPath(pathname: string): boolean {
  return pathname.startsWith(`${PREFIX}/admin`);
}

/*
 * This machine, as a URL names it: a worker run with `wrangler dev`, and the
 * one the tests run in workerd, are reached over plain http at one of these.
 * A request through Cloudflare's edge names the worker's own host instead.
 */
const LOOPBACK_HOSTS = new Set([ 'localhost', '127.0.0.1', '[::1]' ]);

/*
 * The administrative API takes requests over https alone. One that came over
 * plain http is refused before anything else is done with it — before its
 * preflight is answered, before its address spends anything of its budget,
 * and before its token is read — whatever its path, one no route takes too.
 * The scheme is that of the URL the request was sent to: Cloudflare invokes
 * the worker over either, and on workers.dev nothing refuses http before it.
 * On a custom domain, a zone that redirects http itself answers before the
 * worker runs (REGISTRY_RUNBOOK.md, "Before you start").
 *
 * It is refused, never redirected. Its token has crossed the network in
 * clear text by then, and a redirect would have the client send it again,
 * and let a script given the wrong URL go on working, sending its token in
 * the clear with every request. A refusal fails that script at its first
 * request, and the token is dropped as one that may have leaked
 * (REGISTRY_RUNBOOK.md, "The admin tokens"). The line logged for it names the
 * scheme, which tells it from every other 403: a request that came in the
 * clear, whose token, if it carried one, is to be dropped. A worker on this
 * machine is reached over http alone, and takes it.
 */
function httpsRefusal(url: URL): ApiError | null {
  if (url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname)) {
    return null;
  }
  return new ApiError(
    'FORBIDDEN',
    `the administrative API takes requests over https only`,
    { code: 'HTTPS_REQUIRED' },
    {},
    { scheme: url.protocol },
  );
}

/*
 * A trailing slash names the same resource, so a path is matched without it,
 * as the legacy routes match theirs: `/registry/v1/active/` is the snapshot,
 * not a 404.
 */
function withoutTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

/*
 * How this environment's activations are signed, for the handlers, from its
 * configuration: the reader of the administrators' signatures in Turnkey
 * needs both the list and the worker's key, and is null without either.
 */
function approvalsOf(env: Env, serveCheck: ServeCheck, debug: ReaderDeps['debug']): Approvals {
  const { signers, approvalTtlSeconds } = registryConfig(env);
  const key    = turnkeyKeyOf(env);
  const reader: ReaderDeps | null = signers === null || key === undefined || key === null
    ? null
    : { key, signers, ttlSeconds: approvalTtlSeconds, debug };
  return {
    environment: env.ENVIRONMENT,
    signers,
    ttlSeconds:  approvalTtlSeconds,
    serveCheck,
    // the version listing reuses a read of a moment ago; the hash route and an activation read afresh
    signed:      reader === null ? null : fresh => fresh ? readSignedMessages(reader) : cachedSignedMessages(reader, env.APP_DB),
  };
}

/*
 * What a public answer that failed after the active version was read says of
 * that version, as a legacy route's failure does: whether a chain or a market
 * is known depends on the version, so a 404 that does not name it cannot be
 * told apart from one an older version gave. A version the cache served
 * because D1 could not be reached is named with its age, and the answer may
 * not be kept.
 */
function servedHeaders({ snapshot, staleFor }: CachedSnapshot): Record<string, string> {
  return registryHeaders(snapshot.registryVersion, staleFor);
}

/*
 * How a registry failure is answered. Only a source or a node provider that
 * did not answer is a 503, worth trying again. Everything else the registry
 * refuses for what was asked of it, or for what the source or the chain said,
 * and asking again changes neither. The map is total, so a code added to
 * RegistryErrorCode is given its status here before the worker builds.
 */
const ERROR_STATUS: Record<RegistryErrorCode, ApiErrorCode> = {
  SOURCE_CONFIGURATION_INVALID: 'UNPROCESSABLE',
  SOURCE_REF_UNRESOLVED:        'UNPROCESSABLE',
  SOURCE_COMMIT_UNREACHABLE:    'UNPROCESSABLE',
  SOURCE_REQUEST_FAILED:        'UPSTREAM_UNAVAILABLE',
  SOURCE_RESPONSE_INVALID:      'UNPROCESSABLE',
  SOURCE_TREE_TRUNCATED:        'UNPROCESSABLE',
  SOURCE_CONTENT_TOO_LARGE:     'UNPROCESSABLE',
  SOURCE_BLOB_MISMATCH:         'UNPROCESSABLE',
  ROOT_PATH_INVALID:            'UNPROCESSABLE',
  ROOT_NETWORK_UNSUPPORTED:     'UNPROCESSABLE',
  ROOT_DOCUMENT_INVALID:        'UNPROCESSABLE',
  ROOT_DUPLICATE:               'UNPROCESSABLE',
  CHAIN_REQUEST_FAILED:         'UPSTREAM_UNAVAILABLE',
  CHAIN_RESPONSE_INVALID:       'UNPROCESSABLE',
  CHAIN_CALL_REVERTED:          'UNPROCESSABLE',
  CHAIN_CONTRACT_MISSING:       'UNPROCESSABLE',
  OVERLAY_INVALID:              'BAD_REQUEST',
  OVERLAY_FEED_UNREADABLE:      'UNPROCESSABLE',
  OVERLAY_CREATION_BLOCK_WRONG: 'UNPROCESSABLE',
  CANDIDATE_STATE_CONFLICT:     'CONFLICT',
  APPROVAL_REQUIRED:            'CONFLICT',
  ROLLBACK_TARGET_INVALID:      'CONFLICT',
  APPROVAL_SIGNER_UNCONFIGURED: 'FORBIDDEN',
  APPROVAL_SIGNATURE_INVALID:   'FORBIDDEN',
  APPROVAL_MISMATCH:            'UNPROCESSABLE',
  SYNC_ALREADY_RUNNING:         'CONFLICT',
};

/*
 * A release that reached an environment before its token policy, deprecated
 * collateral or hidden collateral migration finds those tables missing. The
 * remedy is known and is an operator's, so it is said, rather than answered
 * as an internal error only the logs explain. Any other table missing is a
 * fault like the rest, and stays a 500.
 */
function missingSchema(error: unknown): boolean {
  return /no such table: (token_polic|deprecated_collateral|hidden_collateral)/i.test(String(error));
}

/*
 * What a failure means to a client, or null for a fault the client is told
 * nothing about: what it means on every route (knownFailure), and what only
 * the registry's routes read into it. A registry error keeps its own code in
 * `details.code`, under the class of answer in `error.code`.
 */
function asApiError(error: unknown): ApiError | null {
  if (isRegistryError(error)) {
    return new ApiError(ERROR_STATUS[error.code], error.message, { code: error.code });
  }
  const known = knownFailure(error);
  if (known !== null) {
    return known;
  }
  /*
   * A database that could not be reached, wherever a route read it, is the
   * registry being unavailable: a 503 whichever route found out. One that
   * answered with a fault is not this, and stays a 500.
   *
   * The legacy routes do not read this into a message. They read D1 only
   * through the request catalog, which raises an outage as
   * RegistryUnavailable; what else fails them — KV, Tally, a computation —
   * may say `unavailable` or `timed out` of itself, as `KV GET failed: 503
   * Service Unavailable` does, and stays a 500 there.
   */
  if (isUnreachable(error)) {
    return new ApiError('UPSTREAM_UNAVAILABLE', `a service the registry depends on did not answer`);
  }
  // Turnkey, where the administrators' signatures are read: a 503 that wrote nothing, and the log says what it answered
  if (isTurnkeyUnavailable(error)) {
    return new ApiError('UPSTREAM_UNAVAILABLE', `a service the registry depends on did not answer`, undefined, {}, { turnkey: error.message });
  }
  if (missingSchema(error)) {
    return new ApiError(
      'UPSTREAM_UNAVAILABLE',
      `the database is missing tables this release needs: apply the D1 migrations to this environment`,
    );
  }
  return null;
}

function withHeaders(response: Response, headers: Record<string, string>): Response {
  for (const [ name, value ] of Object.entries(headers)) {
    response.headers.set(name, value);
  }
  return response;
}

/*
 * That no cache may keep the answer, a browser's own included. An
 * administrative answer tells the registry's state and the names of the
 * people who changed it. A shared cache does not keep an answer to a request
 * with `Authorization` unless told it may, but a browser's own cache does,
 * and an answer to a request without one, such as a 404 for a path no route
 * takes, may be kept by either. It is `no-store` that keeps an answer out of
 * a cache. `Pragma: no-cache` goes beside it, never in its place, for the
 * HTTP/1.0 caches that look for it: HTTP gave it a meaning on a request
 * alone, never on an answer (RFC 9111, section 5.4).
 */
const NOT_STORED: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Pragma':        'no-cache',
};

/*
 * What every answer of a kind of registry route carries, whatever it says,
 * its preflight and its errors included: the CORS headers of the route, and
 * on an administrative one, that nothing may keep it. A public read decides
 * its own caching, by the version it served.
 */
function routeHeaders(route: 'admin' | 'public', options: { preflight?: boolean } = {}): Record<string, string> {
  return { ...corsHeaders(route, options), ...(route === 'admin' ? NOT_STORED : {}) };
}

async function routeRegistry(
  request: Request,
  // the request's context, with the id the entrypoint gave it, which its error answer and its log lines carry
  { env, debug, waitUntil, requestId }: Evaluator.Context & { requestId: string },
): Promise<Response> {
  const url      = new URL(request.url);
  const pathname = withoutTrailingSlash(url.pathname);
  const route    = isAdminPath(pathname) ? 'admin' : 'public';

  // an administrative request over plain http is answered with its refusal alone, its preflight too
  const insecure = route === 'admin' ? httpsRefusal(url) : null;
  if (insecure !== null) {
    return failureResponse(insecure, insecure, { requestId, pathname, debug, label: 'registry route', headers: routeHeaders(route) });
  }
  if (request.method === 'OPTIONS') {
    // administrative routes answer no CORS headers, so a preflight there
    // tells a browser nothing it could use
    return withHeaders(new Response(null, { status: 204 }), routeHeaders(route, { preflight: true }));
  }
  const headers = routeHeaders(route);

  const deps = { ...cacheDepsOf(env, debug), defer: waitUntil };
  // the active version a handler has read: a public answer that fails after that names it
  let served: CachedSnapshot | null = null;
  const context: RegistryContext = {
    db:      env.APP_DB,
    requestId,
    debug,
    active:  async () => (served = await activeSnapshot(deps)),
    version: versionId => versionSnapshot(deps, versionId),
    /*
     * Warming is an optimization, and an optimization may not fail a command
     * that has already committed: an activation whose pointer has moved must
     * not answer 500 because KV or D1 hiccuped afterwards.
     */
    warm: async versionId => {
      try {
        await warmSnapshot(deps, versionId);
      } catch (error) {
        debug.warn(`registry snapshot not warmed`, { versionId, error });
      }
    },
    marks:   () => readMarks(deps),
    record:  (kind, changed) => recordDecisions(kind, deps, changed),
    // a task the runtime sees through after the answer: the command never waits on the webhook
    notify:  event => waitUntil(notifyRegistryEvent(env, event, { debug, requestId })),
    approvals: approvalsOf(env, deps.serveCheck, debug),
  };

  try {
    const response = route === 'admin'
      ? await routeAdmin(request, env, context, pathname)
      : await routePublic(request, context, pathname, { maxAge: deps.ttlSeconds });
    if (response === null) {
      throw new ApiError('NOT_FOUND', `no registry route matches ${pathname}`);
    }
    return withHeaders(response, headers);
  } catch (error) {
    return failureResponse(asApiError(error), error, {
      requestId,
      pathname,
      debug,
      label:   'registry route',
      headers: { ...headers, ...(route === 'public' && served !== null ? servedHeaders(served) : {}) },
    });
  }
}

export { ERROR_STATUS, asApiError, isRegistryPath, routeRegistry };
