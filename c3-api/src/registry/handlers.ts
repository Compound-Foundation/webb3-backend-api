import {
  ActivationAction,
  Address,
  NetworkV1,
  RegistrySnapshotV1,
  ServedMarket,
  ServedNetwork,
  isAddress,
  marketKey,
  normalizeAddress,
} from '../../lib/model/comet-registry.js';

import { matchesIfNoneMatch } from '../http/conditional.js';
import { ApiError, noActiveVersion } from '../http/errors.js';
import { jsonResponse } from '../http/json.js';
import type { Log } from '../log.js';

import type { CachedSnapshot, PinnedVersion } from './cache.js';
import { RegistryUnavailable } from './cache.js';
import type { CollateralOfComet } from './collateral-decision-repository.js';
import type { CollateralMarks } from './collateral-decisions.js';
import { markedMarket, markedNetwork, markedRepresentation } from './collateral-decisions.js';
import type { RecordedKind } from './decision-records.js';
import { conflict } from './errors.js';
import type { TokenOfChain } from './token-policy-repository.js';
import { registryHeaders } from './version-headers.js';
import type { VersionRef } from './version-headers.js';
import {
  activateVersion,
  approveVersion,
  readActivations,
  readActiveVersionId,
  readMarket,
  readUnreviewed,
  readVersion,
  readVersionDecisions,
  readVersions,
} from './repository.js';
import { readNetworkOverlay, readVersionOverlays } from './overlay-store.js';
import { VERSION_STATUSES } from './rows.js';
import type { SyncRunItemRow, SyncRunRow } from './rows.js';
import { readChanges } from './changes.js';
import { isServed, servedNetworks } from './catalog.js';
import type { RegistryEvent } from './notifications.js';
import { overlayDigest, overlayOfMarket, parseMarketOverlay } from './overlay.js';
import { requireVersion, validateStoredVersion } from './admin.js';
import { syncRunSummary } from './status.js';
import { cancelRun, readRunWithItems } from './sync.js';

/*
 * The registry HTTP handlers. They resolve a version, shape the response, and
 * say which version answered; routing and authentication happen around them.
 *
 * Every successful read that resolved a version carries its id and checksum,
 * in headers and in the body, so a client can tell two snapshots apart
 * without parsing the whole payload. The one response that cannot is the
 * no-active 503: there is no version to name.
 */
type RegistryContext = {
  db:    D1Database,
  // the id the request is answered under, so a line logged about what it came to can name it
  requestId: string,
  /*
   * Where a failure that is not the caller's goes, and a degradation the
   * registry recovered from; the routes never return either.
   */
  debug: Pick<Log, 'error' | 'warn'>,
  /*
   * The active snapshot as the cache resolves it: from this isolate's memory
   * or from KV where the pointer D1 reports names a version they already
   * hold, and from the last good version where D1 did not answer at all.
   * Every public read of the active version goes through this, so all of
   * them are cached the same and every stale answer says so; an
   * administrative read that only needs the active version's id still asks
   * D1 directly, because it is asking what is true now.
   *
   * Each call reads the pointer again, so a handler asks once and answers
   * from the one version that call returned.
   */
  active: () => Promise<CachedSnapshot | null>,
  /*
   * A validated version by id, as the cache resolves it: the reference that
   * names its bytes first, so a client that already holds them is answered
   * from that alone, and the bytes only when they are sent.
   */
  version: (versionId: string) => Promise<PinnedVersion | null>,
  /*
   * Caches the bytes of a version that is not active yet. Serializing a
   * snapshot is the expensive half of answering, and after an activation
   * every isolate would pay it at once; a validated candidate is immutable,
   * so it is paid for here instead, while nobody is waiting.
   */
  warm: (versionId: string) => Promise<void>,
  /*
   * The decisions of every kind and every chain that the active reads mark
   * the collaterals of the active version with (collateral-decisions.ts):
   * read from D1, or during an outage from the record the Worker keeps of
   * each kind (decision-records.ts). `record` keeps a kind's record after a
   * command, by whether it `changed` a decision, and never fails the command.
   */
  marks:  () => Promise<{ marks: CollateralMarks, recorded: boolean }>,
  record: <Subject>(kind: RecordedKind<Subject>, changed: boolean) => Promise<void>,
  /*
   * Announces a change that went live, or an approval of one
   * (notifications.ts), once its command has written it. It returns at once:
   * the message is read and sent by a task the answer never waits for, and
   * nothing it meets fails the command.
   */
  notify: (event: RegistryEvent) => void,
};

/*
 * What an administrative command is given besides: the name of the token
 * that authenticated it, which every audit row the command writes records as
 * its actor. Only the admin router makes one, from the token it checked, so
 * nothing a request sends can name who it was.
 */
type AdminContext = RegistryContext & {
  actor: string,
};

const SCHEMA_VERSION = 1;

/*
 * The revision of what these routes send for a version. A body is the version
 * as this release presents it, and a release can change that for a version
 * that is already active: the one that stopped listing a network with no
 * served market did. A tag that named the version alone would then confirm,
 * with a 304, a copy an earlier release sent, for as long as that version
 * stays active; so a release that changes what a route sends for a version
 * that already exists moves this on.
 *
 * 5: the flags isDeprecated and isHidden.
 */
const REPRESENTATION_REVISION = 5;

/*
 * The strong ETag of one representation: schema version, the revision of what
 * is sent, what was asked for, the version id, and its checksum. It needs
 * nothing but the reference to the version, and for a read that marks
 * collaterals the flags it marks, so a conditional request is decided before
 * any of its bytes are read.
 *
 * The representation is part of it because these routes serve different
 * bodies from the same version. An ETag that named the version alone would
 * let a conditional request for one route be answered 304 while the client
 * holds another route's body, or a body marked by decisions since changed.
 */
function etagOf({ id, checksum }: VersionRef, representation: string): string {
  return `"v${SCHEMA_VERSION}-r${REPRESENTATION_REVISION}-${representation}-${id}-${checksum}"`;
}

function versionRef(snapshot: RegistrySnapshotV1): VersionRef {
  return { id: snapshot.registryVersion.id, checksum: snapshot.registryVersion.checksum };
}

/*
 * A cacheable snapshot response, honoring If-None-Match as RFC 9110 reads it
 * (matchesIfNoneMatch): `*`, a list of tags, and the weak form of this tag,
 * which is what a browser sends back for a response Cloudflare compressed.
 * The tag names everything the body is made of, so a matching ETag needs no
 * body at all, and the body is serialized only when it is sent.
 */
async function snapshotResponse(
  request: Request,
  ref: VersionRef,
  representation: string,
  body: () => unknown,
  { maxAge, staleFor }: { maxAge: number, staleFor?: number | null },
): Promise<Response> {
  const etag    = etagOf(ref, representation);
  /*
   * A stale answer is the version that was active when D1 last answered,
   * marked, where it marks collaterals, with the decisions last recorded, and
   * it must not be stored anywhere: not in a browser, not in a CDN, not under
   * a conditional request. It names its own age, so a client that cares can
   * refuse it.
   */
  const stale   = staleFor !== undefined && staleFor !== null;
  const headers = {
    'ETag':          etag,
    'Cache-Control': `public, max-age=${maxAge}`,
    // which a stale answer replaces with no-store, beside its age
    ...registryHeaders(ref, staleFor),
  };
  /*
   * A stale answer is never confirmed: a 304 tells a client the copy it
   * holds is still the current one, which is exactly what an answer the
   * database could not verify must not say.
   */
  if (!stale && matchesIfNoneMatch(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return jsonResponse(await body(), { headers });
}

/*
 * The version as the API serves it: without the markets it refuses to
 * resolve, and without the networks that leaves with none.
 *
 * A `disabled` market is part of the stored version, and an operator sees it
 * through the administrative routes, but no public read may offer one: the
 * market routes answer 404 for it and the request catalog does not
 * materialize it, so listing it would advertise something unusable.
 *
 * A network whose every market is disabled serves nothing. A chain the
 * source has just added arrives that way — under its canonical name, with
 * nothing about it reviewed — and listing it would offer a network nobody
 * decided to offer. A network whose markets are deprecated is still served,
 * because positions and history in them must stay reachable.
 */
function selectable(snapshot: RegistrySnapshotV1): Omit<RegistrySnapshotV1, 'networks'> & { networks: ServedNetwork[] } {
  return {
    ...snapshot,
    networks: servedNetworks(snapshot).map(({ network, markets }) => ({ ...network, markets })),
  };
}

async function activeSnapshot(context: RegistryContext): Promise<CachedSnapshot> {
  const active = await context.active();
  if (active === null) {
    throw noActiveVersion();
  }
  return active;
}

/*
 * The active snapshot and the decisions its collaterals are marked with, read
 * side by side. The version decides first: one that could not be read fails
 * the request, whatever the decisions did, and the decisions are taken
 * (`marking`) only once the version has selected what they mark, so a request
 * the version refuses — a chain id that is not one, a chain it does not hold,
 * a market it does not serve — is refused as it always has been. Only a
 * request the version answers fails for want of the decisions.
 *
 * Decisions that came from a record rather than from D1 stand in for an
 * outage only: beside the version D1 last named, whose age the answer gives,
 * so for no longer than the fallback window after D1 last named it. Beside a
 * version D1 named now the record would stand in for as long as D1 gave the
 * version and not the decisions, so the request fails as one does past the
 * window.
 */
async function activeWithDecisions(context: RegistryContext): Promise<{
  snapshot: RegistrySnapshotV1,
  // the decisions, and how stale an answer marked with them is; it throws what reading them failed with, or that a record stood beside a version D1 named now
  marking:  () => { marks: CollateralMarks, staleFor: number | null },
}> {
  const [ active, decisions ] = await Promise.allSettled([ activeSnapshot(context), context.marks() ]);
  if (active.status === 'rejected') {
    throw active.reason;
  }
  const { snapshot, staleFor } = active.value;
  return {
    snapshot,
    marking: () => {
      if (decisions.status === 'rejected') {
        throw decisions.reason;
      }
      const { marks, recorded } = decisions.value;
      if (recorded && staleFor === null) {
        throw new RegistryUnavailable(`the database named the version but did not give the collateral decisions`);
      }
      return { marks, staleFor };
    },
  };
}

// a chain's network as `snapshot` holds it: a served one in what the API serves (selectable)
function networkOf<Network extends NetworkV1>(snapshot: { networks: Network[] }, chainId: number): Network {
  const network = snapshot.networks.find(candidate => candidate.chainId === chainId);
  if (network === undefined) {
    throw new ApiError('NOT_FOUND', `chain ${chainId} is not part of the active registry`);
  }
  return network;
}

/*
 * A chain id has one spelling: decimal digits without a leading zero, no
 * larger than a number holds exactly, which is also the bound the schema puts
 * on every chain id it stores. `Number()` alone would read `0x1`, `01`, `1e0`
 * and `1.0` as chain 1 too, giving one resource many URLs, each cached on its
 * own. Every chain id a path or a document key carries is read here.
 */
const CHAIN_ID = /^[1-9][0-9]*$/;

function chainIdOf(value: string): number {
  const chainId = Number(value);
  if (!CHAIN_ID.test(value) || !Number.isSafeInteger(chainId)) {
    throw new ApiError('BAD_REQUEST', `${value} is not a chain id`);
  }
  return chainId;
}

/*
 * An address a path names, in any case. It is stored and answered lowercase,
 * as every address the registry holds.
 */
function addressOf(value: string): Address {
  if (!isAddress(value)) {
    throw new ApiError('BAD_REQUEST', `${value} is not an address`);
  }
  return normalizeAddress(value);
}

function tokenOfChain(chainId: string, tokenAddress: string): TokenOfChain {
  return { chainId: chainIdOf(chainId), tokenAddress: addressOf(tokenAddress) };
}

function collateralOf(chainId: string, cometAddress: string, tokenAddress: string): CollateralOfComet {
  return { chainId: chainIdOf(chainId), cometAddress: addressOf(cometAddress), tokenAddress: addressOf(tokenAddress) };
}

/*
 * A market is addressed by its Comet address. A disabled market is not
 * selectable, so it answers 404 even though it stays in the snapshot for
 * diagnostics; a deprecated one is still readable, because positions and
 * history in it must remain reachable.
 */
function marketOf(network: NetworkV1, address: string): ServedMarket {
  const comet  = addressOf(address);
  const market = network.markets.find(candidate => candidate.contracts.comet === comet);
  if (market === undefined || !isServed(market)) {
    throw new ApiError('NOT_FOUND', `no selectable market at ${comet} on chain ${network.chainId}`);
  }
  return market;
}

/*
 * Public reads. The convenience routes serve the same objects and the same
 * order as the bootstrap snapshot; none of them resolves "latest" on its own.
 *
 * The bootstrap snapshot and the market reads mark every collateral with
 * whether it is deprecated in its Comet, and whether it is hidden there, by
 * the decisions in force when they answer, and their tags name the flags they
 * carry (markedRepresentation). The flags are not part of the version, so the
 * version read by id, which serves the version as it was imported, carries
 * none.
 */
async function getActive(request: Request, context: RegistryContext, maxAge: number): Promise<Response> {
  const { snapshot, marking } = await activeWithDecisions(context);
  const { marks, staleFor } = marking();
  const served   = selectable(snapshot);
  const networks = served.networks.map(network => markedNetwork(network, marks));
  return snapshotResponse(request, versionRef(snapshot), markedRepresentation('snapshot', networks), () => ({
    ...served,
    networks,
  }), { maxAge, staleFor });
}

async function getNetworks(request: Request, context: RegistryContext, maxAge: number): Promise<Response> {
  const { snapshot, staleFor } = await activeSnapshot(context);
  return snapshotResponse(request, versionRef(snapshot), 'networks', () => ({
    registryVersion: versionRef(snapshot),
    // the summary omits markets, which the market routes serve
    networks: selectable(snapshot).networks.map(({ markets: _markets, ...network }) => network),
  }), { maxAge, staleFor });
}

async function getMarkets(request: Request, context: RegistryContext, chainId: string, maxAge: number): Promise<Response> {
  const { snapshot, marking } = await activeWithDecisions(context);
  // the same selectability rule the market route and the catalog apply
  const selected = networkOf(selectable(snapshot), chainIdOf(chainId));
  const { marks, staleFor } = marking();
  const network  = markedNetwork(selected, marks);
  const tagged   = markedRepresentation(`markets:${network.chainId}`, [ network ]);
  return snapshotResponse(request, versionRef(snapshot), tagged, () => ({
    registryVersion: versionRef(snapshot),
    chainId:         network.chainId,
    markets:         network.markets,
  }), { maxAge, staleFor });
}

async function getMarket(
  request: Request,
  context: RegistryContext,
  chainId: string,
  cometAddress: string,
  maxAge: number,
): Promise<Response> {
  const { snapshot, marking } = await activeWithDecisions(context);
  const network  = networkOf(snapshot, chainIdOf(chainId));
  const selected = marketOf(network, cometAddress);
  const { marks, staleFor } = marking();
  const market   = markedMarket(network.chainId, selected, marks);
  const tagged   = markedRepresentation(`market:${network.chainId}:${market.contracts.comet}`, [
    { chainId: network.chainId, markets: [ market ] },
  ]);
  return snapshotResponse(request, versionRef(snapshot), tagged, () => ({
    registryVersion: versionRef(snapshot),
    chainId:         network.chainId,
    market,
  }), { maxAge, staleFor });
}

/*
 * A retained validated version by id, so a session can refetch the exact
 * snapshot it pinned even after another version was activated.
 *
 * It is read through the cache as the active version is: a client that
 * already holds the version is answered 304 from the version's reference
 * alone, and the bytes come from this isolate or KV before D1. The route is
 * anonymous and the active version's id is in every response's headers, so
 * a request here must not cost D1 a hydration each time it is made.
 */
async function getVersion(request: Request, context: RegistryContext, versionId: string, maxAge: number): Promise<Response> {
  const version = await context.version(versionId);
  if (version === null) {
    throw new ApiError('NOT_FOUND', `no validated registry version with that id`);
  }
  return snapshotResponse(request, version.ref, 'snapshot', async () => {
    const snapshot = await version.snapshot();
    if (snapshot === null) {
      throw new ApiError('NOT_FOUND', `no validated registry version with that id`);
    }
    return selectable(snapshot);
  }, { maxAge });
}

/*
 * Administrative reads and commands. They never serve a cached body: an
 * operator asking about a candidate needs its current state.
 */
/*
 * Every version, newest first: what an operator reads to find the id of the
 * draft they are working on, or of the version to roll back to.
 *
 * It is a summary per version — what it was built from and what became of it
 * — and never a snapshot: a listing that carried the markets of every version
 * would be the largest response in the API and the least useful one.
 */
const MAX_VERSIONS = 100;

// the size of a page a listing is asked for: 20 unless `limit` says otherwise, and at most `max`
function pageLimit(query: URLSearchParams, max: number): number {
  const requested = query.get('limit');
  const limit     = requested === null ? 20 : Number(requested);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new ApiError('BAD_REQUEST', `limit must be an integer from 1 to ${max}`);
  }
  return limit;
}

async function getVersions(context: RegistryContext, query: URLSearchParams): Promise<Response> {
  const status = query.get('status') ?? undefined;
  if (status !== undefined && !(VERSION_STATUSES as readonly string[]).includes(status)) {
    throw new ApiError('BAD_REQUEST', `status must be one of ${VERSION_STATUSES.join(', ')}`);
  }

  const limit = pageLimit(query, MAX_VERSIONS);

  /*
   * A page past the first starts after the version `before` names: the
   * `next` of the page before it. A version that does not exist is not a
   * place in the listing, and is refused rather than answered as its end.
   */
  const before = query.get('before') ?? undefined;
  if (before !== undefined && await readVersion(context.db, before) === null) {
    throw new ApiError('NOT_FOUND', `before names no registry version`);
  }

  const { versions, activeVersionId, next } = await readVersions(context.db, {
    ...(status === undefined ? {} : { status }),
    ...(before === undefined ? {} : { before }),
    limit,
  });

  return jsonResponse({
    activeVersionId,
    next,
    versions: versions.map(version => ({
      id:               version.id,
      number:           version.number,
      status:           version.status,
      stage:            version.stage,
      attempt:          version.attempt,
      isActive:         version.is_active === 1,
      sourceRepository: version.source_repository,
      sourceCommitSha:  version.source_commit_sha,
      snapshotChecksum: version.snapshot_checksum,
      createdAt:        version.created_at,
      validatedAt:      version.validated_at,
      createdBy:        version.created_by,
    })),
  });
}

/*
 * Every move of the active version, newest first, a page at a time: the
 * history of what the registry served, whichever versions each move named.
 * The moves do not settle what a rollback restores, which goes back one step
 * from the version on (restorableFrom), so `rollbackTo` names it, as read
 * with the moves: the version POST …/rollback takes now, or null for none.
 */
const MAX_ACTIVATIONS = 100;

async function getActivations(context: RegistryContext, query: URLSearchParams): Promise<Response> {
  const limit   = pageLimit(query, MAX_ACTIVATIONS);
  const before  = query.get('before') ?? undefined;
  const history = await readActivations(context.db, { ...(before === undefined ? {} : { before }), limit });
  // as with the versions, a move that does not exist is not a place in the listing
  if (history === null) {
    throw new ApiError('NOT_FOUND', `before names no activation`);
  }
  return jsonResponse({ rollbackTo: history.rollbackTo, next: history.next, activations: history.activations });
}

async function getVersionDetail(context: RegistryContext, versionId: string): Promise<Response> {
  /*
   * one batch, so every part is of one moment: the validation and the
   * reviews are of the version its status describes, an approval's
   * activation is among the moves, and the stage is the one they give
   */
  const { version, validation, unreviewed, activations, approvals } = await readVersionDecisions(context.db, versionId);
  if (version === null) {
    throw new ApiError('NOT_FOUND', `no registry version with that id`);
  }
  return jsonResponse({
    version: {
      id:               version.id,
      number:           version.number,
      status:           version.status,
      stage:            version.stage,
      attempt:          version.attempt,
      sourceRepository: version.source_repository,
      sourceCommitSha:  version.source_commit_sha,
      sourceChecksum:   version.source_checksum,
      snapshotChecksum: version.snapshot_checksum,
      createdAt:        version.created_at,
      validatedAt:      version.validated_at,
      createdBy:        version.created_by,
    },
    validation,
    activations,
    approvals,
    /*
     * The networks and markets this version imported that nobody has
     * reviewed: disabled, with every capability off, until someone decides
     * how they are served. For the first version of an environment that is
     * everything; later it is whatever the source has added.
     */
    unreviewed,
  });
}

/*
 * One import run and its per-root checkpoints, read together, so its counts
 * and its roots come from one moment (readRunWithItems). The lease owner is a
 * secret that fences concurrent invocations, so it is never part of the
 * answer; the expiry is, because that is what tells an operator when the run
 * becomes resumable.
 */
async function getSyncRun(context: RegistryContext, syncRunId: string): Promise<Response> {
  const { run, items } = await readRunWithItems(context.db, syncRunId);
  if (run === null) {
    throw new ApiError('NOT_FOUND', `no sync run with that id`);
  }
  return syncRunResponse(run, items);
}

/*
 * What both sync run routes answer: the run read by id, or as a cancel left
 * it, listing what started it before how far it got, as it always has. The
 * literal keeps that order and this type keeps it whole: jsonResponse takes
 * any value, so it is the type that refuses an answer missing a field of
 * syncRunSummary. Every field is named, here and in syncRunSummary, so
 * neither owner a row carries leaves the worker.
 */
type SyncRunAnswer = ReturnType<typeof syncRunSummary> & {
  sourceCommitSha: SyncRunRow['source_commit_sha'],
  trackedRef:      SyncRunRow['tracked_ref'],
  triggerKind:     SyncRunRow['trigger_kind'],
  requestedBy:     SyncRunRow['requested_by'],
  reason:          SyncRunRow['reason'],
};

function syncRunResponse(run: SyncRunRow, items: SyncRunItemRow[]): Response {
  const {
    id, registryVersionId, status, outcome, startedAt, completedAt,
    failedCount, expectedCount, completedCount, lastError, leaseExpiresAt,
  } = syncRunSummary(run);
  const syncRun: SyncRunAnswer = {
    id, registryVersionId,
    sourceCommitSha: run.source_commit_sha,
    trackedRef:      run.tracked_ref,
    triggerKind:     run.trigger_kind,
    requestedBy:     run.requested_by,
    reason:          run.reason,
    status, outcome, leaseExpiresAt, expectedCount, completedCount, failedCount, lastError,
    startedAt, completedAt,
  };
  return jsonResponse({
    syncRun,
    items: items.map(item => ({
      rootPath:           item.root_path,
      upstreamNetworkKey: item.upstream_network_key,
      deploymentKey:      item.deployment_key,
      status:             item.status,
      attempts:           item.attempts,
      completedAt:        item.completed_at,
      lastError:          item.last_error,
      updatedAt:          item.updated_at,
    })),
  });
}

/*
 * Ends a run no invocation can finish (cancelRun), answered with the run as
 * the cancel left it. A run that has ended is refused, and so is one an
 * invocation holds, which may be importing into it, until its lease has run
 * out.
 */
async function cancelSyncRun(context: AdminContext, syncRunId: string, reason: string): Promise<Response> {
  const { cancelled, run, items } = await cancelRun(context.db, syncRunId, { actor: context.actor, reason });
  if (run === null) {
    throw new ApiError('NOT_FOUND', `no sync run with that id`);
  }
  if (!cancelled) {
    throw run.status !== 'running'
      ? conflict('SYNC_RUN_ENDED', `the sync run has already ended; it is ${run.status}`)
      : conflict('SYNC_RUN_HELD', `an invocation holds the sync run until ${run.lease_expires_at}; cancel it once that has passed`);
  }
  return syncRunResponse(run, items);
}

/*
 * What a version changes against the version that is on: the markets it adds
 * or drops, and every fact and decision of the others that differs.
 *
 * It answers for a candidate that is still importing as well, because that is
 * when an operator describes a market the source has added, and the facts the
 * import read for it are where that starts.
 * Without a version that is on, everything the version holds is added.
 */
async function getChanges(context: RegistryContext, versionId: string): Promise<Response> {
  const [ version, activeId ] = await Promise.all([
    requireVersion(context.db, versionId),
    readActiveVersionId(context.db),
  ]);

  return jsonResponse({
    versionId,
    status:           version.status,
    // the snapshot these changes are of, which an approval of them names; null until the version is validated
    snapshotChecksum: version.snapshot_checksum,
    comparedWith:     activeId,
    ...await readChanges(context.db, versionId, activeId),
  });
}

/*
 * The overlay of one market of a version, in the form its PUT takes. A market
 * nobody has reviewed answers with the provisional decisions its import
 * wrote, and says so.
 *
 * `digest` names the reviewed overlay, the one a PUT's `expectedDigest` is
 * compared with, and is null for a market nobody has reviewed: a change read
 * here and sent back with it is refused if the market changed in between.
 */
async function getMarketOverlay(
  context: RegistryContext,
  versionId: string,
  chainId: number,
  deploymentKey: string,
): Promise<Response> {
  const scope = marketKey(chainId, deploymentKey);
  // the one market, not every row of the version, and the version beside it
  const [ , market, unreviewed ] = await Promise.all([
    requireVersion(context.db, versionId),
    readMarket(context.db, versionId, { chainId, deploymentKey }),
    readUnreviewed(context.db, versionId),
  ]);
  if (market === null) {
    throw new ApiError('NOT_FOUND', `${scope} is not in this registry version`);
  }

  const overlay  = overlayOfMarket(market);
  const reviewed = !unreviewed.markets.includes(scope);
  return jsonResponse({
    versionId,
    scope,
    reviewed,
    digest: reviewed ? await overlayDigest(parseMarketOverlay(overlay, scope)) : null,
    overlay,
  });
}

/*
 * The same for one network. A network overlay is replaced whole, so a change
 * to it starts from what the version holds: one built from what another
 * version serves would drop every exception this one has and that one lacks.
 */
async function getNetworkOverlay(context: RegistryContext, versionId: string, chainId: number): Promise<Response> {
  const [ , network ] = await Promise.all([
    requireVersion(context.db, versionId),
    readNetworkOverlay(context.db, versionId, chainId),
  ]);
  if (network === null) {
    throw new ApiError('NOT_FOUND', `chain ${chainId} is not in this registry version`);
  }
  return jsonResponse({
    versionId,
    scope:    String(chainId),
    reviewed: network.reviewed,
    digest:   network.reviewed ? await overlayDigest(network.overlay) : null,
    overlay:  network.overlay,
  });
}

/*
 * Every overlay of a version in one document, keyed as PUT …/overlays takes
 * them: networks by chain id, markets by `chainId/deploymentKey`. Each is the
 * overlay the GET of its scope answers, and `digests`, keyed the same way,
 * holds the `digest` that GET answers, null for a scope nobody has reviewed,
 * whose overlay is the one its import wrote. A change to some of them is sent
 * back through PUT …/overlays with their digests as `expectedDigests`. It is
 * read in one batch (readVersionOverlays), so each digest is of the overlay
 * beside it.
 */
async function getOverlays(context: RegistryContext, versionId: string): Promise<Response> {
  const stored = await readVersionOverlays(context.db, versionId);
  if (stored === null) {
    throw new ApiError('NOT_FOUND', `no registry version with that id`);
  }

  const { networks } = stored;
  const markets = stored.markets.map(({ chainId, market, reviewed }) => ({
    scope:   marketKey(chainId, market.deploymentKey),
    overlay: overlayOfMarket(market),
    reviewed,
  }));
  const digests: Record<string, string | null> = {};
  for (const { chainId, overlay, reviewed } of networks) {
    digests[String(chainId)] = reviewed ? await overlayDigest(overlay) : null;
  }
  for (const { scope, overlay, reviewed } of markets) {
    digests[scope] = reviewed ? await overlayDigest(parseMarketOverlay(overlay, scope)) : null;
  }
  return jsonResponse({
    versionId,
    networks: Object.fromEntries(networks.map(({ chainId, overlay }) => [ String(chainId), overlay ])),
    markets:  Object.fromEntries(markets.map(({ scope, overlay }) => [ scope, overlay ])),
    digests,
  });
}

/*
 * A validation that ran answers 200 whatever it decided: an invalid version
 * is the outcome of the command, not a failure of it, and `version.status`
 * says which it is, beside the checks that decided it. A command that could
 * not run — the import still running, the candidate changed under it — is
 * answered in the error envelope, as every route answers a failure.
 */
async function postValidate(context: RegistryContext, versionId: string): Promise<Response> {
  const result = await validateStoredVersion(context.db, versionId);
  if (result.version.status === 'validated') {
    await context.warm(versionId);   // never throws: see the router
  }
  return jsonResponse({ version: result.version, changed: result.changed, summary: result.summary });
}

async function postActivation(
  context: AdminContext,
  versionId: string,
  action: ActivationAction,
  reason: string,
  expectation: { expectedActiveVersionId?: string | null } = {},
): Promise<Response> {
  // a version that does not exist is not a state conflict, and answers as every other route does
  await requireVersion(context.db, versionId);
  const result = await activateVersion(context.db, { versionId, action, actor: context.actor, reason, ...expectation });
  /*
   * A move that changed what is served is announced once its write has
   * answered; one that changed nothing, or was refused, is not, and neither is
   * one whose write failed — even one the database made but whose answer it
   * lost, which the version's detail lists. It is handed over before the
   * warm-up, so a client that hangs up meanwhile does not take it along.
   */
  if (result.changed && result.activationId !== null) {
    context.notify({ activationId: result.activationId, versionId });
  }
  /*
   * A rollback names a version that was validated long ago, and whose bytes
   * the hourly prune may have removed from KV: it keeps only the active
   * version, the one the pointer record names and the validated ones newer
   * than the active one (pruneSnapshots). So the warm-up happens here too:
   * the pointer has already moved, and the first request must not be the one
   * that rebuilds it.
   */
  await context.warm(result.registryVersion.id);
  return jsonResponse(result, { headers: registryHeaders(result.registryVersion) });
}

/*
 * Approves a validated version for an activation by somebody else, against
 * the version its giver read the changes against, which must still be on,
 * and of the snapshot those changes were of (approveVersion). Every request
 * records an approval of its own, and each one is announced once it is
 * given, as a move is: the channel most often hears that a change is on its
 * way before it goes live, though nothing holds the activation back until it
 * has (notifications.ts).
 */
async function postApproval(
  context: AdminContext,
  versionId: string,
  reason: string,
  ttlSeconds: number,
  expected: { expectedActiveVersionId: string | null, expectedSnapshotChecksum: string },
): Promise<Response> {
  // a version that does not exist is not a state conflict, and answers as every other route does
  await requireVersion(context.db, versionId);
  const approval = await approveVersion(context.db, { versionId, actor: context.actor, reason, ttlSeconds, ...expected });
  // announced once its write has answered, as a move is (postActivation)
  context.notify({ approvalId: approval.id, versionId });
  return jsonResponse({ approval });
}

export type { AdminContext, RegistryContext };

export {
  cancelSyncRun,
  chainIdOf,
  collateralOf,
  getActivations,
  getActive,
  getChanges,
  getMarket,
  getMarketOverlay,
  getMarkets,
  getNetworkOverlay,
  getNetworks,
  getOverlays,
  getSyncRun,
  getVersion,
  getVersions,
  getVersionDetail,
  postActivation,
  postApproval,
  postValidate,
  tokenOfChain,
};
