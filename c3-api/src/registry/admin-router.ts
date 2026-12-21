import type { Env } from '../../entrypoint.js';

import { Address, isAddress, isChainId, normalizeAddress, parseMarketKey } from '../../lib/model/comet-registry.js';

import { allows, authenticateAdmin, refuseRole } from '../http/bearer-auth.js';
import { clientOf } from '../http/client-address.js';
import { ApiError, methodNotAllowed } from '../http/errors.js';
import { MAX_BODY_BYTES, jsonResponse, readJsonObject } from '../http/json.js';

import { cacheDepsOf, isUnreachable } from './cache.js';
import { registryConfig } from './config.js';
import { readCreationBlocks, readFeeds } from './enrichment.js';
import { isRegistryError, isTransportFailure } from './errors.js';
import { registryStatus } from './status.js';
import {
  CreationReader,
  FeedReader,
  OverlayDocuments,
  replaceMarketOverlay,
  replaceNetworkOverlay,
  replaceOverlays,
} from './admin.js';
import type { CollateralDecisionKind, CollateralOfComet, ListedCollateralDecision } from './collateral-decision-repository.js';
import {
  DEPRECATED_COLLATERAL_KIND,
  HIDDEN_COLLATERAL_KIND,
  applyCollaterals,
  exportCollaterals,
  readCollateral,
  reviewCollaterals,
  setCollateral,
} from './collateral-decision-repository.js';
import { DEPRECATED_RECORD, HIDDEN_RECORD } from './collateral-decisions.js';
import type { DecisionCommands } from './decision-handlers.js';
import { getDecision, getDecisionExport, patchDecision, postDecisionApply, postDecisionReview } from './decision-handlers.js';
import type { RecordedKind } from './decision-records.js';
import type { DecisionList } from './decision-store.js';
import { member } from './decision-store.js';
import {
  AdminContext,
  RegistryContext,
  cancelSyncRun,
  chainIdOf,
  collateralOf,
  getChanges,
  getMarketOverlay,
  getNetworkOverlay,
  getSyncRun,
  getVersionDetail,
  getVersions,
  marketOfChain,
  postActivation,
  postApproval,
  postValidate,
  tokenOfChain,
} from './handlers.js';
import { isExplicit } from './importer.js';
import type { InvocationResult } from './importer.js';
import type { ListedMarketDecision } from './inactive-market-repository.js';
import {
  INACTIVE_MARKET_KIND,
  applyInactiveMarkets,
  exportInactiveMarkets,
  readInactiveMarket,
  reviewInactiveMarkets,
  setInactiveMarket,
} from './inactive-market-repository.js';
import type { SyncOutcome } from './rows.js';
import { runRegistrySync, transportFor } from './scheduled.js';
import { getTokenPolicies } from './token-handlers.js';
import type { ListedDecision } from './token-policy-repository.js';
import {
  TOKEN_POLICY_KIND,
  applyTokenPolicies,
  exportTokenPolicies,
  readTokenPolicy,
  reviewTokenPolicies,
  setTokenPolicy,
} from './token-policy-repository.js';

/*
 * Reads the decimals of the feeds an overlay introduces, through the same
 * node provider path the importer uses. An overlay states which feed to use;
 * the chain states its scale.
 */
function feedReader(env: Env): FeedReader {
  const transport = transportFor(env);
  return async (network, addresses) => addresses.length === 0
    ? new Map()
    : readFeeds(transport(network), addresses, network);
}

// holds the creation blocks an overlay states against the chain, the same way
function creationReader(env: Env): CreationReader {
  const transport = transportFor(env);
  return (network, markets) => readCreationBlocks(transport(network), markets, network);
}

/*
 * A route reads the subject from its path's captures only once it runs
 * (`subjectOf`), so a command whose body is wrong is refused for its body,
 * whatever its path says.
 */
type RoutedKind<Subject extends object, Flag extends string, Listed extends { chainId: number }> = DecisionCommands<Subject, Flag, Listed> & {
  one:       RegExp,
  subjectOf: (...captures: string[]) => Subject,
  listPath:  string,
  list:      DecisionListSpec<Listed>,
};

/*
 * The routes of a kind of decision: one subject's decision, read and set, and
 * the list of every subject's, exported, reviewed and applied, under the
 * kind's own path, each path's verbs in the order a 405 names them. Each
 * route answers for the kind it was made for (`decision`), so one case of
 * routeAdmin answers it for every kind.
 *
 * Reading a decision, exporting the list and reviewing an edited one change
 * nothing, and are a reader's; setting a decision and applying a list change
 * what the API serves, and are an admin's, who is their actor (AdminContext).
 */
function decisionRoutes<Subject extends object, Flag extends string, Listed extends { chainId: number }>(
  kind: RoutedKind<Subject, Flag, Listed>,
) {
  const list = `^/registry/v1/admin/${kind.listPath}`;
  const decision = {
    // the member of a command's body that holds the decision
    flag:   kind.flag,
    read:   (context: RegistryContext, match: RegExpExecArray) => getDecision(context, kind, kind.subjectOf(...match.slice(1))),
    set:    (context: AdminContext, match: RegExpExecArray, decided: { flag: boolean, reason: string }) =>
      patchDecision(context, kind, kind.subjectOf(...match.slice(1)), decided),
    export: (context: RegistryContext) => getDecisionExport(context, kind),
    review: (context: RegistryContext, body: Record<string, unknown>) => postDecisionReview(context, kind, decisionListOf(body, kind.list)),
    apply:  (context: AdminContext, body: Record<string, unknown>) => postDecisionApply(context, kind, decisionListOf(body, kind.list)),
  };
  return [
    { pattern: kind.one,                      method: 'GET',   handler: 'decision',        family: 'read',   role: 'reader', decision },
    { pattern: kind.one,                      method: 'PATCH', handler: 'setDecision',     family: 'policy', role: 'admin',  decision },
    { pattern: new RegExp(`${list}$`),        method: 'GET',   handler: 'exportDecisions', family: 'read',   role: 'reader', decision },
    { pattern: new RegExp(`${list}/review$`), method: 'POST',  handler: 'reviewDecisions', family: 'read',   role: 'reader', decision },
    { pattern: new RegExp(`${list}/apply$`),  method: 'POST',  handler: 'applyDecisions',  family: 'policy', role: 'admin',  decision },
  ] as const;
}

const TOKEN_POLICY_ROUTES = decisionRoutes({
  one:       new RegExp(`^/registry/v1/admin/networks/([^/]+)/tokens/([^/]+)/${TOKEN_POLICY_KIND.segment}$`),
  subjectOf: tokenOfChain,
  flag:      TOKEN_POLICY_KIND.flag,
  listPath:  TOKEN_POLICY_KIND.listPath,
  list:      listSpecOf<ListedDecision>(TOKEN_POLICY_KIND, {
    retained:    false,
    names:       [ [ 'tokenAddress', 'address' ], [ 'symbol', 'name' ] ],
    decisionOf:  (value, reason) => ({
      chainId:      value.chainId as number,
      tokenAddress: normalizeAddress(value.tokenAddress as string),
      symbol:       (value.symbol as string | null | undefined) ?? null,
      isStrategic:  value.isStrategic as boolean,
      reason,
    }),
    addressesOf: decision => [ decision.tokenAddress ],
  }),
  read:      (db, { chainId, tokenAddress }) => readTokenPolicy(db, chainId, tokenAddress),
  set:       setTokenPolicy,
  export:    exportTokenPolicies,
  review:    reviewTokenPolicies,
  apply:     applyTokenPolicies,
  // no outage answers with token policies, so they keep no record
  record:    null,
});

function collateralRoutes<Flag extends string, Column extends string, Rows extends string>(
  kind: CollateralDecisionKind<Flag, Column, Rows>,
  record: RecordedKind<CollateralOfComet>,
) {
  return decisionRoutes({
    one:       new RegExp(`^/registry/v1/admin/networks/([^/]+)/markets/([^/]+)/collaterals/([^/]+)/${kind.segment}$`),
    subjectOf: collateralOf,
    flag:      kind.flag,
    listPath:  kind.listPath,
    list:      listSpecOf<ListedCollateralDecision<Flag>>(kind, {
      retained:    true,
      names:       [ [ 'cometAddress', 'address' ], [ 'deploymentKey', 'name' ], [ 'tokenAddress', 'address' ], [ 'symbol', 'name' ] ],
      decisionOf:  (value, reason) => ({
        chainId:       value.chainId as number,
        cometAddress:  normalizeAddress(value.cometAddress as string),
        deploymentKey: (value.deploymentKey as string | null | undefined) ?? null,
        tokenAddress:  normalizeAddress(value.tokenAddress as string),
        symbol:        (value.symbol as string | null | undefined) ?? null,
        ...member(kind.flag, value[kind.flag] as boolean),
        reason,
      }),
      addressesOf: decision => [ decision.cometAddress, decision.tokenAddress ],
    }),
    read:      (db, collateral) => readCollateral(db, kind, collateral),
    set:       (db, change) => setCollateral(db, kind, change),
    export:    db => exportCollaterals(db, kind),
    review:    (db, list) => reviewCollaterals(db, kind, list),
    apply:     (db, list, actor) => applyCollaterals(db, kind, list, actor),
    record,
  });
}

const INACTIVE_MARKET_ROUTES = decisionRoutes({
  one:       new RegExp(`^/registry/v1/admin/networks/([^/]+)/markets/([^/]+)/${INACTIVE_MARKET_KIND.segment}$`),
  subjectOf: marketOfChain,
  flag:      INACTIVE_MARKET_KIND.flag,
  listPath:  INACTIVE_MARKET_KIND.listPath,
  list:      listSpecOf<ListedMarketDecision>(INACTIVE_MARKET_KIND, {
    retained:    true,
    // a row names no token: one that names a token is refused
    names:       [ [ 'cometAddress', 'address' ], [ 'deploymentKey', 'name' ] ],
    decisionOf:  (value, reason) => ({
      chainId:       value.chainId as number,
      cometAddress:  normalizeAddress(value.cometAddress as string),
      deploymentKey: (value.deploymentKey as string | null | undefined) ?? null,
      isInactive:    value.isInactive as boolean,
      reason,
    }),
    addressesOf: decision => [ decision.cometAddress ],
  }),
  read:      readInactiveMarket,
  set:       setInactiveMarket,
  export:    exportInactiveMarkets,
  review:    reviewInactiveMarkets,
  apply:     applyInactiveMarkets,
  // no read answers with the inactive markets, so they keep no record
  record:    null,
});

/*
 * The authenticated administrative routes, behind two rate limiters. A
 * request reaches them over https alone: one over plain http is refused
 * before either limiter is asked (routeRegistry).
 *
 * The first counts every request under the administrative prefix by the
 * client's address, before its token is checked or its path matched: a
 * caller guessing tokens, or paths, pays for every guess. The second counts
 * an authenticated request by its credential and its route family: it
 * protects the registry from a stuck script or a runaway retry loop, while
 * the D1 sync fence remains the real concurrency authority.
 *
 * Each token has budgets of its own, so a monitor polling the status with a
 * token of its own spends nothing of an operator's. Callers who share a token
 * share its budgets, as they share its name in the audit rows: that is a
 * property of the credential, not of the limiter.
 *
 * `role` is the least role a token needs for the route (bearer-auth.ts). The
 * status is a monitor's, every other read a reader's, and an import and an
 * overlay write an operator's. Activation and rollback decide what is served,
 * and are an admin's, and so is an approval, the second person an activation
 * needs; approving has a budget of its own. So is validation, which ends the
 * review of a draft a sync held open. That role gates this route alone: a
 * sync not held for review validates its own draft once the import
 * completes, and what goes live is decided by an activation all the same. A
 * decision about a token, a collateral or a market, set or applied, changes
 * what is served as soon as it is made, and is an admin's too; reading one,
 * and reviewing a list of them, are a reader's (decisionRoutes).
 */
const ROUTES = [
  { pattern: /^\/registry\/v1\/admin\/sync$/,                                                  method: 'POST', handler: 'sync',               family: 'sync',     role: 'operator' },
  { pattern: /^\/registry\/v1\/admin\/sync-runs\/([^/]+)$/,                                    method: 'GET',  handler: 'syncRun',            family: 'read',     role: 'reader' },
  { pattern: /^\/registry\/v1\/admin\/sync-runs\/([^/]+)\/cancel$/,                            method: 'POST', handler: 'cancelSyncRun',      family: 'sync',     role: 'operator' },
  { pattern: /^\/registry\/v1\/admin\/status$/,                                                method: 'GET',  handler: 'status',             family: 'read',     role: 'monitor' },
  { pattern: /^\/registry\/v1\/admin\/versions$/,                                              method: 'GET',  handler: 'versions',           family: 'read',     role: 'reader' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)$/,                                     method: 'GET',  handler: 'version',            family: 'read',     role: 'reader' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/changes$/,                            method: 'GET',  handler: 'changes',            family: 'read',     role: 'reader' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/validate$/,                           method: 'POST', handler: 'validate',           family: 'validate', role: 'admin' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/approve$/,                            method: 'POST', handler: 'approve',            family: 'approve',  role: 'admin' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/activate$/,                           method: 'POST', handler: 'activate',           family: 'activate', role: 'admin' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/rollback$/,                           method: 'POST', handler: 'rollback',           family: 'activate', role: 'admin' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/networks\/([^/]+)\/overlay$/,         method: 'PUT',  handler: 'networkOverlay',     family: 'overlay',  role: 'operator' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/networks\/([^/]+)\/overlay$/,         method: 'GET',  handler: 'readNetworkOverlay', family: 'read',     role: 'reader' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/markets\/([^/]+)\/([^/]+)\/overlay$/, method: 'PUT',  handler: 'marketOverlay',      family: 'overlay',  role: 'operator' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/markets\/([^/]+)\/([^/]+)\/overlay$/, method: 'GET',  handler: 'readMarketOverlay',  family: 'read',     role: 'reader' },
  { pattern: /^\/registry\/v1\/admin\/versions\/([^/]+)\/overlays$/,                            method: 'PUT',  handler: 'overlays',           family: 'overlay',  role: 'operator' },
  { pattern: /^\/registry\/v1\/admin\/networks\/([^/]+)\/tokens$/,                             method: 'GET',  handler: 'tokenPolicies',      family: 'read',     role: 'reader' },
  ...TOKEN_POLICY_ROUTES,
  ...collateralRoutes(DEPRECATED_COLLATERAL_KIND, DEPRECATED_RECORD),
  ...collateralRoutes(HIDDEN_COLLATERAL_KIND, HIDDEN_RECORD),
  ...INACTIVE_MARKET_ROUTES,
] as const;

const MAX_REASON = 1000;

/*
 * How many markets one administrative sync imports. The Cron keeps to a
 * small batch because it runs unattended every hour; an operator bringing an
 * environment up wants the whole source in one request, so that is the
 * default here.
 *
 * A market costs seven subrequests — its root from GitHub, three rounds of
 * reads from the node, three D1 statements or batches — and a run about
 * thirty besides: the whole source of twenty-nine markets is about 230, and
 * the ceiling about 380, inside the 10,000 subrequests and 1,000 D1 queries
 * the Workers Paid plan gives an invocation (README, "Workers Plan") and far
 * beyond the Free plan's 50.
 */
const MAX_MARKETS_PER_REQUEST = 50;

/*
 * A reviewed directory in one request. Every network and market of a registry
 * fits several times over; the bound keeps the write one D1 batch of a size
 * the other administrative writes already produce, and the body limit is
 * raised for this route alone because a directory is what it carries.
 */
const MAX_OVERLAYS_PER_REQUEST = 100;
const MAX_OVERLAYS_BODY_BYTES  = 512 * 1024;

/*
 * A list of one kind's decisions in one request: every subject of every
 * network of the registry today fits, with a reason on each row, and a longer
 * export is reviewed and applied in parts (API.md). The list is written as a
 * handful of statements whatever its length, and its reason is bound once,
 * so the bound is the body, not D1.
 */
const MAX_DECISIONS_PER_REQUEST = 500;
const MAX_DECISIONS_BODY_BYTES  = 1024 * 1024;

// the bodies larger than an ordinary command, by the handler of the route that takes them
const BODY_BYTES: Partial<Record<typeof ROUTES[number]['handler'], number>> = {
  overlays:        MAX_OVERLAYS_BODY_BYTES,
  reviewDecisions: MAX_DECISIONS_BODY_BYTES,
  applyDecisions:  MAX_DECISIONS_BODY_BYTES,
};

/*
 * A value as a reason, trimmed, or what keeps it from being one. A command
 * and a list are held to this one rule, so they take the same reasons.
 */
function reasonOf(value: unknown): { reason: string } | { problem: 'malformed' | 'nul' } {
  if (typeof(value) !== 'string' || value.trim().length === 0 || value.length > MAX_REASON) {
    return { problem: 'malformed' };
  }
  /*
   * SQLite's text functions stop at a NUL, so the audit tables' checks would
   * read a reason that starts with one as empty and refuse it with a database
   * error, and would measure any other only up to its NUL.
   */
  return value.includes('\u0000') ? { problem: 'nul' } : { reason: value.trim() };
}

/*
 * A reason is required wherever an operator changes what the registry serves,
 * because the audit row that records the change is only as useful as the
 * reason stored with it.
 */
function requireReason(body: Record<string, unknown>): string {
  const checked = reasonOf(body.reason);
  if ('problem' in checked) {
    throw new ApiError('BAD_REQUEST', {
      malformed: `a non-empty reason of at most ${MAX_REASON} characters is required`,
      nul:       `a reason cannot contain a NUL character`,
    }[checked.problem]);
  }
  return checked.reason;
}

/*
 * An optional reason: absent or null, or a reason as requireReason accepts
 * one. A problem is collected rather than thrown, so a list reports every
 * problem of every row at once.
 */
function optionalReason(value: unknown, where: string, problems: string[]): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const checked = reasonOf(value);
  if ('problem' in checked) {
    problems.push({
      malformed: `${where} must be null or a non-empty string of at most ${MAX_REASON} characters`,
      nul:       `${where} cannot contain a NUL character`,
    }[checked.problem]);
    return null;
  }
  return checked.reason;
}

function requireExactKeys(body: Record<string, unknown>, allowed: string[]): void {
  const unexpected = Object.keys(body).filter(key => !allowed.includes(key));
  if (unexpected.length > 0) {
    throw new ApiError('BAD_REQUEST', `unexpected properties: ${unexpected.sort().join(', ')}`);
  }
}

/*
 * What a command says it was decided against, where it says it: absent says
 * nothing, null says there was nothing, and anything else must look like
 * what it names. A value of the wrong shape is refused rather than ignored,
 * because ignoring it would drop the very precondition its sender relied on.
 */
function optionalExpectation(body: Record<string, unknown>, name: string, shape: RegExp, what: string): { value?: string | null } {
  const value = body[name];
  if (value === undefined) {
    return {};
  }
  if (value !== null && (typeof(value) !== 'string' || !shape.test(value))) {
    throw new ApiError('BAD_REQUEST', `${name} must be null or ${what}`);
  }
  return { value };
}

const OVERLAY_DIGEST = /^[0-9a-f]{64}$/;

function expectedDigestOf(body: Record<string, unknown>): { expectedDigest?: string | null } {
  const { value } = optionalExpectation(body, 'expectedDigest', OVERLAY_DIGEST, 'the 64 hex characters of an overlay digest');
  return value === undefined ? {} : { expectedDigest: value };
}

/*
 * `expectedActiveVersionId` names the version an activation, a rollback or
 * an approval is decided against, so a move made against a version someone
 * else has since replaced is refused instead of silently undoing theirs, and
 * an approval is not given for another change than the one its giver read.
 */
function expectedActiveVersionOf(body: Record<string, unknown>): { expectedActiveVersionId?: string | null } {
  const { value } = optionalExpectation(body, 'expectedActiveVersionId', /^[0-9A-Za-z-]{1,64}$/, 'a registry version id');
  return value === undefined ? {} : { expectedActiveVersionId: value };
}

/*
 * An approval is of one change, from the version on to the one approved, so
 * it always names the version its giver read the changes against: an
 * approval recorded against whatever is on by then could cover a change
 * nobody read.
 */
function requireExpectedActiveVersion(body: Record<string, unknown>): string | null {
  const { expectedActiveVersionId } = expectedActiveVersionOf(body);
  if (expectedActiveVersionId === undefined) {
    throw new ApiError(
      'BAD_REQUEST',
      `expectedActiveVersionId is required: the id of the version on that the changes were read against, or null when nothing is on`,
    );
  }
  return expectedActiveVersionId;
}

const SNAPSHOT_CHECKSUM = /^[0-9a-f]{64}$/;

/*
 * An approval covers the bytes that go live, so it names the snapshot its
 * giver read the changes of: the snapshotChecksum the changes route answers,
 * which a version has once it is validated, and keeps.
 */
function requireExpectedSnapshotChecksum(body: Record<string, unknown>): string {
  const value = body.expectedSnapshotChecksum;
  if (value === undefined || value === null) {
    throw new ApiError(
      'BAD_REQUEST',
      `expectedSnapshotChecksum is required: the snapshotChecksum of the changes the approval was read from, `
        + `which a version has once it is validated`,
    );
  }
  if (typeof(value) !== 'string' || !SNAPSHOT_CHECKSUM.test(value)) {
    throw new ApiError('BAD_REQUEST', `expectedSnapshotChecksum must be the 64 lowercase hex characters of a snapshotChecksum`);
  }
  return value;
}

/*
 * The period every environment configures for both administrative limiters
 * (wrangler.toml [3]). A refused caller is told to wait it out: by then its
 * count has started again, whenever in the period it was refused.
 */
const RATE_LIMIT_PERIOD_SECONDS = 60;

// a refusal says which budget ran out, since the two are waited out the same way but spent differently
function rateLimited(message: string): ApiError {
  return new ApiError('RATE_LIMITED', message, undefined, { 'Retry-After': String(RATE_LIMIT_PERIOD_SECONDS) });
}

/*
 * The key of a request that names no client address. A request through
 * Cloudflare's edge always has one, and Miniflare gives one to every request
 * it serves, under `wrangler dev` and in the workerd harness alike; a test
 * that calls the worker in Node may have none, and those share this one
 * budget.
 */
const NO_ADDRESS = 'no-address';

/*
 * What every request under the administrative prefix that came over https
 * spends first, before its token is checked and before its path is matched,
 * from the budget of the address Cloudflare saw it come from
 * (`CF-Connecting-IP`) — of its /64, for an IPv6 client, which can send from
 * any address of it (clientOf).
 *
 * Counting only the requests that fail would not slow guessing down: a right
 * guess answers 200 and would never be counted. Counting after the match
 * would leave the paths no route takes, which answer 404, free to enumerate.
 * An operator and a monitor polling the status fit inside the budget many
 * times over; a guess at a token at that pace gets nowhere.
 *
 * The platform's limiter counts approximately. Cloudflare's Rate Limiting
 * page (last updated Nov 12, 2026): "Rate limits are approximate and apply
 * separately in each Cloudflare location. Requests can exceed your configured
 * limit while counts update in the background." Each check reads a count
 * kept where it runs, so requests at an even pace are refused once past the
 * budget, while a burst faster than the counts are brought up to date gets
 * more through — about twice the budget, in a test — and is then refused only
 * in part until they settle. That is enough: a token made as the runbook says
 * is 32 random bytes, and twice the guesses come no nearer to one. A strict
 * count would take a Durable Object in front of every administrative request.
 */
async function limitAddress(env: Env, request: Request): Promise<void> {
  const address = request.headers.get('cf-connecting-ip');
  const key     = `registry-admin-auth:${address === null || address.length === 0 ? NO_ADDRESS : clientOf(address)}`;
  const allowed = await env.REGISTRY_ADMIN_AUTH_RATE_LIMITER.limit({ key });
  if (!allowed.success) {
    throw rateLimited(`too many administrative requests from this address`);
  }
}

/*
 * The limiter key names the credential, never the token: `fingerprint` is a
 * prefix of the token's SHA-256, which distinguishes two configured tokens
 * without carrying either one into a key that is logged and counted. Its
 * counts are as approximate as the address's (limitAddress).
 */
async function limit(env: Env, fingerprint: string, family: string): Promise<void> {
  const allowed = await env.REGISTRY_ADMIN_RATE_LIMITER.limit({ key: `registry-admin:${fingerprint}:${family}` });
  if (!allowed.success) {
    throw rateLimited(`too many ${family} requests with this token`);
  }
}

/*
 * The error an administrative sync answers with when its candidate failed its
 * checks. It would fail the same way again, so it is refused with the ids to
 * inspect it by rather than offered as something to retry.
 */
function syncFailure(result: Extract<InvocationResult, { kind: 'invalid' }>): ApiError {
  return new ApiError('UNPROCESSABLE', result.reason, {
    syncRunId:         result.runId,
    registryVersionId: result.versionId,
  });
}

/*
 * What an administrative sync answers with when the invocation did not fail:
 * the run's status, and for one that completed, what it produced. A held
 * candidate completed its import as one that validated did, and says that it
 * is held, and how many of its checks failed.
 */
function syncAnswer(result: Exclude<InvocationResult, { kind: 'invalid' }>): {
  status:        'idle' | 'running' | 'completed',
  outcome:       SyncOutcome | null,
  heldForReview: boolean,
  checksFailed:  number,
} {
  switch (result.kind) {
    case 'idle':
    case 'running':
      return { status: result.kind, outcome: null, heldForReview: false, checksFailed: 0 };
    case 'held':
      return { status: 'completed', outcome: 'imported', heldForReview: true, checksFailed: result.checksFailed };
    case 'imported':
      return { status: 'completed', outcome: 'imported', heldForReview: false, checksFailed: 0 };
    case 'unchanged':
      return { status: 'completed', outcome: 'no_change', heldForReview: false, checksFailed: 0 };
  }
}

/*
 * Starts or continues an import. A manual request may pin an explicit commit
 * or force a new attempt, and both require a reason: they are decisions, not
 * routine scheduling.
 *
 * `holdForReview` leaves the candidate open once no root is left to attempt,
 * so a market the source has added can be reviewed in place before anything
 * validates the version; a run that gave roots up leaves one that cannot
 * validate without them. `markets` bounds how much of the source this one
 * request imports.
 */
async function postSync(
  env: Env,
  body: Record<string, unknown>,
  { actor, requestId }: Pick<AdminContext, 'actor' | 'requestId'>,
): Promise<Response> {
  requireExactKeys(body, [ 'sourceCommitSha', 'forceNewAttempt', 'holdForReview', 'markets', 'reason' ]);

  const sourceCommitSha = body.sourceCommitSha;
  const forceNewAttempt = body.forceNewAttempt ?? false;
  const holdForReview   = body.holdForReview ?? false;
  const markets         = body.markets ?? MAX_MARKETS_PER_REQUEST;
  if (sourceCommitSha !== undefined && (typeof(sourceCommitSha) !== 'string' || !/^[0-9a-f]{40}$/.test(sourceCommitSha))) {
    throw new ApiError('BAD_REQUEST', `sourceCommitSha must be a 40 character commit sha`);
  }
  if (typeof(forceNewAttempt) !== 'boolean') {
    throw new ApiError('BAD_REQUEST', `forceNewAttempt must be a boolean`);
  }
  if (typeof(holdForReview) !== 'boolean') {
    throw new ApiError('BAD_REQUEST', `holdForReview must be a boolean`);
  }
  if (typeof(markets) !== 'number' || !Number.isInteger(markets) || markets < 1 || markets > MAX_MARKETS_PER_REQUEST) {
    throw new ApiError('BAD_REQUEST', `markets must be an integer from 1 to ${MAX_MARKETS_PER_REQUEST}`);
  }
  const request = {
    ...(sourceCommitSha === undefined ? {} : { sourceCommitSha: sourceCommitSha as string }),
    ...(forceNewAttempt ? { forceNewAttempt: true } : {}),
    ...(holdForReview ? { holdForReview: true } : {}),
    markets,
    requestedBy: actor,
  };
  /*
   * A routine sync has no decision to keep a reason with, and one that
   * continues a run has nowhere to keep it, so the reason is refused rather
   * than dropped where the audit would never show it.
   */
  if (body.reason !== undefined && !isExplicit(request)) {
    throw new ApiError('BAD_REQUEST', `a reason is taken only with sourceCommitSha, forceNewAttempt or holdForReview`);
  }
  /*
   * Holding a candidate open leaves the commit unimported until someone acts
   * on it, which is a decision like the other two. The importer asks the
   * same question, so what needs a reason here is also what it acts on at
   * once rather than at the next discovery.
   */
  const result = await runRegistrySync(
    env,
    isExplicit(request) ? { ...request, reason: requireReason(body) } : request,
    { requestId },
  ).catch((error: unknown) => {
    /*
     * A registry error is answered as the routes answer it everywhere: a
     * request the registry has to refuse, such as a commit the tracked ref
     * cannot reach, is the client's to fix. A database or a source that did
     * not answer, with no registry error to say so, is worth trying again
     * whatever it said: a 503, whose cause the line runRegistrySync logged
     * names. A fault is raised as it is, and answered 500.
     */
    if (!isRegistryError(error) && (isTransportFailure(error) || isUnreachable(error))) {
      throw new ApiError('UPSTREAM_UNAVAILABLE', `the import was interrupted by a service that did not answer`);
    }
    throw error;
  });

  if (result.kind === 'invalid') {
    throw syncFailure(result);
  }
  const { status, outcome, heldForReview, checksFailed } = syncAnswer(result);
  return jsonResponse({
    syncRunId:         result.runId ?? null,
    registryVersionId: result.versionId ?? null,
    status,
    outcome,
    processed:         result.processed,
    /*
     * How far the run has got, so a caller can see that an import which
     * answers `running` is making progress: how many roots the commit has,
     * how many are imported, and how many this invocation left to attempt.
     */
    expected:          result.expected ?? null,
    completed:         result.completed ?? null,
    outstanding:       result.outstanding ?? null,
    heldForReview,
    checksFailed,
    reason:            result.reason ?? null,
  }, {
    /*
     * 202 while the import has work left, which a later request continues;
     * 200 once this request is the answer: the import completed, or there
     * was nothing to do.
     */
    status: status === 'running' ? 202 : 200,
  });
}

function documentsOf(value: unknown, name: string): Array<[ string, unknown ]> {
  if (value === undefined) {
    return [];
  }
  if (typeof(value) !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError('BAD_REQUEST', `${name} must be an object keyed by what each overlay reviews`);
  }
  return Object.entries(value);
}

/*
 * `expectedDigests` is to a directory what `expectedDigest` is to one
 * document, keyed as the documents are: a chain id for a network, and
 * `chainId/deploymentKey` for a market, which no chain id can be. A document
 * it names nothing for is written whatever its scope holds. A key that names
 * no document of the request is refused, as a digest of the wrong shape is:
 * ignored, it would drop the precondition its sender relied on.
 */
function expectedDigestsOf(body: Record<string, unknown>, documents: string[]): Map<string, { expectedDigest: string | null }> {
  return new Map(documentsOf(body.expectedDigests, 'expectedDigests').map(([ key, digest ]) => {
    if (!documents.includes(key)) {
      throw new ApiError('BAD_REQUEST', `expectedDigests names ${key}, which this request has no overlay for`);
    }
    if (digest !== null && (typeof(digest) !== 'string' || !OVERLAY_DIGEST.test(digest))) {
      throw new ApiError('BAD_REQUEST', `expectedDigests.${key} must be null or the 64 hex characters of an overlay digest`);
    }
    return [ key, { expectedDigest: digest } ];
  }));
}

/*
 * The body of `PUT /versions/{id}/overlays`: network overlays keyed by chain
 * id, market overlays keyed by `chainId/deploymentKey`, what each was decided
 * against, and the one reason every audit event of the request is stored
 * with.
 *
 * A key spells its chain id the one way a path does (chainIdOf), so a key
 * names its scope as written: no two keys of one document review the same
 * network or market.
 */
function overlayDocuments(body: Record<string, unknown>, versionId: string, actor: string): OverlayDocuments {
  requireExactKeys(body, [ 'reason', 'networks', 'markets', 'expectedDigests' ]);
  const reason = requireReason(body);

  const networkDocuments = documentsOf(body.networks, 'networks');
  const marketDocuments  = documentsOf(body.markets, 'markets');
  const expected = expectedDigestsOf(body, [ ...networkDocuments, ...marketDocuments ].map(([ key ]) => key));

  const networks = networkDocuments.map(([ key, overlay ]) => ({
    chainId: chainIdOf(key),
    overlay,
    ...expected.get(key),
  }));
  const markets = marketDocuments.map(([ key, overlay ]) => {
    const market = parseMarketKey(key);
    if (market === null) {
      throw new ApiError('BAD_REQUEST', `${key} must name a market as chainId/deploymentKey`);
    }
    return { chainId: chainIdOf(market.chainId), deploymentKey: market.deploymentKey, overlay, ...expected.get(key) };
  });

  const count = networks.length + markets.length;
  if (count === 0 || count > MAX_OVERLAYS_PER_REQUEST) {
    throw new ApiError('BAD_REQUEST', `between 1 and ${MAX_OVERLAYS_PER_REQUEST} overlays are required`);
  }

  return { versionId, actor, reason, networks, markets };
}

const DECISION_FIELDS = {
  chainId: { must: 'must be a positive integer', valid: (value: unknown) => isChainId(value) },
  address: { must: 'must be an address',         valid: (value: unknown) => isAddress(value) },
  name:    { must: 'must be null or a string',   valid: (value: unknown) => value === undefined || value === null || typeof(value) === 'string' },
  flag:    { must: 'must be a boolean',          valid: (value: unknown) => typeof(value) === 'boolean' },
};

/*
 * A kind of decision list, as its review and apply take it: the members of
 * the body, the one that holds the rows, what the list is called, a row's
 * fields in the order they are checked, and the decision a valid row is. Two
 * rows about the same addresses on one chain are one decision.
 */
type DecisionListSpec<Listed extends { chainId: number }> = {
  bodyKeys:    string[],
  listKey:     string,
  what:        string,
  fields:      Array<[ keyof Listed & string, keyof typeof DECISION_FIELDS ]>,
  decisionOf:  (value: Record<string, unknown>, reason: string | null) => Listed,
  addressesOf: (decision: Listed) => Address[],
};

/*
 * A kind's list under the kind's own names, its rows under a member of their
 * own, so that no kind's review takes another's export. `retained` says
 * whether the kind's export also lists the decisions the active version does
 * not hold, which a list sent back carries and nothing reads.
 */
function listSpecOf<Listed extends { chainId: number }>(
  kind: { listOf: string, listKey: string, flag: keyof Listed & string },
  { retained, names, decisionOf, addressesOf }: Pick<DecisionListSpec<Listed>, 'decisionOf' | 'addressesOf'> & {
    retained: boolean,
    names:    DecisionListSpec<Listed>['fields'],
  },
): DecisionListSpec<Listed> {
  return {
    bodyKeys:    [ 'registryVersion', 'reason', kind.listKey, ...(retained ? [ 'retained' ] : []) ],
    listKey:     kind.listKey,
    what:        kind.listOf,
    fields:      [ [ 'chainId', 'chainId' ], ...names, [ kind.flag, 'flag' ] ],
    decisionOf,
    addressesOf,
  };
}

/*
 * The body of a list's review and apply (`POST /<the kind's list>/review`
 * and `/apply`): a list as the export answers it, edited. `registryVersion`
 * says where it was exported from and is not checked, since a decision
 * belongs to no version. Every problem of every row is reported at once, so a
 * file is fixed in one pass.
 */
function decisionListOf<Listed extends { chainId: number }>(
  body: Record<string, unknown>,
  spec: DecisionListSpec<Listed>,
): DecisionList<Listed> {
  requireExactKeys(body, spec.bodyKeys);
  const problems: string[] = [];
  const reason = optionalReason(body.reason, 'reason', problems);

  const rows = body[spec.listKey];
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_DECISIONS_PER_REQUEST) {
    throw new ApiError('BAD_REQUEST', `${spec.listKey} must be a list of 1 to ${MAX_DECISIONS_PER_REQUEST} decisions`);
  }

  const keys = [ ...spec.fields.map(([ name ]) => name), 'reason' ];
  const seen = new Map<string, number>();
  const decisions: Listed[] = [];
  rows.forEach((entry: unknown, index: number) => {
    const row = `row ${index + 1}`;
    if (typeof(entry) !== 'object' || entry === null || Array.isArray(entry)) {
      problems.push(`${row} must be an object`);
      return;
    }
    const value  = entry as Record<string, unknown>;
    const before = problems.length;

    const unexpected = Object.keys(value).filter(key => !keys.includes(key));
    if (unexpected.length > 0) {
      problems.push(`${row} has unexpected properties: ${unexpected.sort().join(', ')}`);
    }
    for (const [ name, field ] of spec.fields) {
      if (!DECISION_FIELDS[field].valid(value[name])) {
        problems.push(`${row}: ${name} ${DECISION_FIELDS[field].must}`);
      }
    }
    const rowReason = optionalReason(value.reason, `${row}: reason`, problems);
    if (problems.length > before) {
      return;
    }

    const decision  = spec.decisionOf(value, rowReason);
    const addresses = spec.addressesOf(decision);
    const key       = `${decision.chainId}:${addresses.join(':')}`;
    const first     = seen.get(key);
    if (first !== undefined) {
      problems.push(`${row} repeats row ${first} (chain ${decision.chainId}, ${addresses.join(', ')})`);
      return;
    }
    seen.set(key, index + 1);
    decisions.push(decision);
  });

  if (problems.length > 0) {
    throw new ApiError('BAD_REQUEST', `the list of ${spec.what} is invalid`, { problems });
  }
  return { reason, decisions };
}

async function routeAdmin(
  request: Request,
  env: Env,
  context: RegistryContext,
  pathname: string,
): Promise<Response | null> {
  // every request that came over https spends from its address's budget first, a path no route takes among them
  await limitAddress(env, request);

  const matching = ROUTES
    .map(entry => ({ ...entry, match: entry.pattern.exec(pathname) }))
    .filter(({ match }) => match !== null);
  if (matching.length === 0) {
    return null;
  }
  /*
   * Authentication comes before anything the answer could tell an anonymous
   * caller apart by: which verbs a path takes, and whether the version it
   * names exists, stay behind the token. Which paths exist does not — API.md
   * publishes them — so a path that is none of them answers 404 without a
   * token being asked for, as any unknown path does.
   */
  const credential = await authenticateAdmin(request, env);

  const route = matching.find(entry => entry.method === request.method);
  if (route === undefined) {
    // the allowed set is every verb the path takes, and the preflight
    throw methodNotAllowed(request.method, pathname, [ ...new Set(matching.map(entry => entry.method)), 'OPTIONS' ]);
  }

  /*
   * The role is checked once the verb is known, since one path takes verbs
   * of different roles, and before the token's own budget is spent: a route
   * the token may not call costs it nothing but the address's.
   */
  if (!allows(credential.role, route.role)) {
    throw refuseRole(credential, route.role);
  }

  await limit(env, credential.fingerprint, route.family);

  // a command records the token's name as its actor, wherever the audit keeps one
  const admin: AdminContext = { ...context, actor: credential.name };

  const [ , versionId, second, third ] = route.match!;
  const body = route.method === 'GET'
    ? {}
    : await readJsonObject(request, { maxBytes: BODY_BYTES[route.handler] ?? MAX_BODY_BYTES });

  switch (route.handler) {
    case 'status':
      /*
       * Whether the registry is healthy, in one answer: what is active, what
       * the cache holds, when the source was last checked, and which
       * candidates are waiting. A monitor polls this and alerts on `alerts`.
       */
      return jsonResponse(await registryStatus(env, cacheDepsOf(env, context.debug)));
    case 'sync':
      return await postSync(env, body, admin);
    case 'syncRun':
      return await getSyncRun(context, versionId!);
    case 'cancelSyncRun':
      requireExactKeys(body, [ 'reason' ]);
      return await cancelSyncRun(admin, versionId!, requireReason(body));
    case 'versions':
      return await getVersions(context, new URL(request.url).searchParams);
    case 'version':
      return await getVersionDetail(context, versionId!);
    case 'readNetworkOverlay':
      return await getNetworkOverlay(context, versionId!, chainIdOf(second!));
    case 'readMarketOverlay':
      return await getMarketOverlay(context, versionId!, chainIdOf(second!), third!);
    case 'changes':
      return await getChanges(context, versionId!);
    case 'validate':
      /*
       * Validation decides nothing: it checks the stored candidate and records
       * every check it ran, and not who asked for it, exactly as the scheduled
       * import does unattended. The decisions people make about a version,
       * each with its reason, are the approval and the activation.
       */
      requireExactKeys(body, []);
      return await postValidate(context, versionId!);
    case 'approve':
      requireExactKeys(body, [ 'reason', 'expectedActiveVersionId', 'expectedSnapshotChecksum' ]);
      return await postApproval(admin, versionId!, requireReason(body), registryConfig(env).approvalTtlSeconds, {
        expectedActiveVersionId:  requireExpectedActiveVersion(body),
        expectedSnapshotChecksum: requireExpectedSnapshotChecksum(body),
      });
    case 'activate':
      requireExactKeys(body, [ 'reason', 'expectedActiveVersionId' ]);
      return await postActivation(admin, versionId!, 'activate', requireReason(body), expectedActiveVersionOf(body));
    case 'rollback':
      requireExactKeys(body, [ 'reason', 'expectedActiveVersionId' ]);
      return await postActivation(admin, versionId!, 'rollback', requireReason(body), expectedActiveVersionOf(body));
    case 'networkOverlay':
      requireExactKeys(body, [ 'reason', 'overlay', 'expectedDigest' ]);
      return jsonResponse(await replaceNetworkOverlay(admin.db, {
        versionId: versionId!,
        chainId:   chainIdOf(second!),
        overlay:   body.overlay,
        actor:     admin.actor,
        reason:    requireReason(body),
        ...expectedDigestOf(body),
      }, feedReader(env)));
    case 'marketOverlay':
      requireExactKeys(body, [ 'reason', 'overlay', 'expectedDigest' ]);
      return jsonResponse(await replaceMarketOverlay(admin.db, {
        versionId:     versionId!,
        chainId:       chainIdOf(second!),
        deploymentKey: third!,
        overlay:       body.overlay,
        actor:         admin.actor,
        reason:        requireReason(body),
        ...expectedDigestOf(body),
      }, feedReader(env), creationReader(env)));
    case 'overlays':
      return jsonResponse(await replaceOverlays(admin.db, overlayDocuments(body, versionId!, admin.actor), feedReader(env), creationReader(env)));
    case 'tokenPolicies':
      // the first capture of a network route is a chain id, not a version id
      return await getTokenPolicies(context, versionId!);
    case 'decision':
      return await route.decision.read(context, route.match!);
    case 'setDecision': {
      /*
       * A decision changes what the API serves, so it carries a reason, and
       * the audit event stores it beside the actor.
       */
      const { flag } = route.decision;
      requireExactKeys(body, [ flag, 'reason' ]);
      const value = body[flag];
      if (typeof(value) !== 'boolean') {
        throw new ApiError('BAD_REQUEST', `${flag} must be a boolean`);
      }
      return await route.decision.set(admin, route.match!, { flag: value, reason: requireReason(body) });
    }
    case 'exportDecisions':
      return await route.decision.export(context);
    case 'reviewDecisions':
      return await route.decision.review(context, body);
    case 'applyDecisions':
      return await route.decision.apply(admin, body);
  }
}

export { ROUTES, overlayDocuments, routeAdmin, syncAnswer };
