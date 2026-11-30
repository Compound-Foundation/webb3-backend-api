import t, { Test } from 'tap';

import { randomUUID } from 'node:crypto';

import C3Api, { Env } from '../../../entrypoint.js';
import type { ActivationResultV1 } from '../../../lib/model/comet-registry.js';
import { sha256Hex } from '../../../src/http/bearer-auth.js';
import type { FieldChange, VersionChanges } from '../../../src/registry/changes.js';
import type { WebhookBody } from '../../../src/registry/notifications.js';
import { activateVersion } from '../../../src/registry/repository.js';
import type { RegistryStatus } from '../../../src/registry/status.js';

import { interleaved, lostAnswer, unreachableFrom } from '../../util/interleave.js';
import { activeRegistryDatabase } from '../../util/registry-database.js';
import type { RegistryDatabase } from '../../util/registry-database.js';
import { approveSeeded, loadRegistrySnapshotFixture, seedCandidate, snapshotChecksumOf, validateSeeded } from '../../util/registry-fixture.js';
import { makeTestEnv } from '../../util/test-env.js';

import '../../../shim/node-self.js';

/*
 * A move of the active version, or an approval, announced through the
 * worker's own entry point, as the runtime runs it: the command answers, and
 * the message is a task the invocation is kept alive for, which reads the
 * move or the approval back from its audit row and posts it. The webhook
 * here is the runtime's fetch standing in for its host, and the runtime's
 * invocation context is one that keeps the tasks it is handed, so a test
 * can wait for them.
 */
const ADMIN_TOKEN = 'registry-admin-token-for-tests';
// bob's, the admin who approves what alice switches on
const APPROVER    = 'registry-approver-token-for-tests';
const WEBHOOK     = 'https://hooks.slack.test/services/T0NOTIFY/B0NOTIFY/notifications-secret';
const SECRET      = /T0NOTIFY|B0NOTIFY|notifications-secret|hooks\.slack\.test/i;

const snapshot = loadRegistrySnapshotFixture();

async function envWith(registry: RegistryDatabase, overrides: Partial<Env> = {}): Promise<Env> {
  return makeTestEnv({
    MEMORY_CACHE_SEED:                'registry-notifications',
    ENVIRONMENT:                      'test',
    APP_DB:                           registry.db,
    COMET_REGISTRY_ADMIN_TOKENS:      JSON.stringify([
      { name: 'alice', sha256: await sha256Hex(ADMIN_TOKEN), role: 'admin', notAfter: null },
      { name: 'bob',   sha256: await sha256Hex(APPROVER),    role: 'admin', notAfter: null },
    ]),
    COMET_REGISTRY_WEBHOOK_URL:       WEBHOOK,
    REGISTRY_ADMIN_RATE_LIMITER:      { limit: async () => ({ success: true }) },
    REGISTRY_ADMIN_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides,
  });
}

// an invocation context that keeps what it is asked to see through
function invocation(): { execution: ExecutionContext, tasks: Array<Promise<unknown>> } {
  const tasks: Array<Promise<unknown>> = [];
  const execution = {
    waitUntil:              (task: Promise<unknown>) => { tasks.push(task); },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return { execution, tasks };
}

async function get(env: Env, path: string): Promise<Response> {
  return C3Api.fetch(new Request(`https://api.test.local${path}`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  }), env);
}

async function post(env: Env, path: string, body: unknown, execution?: ExecutionContext, token: string = ADMIN_TOKEN): Promise<Response> {
  return C3Api.fetch(new Request(`https://api.test.local${path}`, {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  }), env, execution);
}

type Failure = { requestId: string, details?: Record<string, unknown> };

// the error an answer carries
async function failureOf(answer: Response): Promise<Failure> {
  return (await answer.json() as { error: Failure }).error;
}

/*
 * Bob's approval of a version, recorded as the approve route records it but
 * without announcing it, for a test about the move that uses it.
 */
async function approved(registry: RegistryDatabase, versionId: string): Promise<{ id: string, actor: string, createdAt: string, expiresAt: string }> {
  const { id, actor, createdAt, expiresAt } = await approveSeeded(registry.db, versionId, 'bob');
  return { id, actor, createdAt, expiresAt };
}

type Posted = { url: string, redirect: string, body: WebhookBody };

/*
 * The runtime's fetch, standing in for the webhook's host: a request there is
 * kept and answered as `answer` says, and every other request goes out as it
 * would. `all` keeps every request the worker makes, wherever it goes.
 */
function webhook(t: Test, answer: () => Promise<Response> = async () => new Response('ok')): { posted: Posted[], all: string[] } {
  const posted: Posted[] = [];
  const all: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
    const request = new Request(input, init);
    all.push(request.url);
    if (new URL(request.url).hostname !== 'hooks.slack.test') {
      return original(request);
    }
    posted.push({ url: request.url, redirect: request.redirect, body: await request.json() as WebhookBody });
    return answer();
  }) as typeof globalThis.fetch;
  t.teardown(() => { globalThis.fetch = original; });
  return { posted, all };
}

function captureLogs(t: Test): string[] {
  const lines: string[] = [];
  const saved = { error: console.error, warn: console.warn, log: console.log, debug: console.debug };
  for (const level of [ 'error', 'warn', 'log', 'debug' ] as const) {
    console[level] = (...parameters: unknown[]) => { lines.push(`${level}: ${parameters.map(String).join(' ')}`); };
  }
  t.teardown(() => { Object.assign(console, saved); });
  return lines;
}

// a version of the next commit, which drops Scroll and renames Base and the Ethereum USDC market
async function seedNext(registry: RegistryDatabase): Promise<string> {
  const networks = structuredClone(snapshot.networks)
    .filter(network => network.chainId !== 534352)
    .map(network => network.chainId === 8453 ? { ...network, displayName: 'Base Mainnet' } : {
      ...network,
      markets: network.markets.map(market => market.deploymentKey === 'usdc' ? { ...market, displayName: 'USD Coin' } : market),
    });
  const { versionId } = await seedCandidate(registry.db, { ...snapshot, networks }, { versionId: randomUUID(), attempt: 2 });
  await validateSeeded(registry.db, versionId);
  return versionId;
}

// what GET …/changes answers, as a message summarizes it: which networks and markets, not how
function summaryOf(changes: VersionChanges): unknown {
  const scopes = (fields: FieldChange[]) => [ ...new Set(fields.map(field => field.scope)) ];
  return {
    networks: { added: changes.networks.added.map(entry => entry.chainId), removed: changes.networks.removed, changed: scopes(changes.networks.changed).map(Number) },
    markets:  {
      added:    changes.markets.added.map(market => market.scope),
      removed:  changes.markets.removed,
      changed:  scopes(changes.markets.changed),
      unserved: changes.markets.unserved.map(market => market.scope),
    },
  };
}

// what a promise settles to, or `still waiting` once `ms` have passed: a step that waits on the webhook fails rather than hangs
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'still waiting'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<'still waiting'>(resolve => { timer = setTimeout(() => resolve('still waiting'), ms); });
  try {
    return await Promise.race([ promise, waited ]);
  } finally {
    clearTimeout(timer);
  }
}

t.test('an activation answers without waiting for the webhook, and is then posted once', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  captureLogs(t);
  const next = await seedNext(registry);
  const env  = await envWith(registry);

  const changes = await (await get(env, `/registry/v1/admin/versions/${next}/changes`)).json() as VersionChanges & { comparedWith: string };
  t.equal(changes.comparedWith, registry.versionId, 'what switching it on changes, against the version on');

  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { posted } = webhook(t, async () => { await held; return new Response('ok'); });
  const { execution, tasks } = invocation();
  const approval = await approved(registry, next);

  const answer = await within(post(env, `/registry/v1/admin/versions/${next}/activate`, {
    reason: 'switch on the new commit', expectedActiveVersionId: registry.versionId,
  }, execution), 10_000);
  if (answer === 'still waiting') {
    t.fail('the activation waits for the webhook to answer');
    release();
    return;
  }
  t.equal(answer.status, 200, 'the activation answers while the webhook has not');
  const result = await answer.json() as ActivationResultV1;
  t.equal(tasks.length, 1, 'and leaves one task to the invocation');

  release();
  await Promise.all(tasks);
  t.equal(posted.length, 1, 'which posts one message');
  const { url, redirect, body } = posted[0]!;
  t.equal(url, WEBHOOK, 'to the webhook');
  t.equal(redirect, 'manual', 'and to no address a redirect names');

  type Detail = {
    version:     { id: string, sourceRepository: string, sourceCommitSha: string, snapshotChecksum: string },
    activations: Array<{ id: string, createdAt: string }>,
  };
  const [ target, replaced ] = await Promise.all([ next, registry.versionId ].map(async id => (
    await (await get(env, `/registry/v1/admin/versions/${id}`)).json() as Detail
  )));
  const refOf = ({ version }: Detail) => ({
    id:               version.id,
    sourceRepository: version.sourceRepository,
    sourceCommitSha:  version.sourceCommitSha,
    checksum:         version.snapshotChecksum,
  });
  t.same(body.registryEvent, {
    kind:            'activate',
    environment:     'test',
    at:              target!.activations[0]!.createdAt,
    actor:           'alice',
    reason:          'switch on the new commit',
    version:         refOf(target!),
    previousVersion: refOf(replaced!),
    activationId:    result.activationId,
    approval,
    changes:         summaryOf(changes),
  }, 'naming the move as its audit row does, the approval it used, and what changed as GET …/changes does');
  t.equal(target!.activations[0]!.id, result.activationId, 'the audit row the answer names');
  t.equal(refOf(target!).checksum, result.registryVersion.checksum, 'of the version the answer switched on');
  t.match(body.text, `[test] alice activated registry version ${next} (commit ${snapshot.registryVersion.sourceCommitSha.slice(0, 7)}) at ${target!.activations[0]!.createdAt}, replacing ${registry.versionId}, approved by bob. Markets: 0 added, 1 removed, 1 changed, 1 no longer served; networks: 0 added, 1 removed, 1 changed. Reason: "switch on the new commit"`,
    'and in the words the channel reads');
});

t.test('a rollback is posted as one, naming the version it left', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  captureLogs(t);
  const next = await seedNext(registry);
  const env  = await envWith(registry);
  const { posted } = webhook(t);

  const first = invocation();
  await approved(registry, next);
  t.equal((await post(env, `/registry/v1/admin/versions/${next}/activate`, { reason: 'switch on the new commit' }, first.execution)).status, 200,
    'a version is switched on');
  await Promise.all(first.tasks);

  const back = invocation();
  const answer = await post(env, `/registry/v1/admin/versions/${registry.versionId}/rollback`, {
    reason: 'the new commit broke the frontend', expectedActiveVersionId: next,
  }, back.execution);
  t.equal(answer.status, 200, 'and rolled back from');
  await Promise.all(back.tasks);

  t.equal(posted.length, 2, 'each move is posted');
  t.match(posted[1]!.body.registryEvent, {
    kind:            'rollback',
    actor:           'alice',
    reason:          'the new commit broke the frontend',
    version:         { id: registry.versionId },
    previousVersion: { id: next },
    activationId:    (await answer.json() as ActivationResultV1).activationId,
    approval:        null,
    changes:         {
      networks: { added: [ 534352 ], removed: [], changed: [ 8453 ] },
      markets:  { added: [ '534352/usdc' ], removed: [], changed: [ '1/usdc' ], unserved: [] },
    },
  }, 'with what going back changes against the version it left');
  t.match(posted[1]!.body.text, `alice rolled the registry back to version ${registry.versionId}`, 'and says so in its text');
});

t.test('the first activation of an environment is posted with nothing before it', async t => {
  const registry = await activeRegistryDatabase({ activate: false });
  t.teardown(() => registry.dispose());
  captureLogs(t);
  const env = await envWith(registry);
  const { posted } = webhook(t);
  const { execution, tasks } = invocation();
  await approved(registry, registry.versionId);

  const answer = await post(env, `/registry/v1/admin/versions/${registry.versionId}/activate`, {
    reason: 'first registry version', expectedActiveVersionId: null,
  }, execution);
  t.equal(answer.status, 200, 'the first activation answers');
  await Promise.all(tasks);

  t.equal(posted.length, 1, 'and is posted');
  t.equal(posted[0]!.body.registryEvent.previousVersion, null, 'it replaced nothing');
  t.same(posted[0]!.body.registryEvent.changes?.markets.added, [ '1/usdc', '1/usdt', '1/wbtc', '1/weth', '8453/aero', '534352/usdc' ],
    'and added every market');
  t.match(posted[0]!.body.text, ', with no version on before, approved by bob. Markets: 6 added', 'which its text says');
});

t.test('a move that changed nothing, or was refused, is not announced', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next = await seedNext(registry);
  const env  = await envWith(registry);
  const { posted } = webhook(t);

  for (const [ what, path, body, status ] of [
    [ 'an activation of the version on', `/registry/v1/admin/versions/${registry.versionId}/activate`, { reason: 'again' }, 200 ],
    [ 'a rollback to the version on', `/registry/v1/admin/versions/${registry.versionId}/rollback`, { reason: 'again' }, 200 ],
    [ 'a move decided against another version', `/registry/v1/admin/versions/${next}/activate`, { reason: 'late', expectedActiveVersionId: next }, 409 ],
    [ 'an activation nobody approved', `/registry/v1/admin/versions/${next}/activate`, { reason: 'alone' }, 409 ],
    [ 'a rollback to a version never on', `/registry/v1/admin/versions/${next}/rollback`, { reason: 'forward' }, 409 ],
    [ 'a version that does not exist', `/registry/v1/admin/versions/${randomUUID()}/activate`, { reason: 'unknown' }, 404 ],
    [ 'a body the route refuses', `/registry/v1/admin/versions/${next}/activate`, {}, 400 ],
  ] as const) {
    const { execution, tasks } = invocation();
    const answer = await post(env, path, body, execution);
    t.equal(answer.status, status, `${what} answers ${status}`);
    // a command that reached its write leaves a task, which finds nothing to announce once the write has answered
    await Promise.all(tasks);
    t.same(posted, [], 'and announces nothing');
  }
  t.same(posted, [], 'nothing is posted');
  t.notOk(lines.includes('error: registry notification failed'), 'nor given up');
  const status = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.notOk(status.alerts.includes('notification-failing'), 'nor raised');
});

/*
 * A command whose write the database made, but whose answer it lost, answers
 * 503, and is announced all the same, once: a move sent again is the no-op,
 * which is not announced. One whose write the database did not make is
 * announced nowhere, and raises nothing. Either answer names the move its
 * write may have made, and so does the line logged for it: the version's
 * detail lists it exactly when it was made.
 */
t.test('a move whose answer the database lost is announced once, and one it did not make is not', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next = await seedNext(registry);
  const { posted } = webhook(t);
  const move = { reason: 'switch on the new commit', expectedActiveVersionId: registry.versionId };
  await approved(registry, next);

  const unmade = await envWith(registry, { APP_DB: lostAnswer(registry.db, /INSERT INTO registry_activations/, false) });
  const failed = invocation();
  const unmadeAnswered = await post(unmade, `/registry/v1/admin/versions/${next}/activate`, move, failed.execution);
  t.equal(unmadeAnswered.status, 503, 'a move the database did not make, and could not say so, answers 503');
  const unmadeFailure = await failureOf(unmadeAnswered);
  t.type(unmadeFailure.details?.activationId, 'string', 'naming the move its write may have made');
  await Promise.all(failed.tasks);
  t.same(posted, [], 'and is not announced');
  const unlisted = await (await get(unmade, `/registry/v1/admin/versions/${next}`)).json() as { activations: Array<{ id: string }> };
  t.notOk(unlisted.activations.some(listed => listed.id === unmadeFailure.details?.activationId), 'which the version does not list');
  const status = await (await get(unmade, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.equal(status.active?.versionId, registry.versionId, 'since nothing went live');
  t.notOk(status.alerts.includes('notification-failing'), 'nor raised');
  t.notOk(lines.includes('error: registry notification failed'), 'nor logged as given up');

  const made = await envWith(registry, { APP_DB: lostAnswer(registry.db, /INSERT INTO registry_activations/, true) });
  const lost = invocation();
  const lostAnswered = await post(made, `/registry/v1/admin/versions/${next}/activate`, move, lost.execution);
  t.equal(lostAnswered.status, 503, 'a move the database made, but whose answer it lost, answers 503');
  const { requestId, details } = await failureOf(lostAnswered);
  await Promise.all(lost.tasks);
  t.ok(lines.some(line => line.includes('registryNotification') && line.includes(`requestId: '${requestId}'`)),
    'and its announcement is logged under the requestId its answer names');
  const detail = await (await get(made, `/registry/v1/admin/versions/${next}`)).json() as { activations: Array<{ id: string }> };
  t.equal(detail.activations.length, 1, 'though it was made');
  t.equal(details?.activationId, detail.activations[0]!.id, 'as the move its answer names');
  t.ok(lines.some(line => line.includes(`code: 'UPSTREAM_UNAVAILABLE'`) && line.includes(`requestId: '${requestId}'`)
    && line.includes(`activationId: '${detail.activations[0]!.id}'`)), 'which the line logged for the answer names too');
  t.equal(posted.length, 1, 'and it is announced');
  t.match(posted[0]!.body.registryEvent, { kind: 'activate', activationId: detail.activations[0]!.id, version: { id: next } },
    'by its audit row');

  const again = invocation();
  const repeated = await post(made, `/registry/v1/admin/versions/${next}/activate`, move, again.execution);
  t.equal(repeated.status, 200, 'sent again, it is answered');
  t.equal((await repeated.json() as ActivationResultV1).changed, false, 'as the no-op it now is');
  await Promise.all(again.tasks);
  t.equal(posted.length, 1, 'which is not announced again');
});

t.test('an approval whose answer the database lost is announced all the same, and one it did not make is not', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next = await seedNext(registry);
  const { posted } = webhook(t);
  const approval = {
    reason: 'read the changes', expectedActiveVersionId: registry.versionId,
    expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  };

  const unmade = await envWith(registry, { APP_DB: lostAnswer(registry.db, /INSERT INTO registry_approvals/, false) });
  const failed = invocation();
  const unmadeAnswered = await post(unmade, `/registry/v1/admin/versions/${next}/approve`, approval, failed.execution, APPROVER);
  t.equal(unmadeAnswered.status, 503, 'an approval the database did not make, and could not say so, answers 503');
  const unmadeFailure = await failureOf(unmadeAnswered);
  t.type(unmadeFailure.details?.approvalId, 'string', 'naming the approval its write may have given');
  await Promise.all(failed.tasks);
  t.same(posted, [], 'and is not announced');
  const unlisted = await (await get(unmade, `/registry/v1/admin/versions/${next}`)).json() as { approvals: Array<{ id: string }> };
  t.notOk(unlisted.approvals.some(listed => listed.id === unmadeFailure.details?.approvalId), 'which the version does not list');
  const status = await (await get(unmade, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.notOk(status.alerts.includes('notification-failing'), 'nor raised');
  t.notOk(lines.includes('error: registry notification failed'), 'nor logged as given up');

  const env = await envWith(registry, { APP_DB: lostAnswer(registry.db, /INSERT INTO registry_approvals/, true) });
  const lost = invocation();
  const lostAnswered = await post(env, `/registry/v1/admin/versions/${next}/approve`, approval, lost.execution, APPROVER);
  t.equal(lostAnswered.status, 503, 'an approval the database made, but whose answer it lost, answers 503');
  const { details } = await failureOf(lostAnswered);
  await Promise.all(lost.tasks);
  const detail = await (await get(env, `/registry/v1/admin/versions/${next}`)).json() as { approvals: Array<{ id: string }> };
  t.equal(detail.approvals.length, 1, 'though it was given');
  t.equal(details?.approvalId, detail.approvals[0]!.id, 'as the approval its answer names');
  t.equal(posted.length, 1, 'and it is announced');
  t.match(posted[0]!.body.registryEvent, { kind: 'approve', approval: { id: detail.approvals[0]!.id } }, 'by its own row');
});

/*
 * A command whose write the database did not confirm, and whose audit row it
 * then does not give back either, may or may not have been made: it is given
 * up as one that could not be read, and raised, under the version the
 * command named, whose detail tells whether it was made.
 */
t.test('a write whose answer was lost, and whose audit row cannot be read, is raised as one that may not have been made', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next = await seedNext(registry);
  const { all } = webhook(t);
  await approved(registry, next);
  const env = await envWith(registry);
  for (const [ what, path, body, token, write, read ] of [
    [ 'move', `/registry/v1/admin/versions/${next}/activate`, { reason: 'switch on the new commit', expectedActiveVersionId: registry.versionId },
      ADMIN_TOKEN, /INSERT INTO registry_activations/, /FROM registry_activations AS activation\s+JOIN registry_versions AS target/ ],
    [ 'approval', `/registry/v1/admin/versions/${next}/approve`, {
      reason: 'read the changes', expectedActiveVersionId: registry.versionId,
      expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
    }, APPROVER, /INSERT INTO registry_approvals/, /FROM registry_approvals AS approval\s+JOIN registry_versions AS target/ ],
  ] as const) {
    const down = unreachableFrom(lostAnswer(registry.db, write, false), read);
    const { execution, tasks } = invocation();
    const answered = await post({ ...env, APP_DB: down.db }, path, body, execution, token);
    t.equal(answered.status, 503, `the ${what}, its write unconfirmed, answers 503`);
    t.type((await failureOf(answered)).details?.[what === 'move' ? 'activationId' : 'approvalId'], 'string', 'naming what it may have made');
    t.equal(tasks.length, 1, 'and hands its announcement over');
    await Promise.all(tasks);
    down.heal();
    t.ok(lines.some(line => line.includes(`reason: 'the ${what} could not be read'`)), 'which is given up as one that could not be read');
    const status = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
    t.ok(status.alerts.includes('notification-failing'), 'and raised');
    t.match(status.notifications.failure, { kind: null, versionId: next, status: null, reason: `the ${what} could not be read` },
      'under the version its command named');
    t.equal(status.active?.versionId, registry.versionId, 'while active says nothing went live');
  }
  t.same(all, [], 'and nothing is posted');
});

/*
 * A command hands its announcement to the invocation before it awaits its
 * write: a client that hangs up during the write ends the request, and only
 * what the invocation holds outlives it. A database that lets the test look
 * in just before the write is made finds the announcement there already.
 */
t.test('a move and an approval are with the invocation before their write is made', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  captureLogs(t);
  const next = await seedNext(registry);
  const { posted } = webhook(t);

  const given = invocation();
  let atApproval: number | undefined;
  const approving = await envWith(registry, {
    APP_DB: interleaved(registry.db, /INSERT INTO registry_approvals/, async () => { atApproval = given.tasks.length; }),
  });
  t.equal((await post(approving, `/registry/v1/admin/versions/${next}/approve`, {
    reason: 'read the changes', expectedActiveVersionId: registry.versionId,
    expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  }, given.execution, APPROVER)).status, 200, 'bob approves the next version');
  t.equal(atApproval, 1, 'whose announcement was handed over before its write was made');
  await Promise.all(given.tasks);

  const moved = invocation();
  let atMove: number | undefined;
  const moving = await envWith(registry, {
    APP_DB: interleaved(registry.db, /INSERT INTO registry_activations/, async () => { atMove = moved.tasks.length; }),
  });
  t.equal((await post(moving, `/registry/v1/admin/versions/${next}/activate`, { reason: 'switch on the new commit' }, moved.execution)).status, 200,
    'alice switches it on');
  t.equal(atMove, 1, 'whose announcement was handed over before its write was made too');
  await Promise.all(moved.tasks);
  t.same(posted.map(({ body }) => body.registryEvent.kind), [ 'approve', 'activate' ], 'and both are posted');
});

/*
 * A command whose database stops answering before it sends its write made
 * nothing: it answers 503, and leaves nothing to announce, to give up or to
 * raise, though the database still does not answer when the task would read.
 * So does one whose write fails as it is built, before it is sent.
 */
t.test('a move or an approval that failed before its write was sent leaves nothing to announce or raise', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next = await seedNext(registry);
  const { all } = webhook(t);
  await approved(registry, next);
  // one environment, and so one namespace, that every request below shares, whatever database it reaches
  const env = await envWith(registry);

  // the move's read of the pointer is where the database stops answering
  const moving = unreachableFrom(registry.db, /AS moves/);
  const move = invocation();
  const moveAnswered = await post({ ...env, APP_DB: moving.db }, `/registry/v1/admin/versions/${next}/activate`, {
    reason: 'switch on the new commit', expectedActiveVersionId: registry.versionId,
  }, move.execution);
  t.equal(moveAnswered.status, 503, 'a move whose database stopped answering before its write answers 503');
  t.equal((await failureOf(moveAnswered)).details, undefined, 'naming no move, since it made none');
  await Promise.all(move.tasks);
  moving.heal();

  // the approval's own read of the version, after the route's, is
  const approving = unreachableFrom(registry.db, /FROM registry_versions WHERE id/, 1);
  const approval = invocation();
  const approvalAnswered = await post({ ...env, APP_DB: approving.db }, `/registry/v1/admin/versions/${next}/approve`, {
    reason: 'read the changes', expectedActiveVersionId: registry.versionId,
    expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  }, approval.execution, APPROVER);
  t.equal(approvalAnswered.status, 503, 'and so does an approval');
  t.equal((await failureOf(approvalAnswered)).details, undefined, 'naming no approval');
  await Promise.all(approval.tasks);
  approving.heal();

  // the statements of the write fail as they are prepared, and the database answers nothing after
  for (const [ what, path, body, token, write ] of [
    [ 'move', `/registry/v1/admin/versions/${next}/activate`, { reason: 'switch on the new commit', expectedActiveVersionId: registry.versionId },
      ADMIN_TOKEN, /INSERT INTO registry_activations/ ],
    [ 'approval', `/registry/v1/admin/versions/${next}/approve`, {
      reason: 'read the changes', expectedActiveVersionId: registry.versionId,
      expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
    }, APPROVER, /INSERT INTO registry_approvals/ ],
  ] as const) {
    const building = unreachableFrom(registry.db, write);
    const { execution, tasks } = invocation();
    const answered = await post({ ...env, APP_DB: building.db }, path, body, execution, token);
    t.equal(answered.status, 503, `the ${what} whose write failed as it was built answers 503`);
    t.equal((await failureOf(answered)).details, undefined, 'naming nothing');
    await Promise.all(tasks);
    building.heal();
  }

  t.same(all, [], 'nothing is posted');
  t.notOk(lines.includes('error: registry notification failed'), 'nor given up');
  const status = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.equal(status.active?.versionId, registry.versionId, 'nothing went live');
  t.notOk(status.alerts.includes('notification-failing'), 'and nothing is raised');
});

/*
 * A command whose write answered that it wrote nothing knows it made nothing:
 * a read after the write that fails answers 503, and leaves nothing to
 * announce, to give up or to raise, though the database does not answer the
 * task's read either.
 */
t.test('a move or an approval whose write answered that it wrote nothing leaves nothing to raise, whatever fails after it', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next = await seedNext(registry);
  const { all } = webhook(t);
  await approved(registry, next);
  const env = await envWith(registry);
  // the read of what is on, which a command makes after a write that took no row
  const after = /SELECT active_version_id FROM registry_state WHERE singleton_id = 1/;

  // an approval decided against no version on, while one is: its write takes no row
  const refusing = unreachableFrom(registry.db, after);
  const approval = invocation();
  const approvalAnswered = await post({ ...env, APP_DB: refusing.db }, `/registry/v1/admin/versions/${next}/approve`, {
    reason: 'read the changes', expectedActiveVersionId: null,
    expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  }, approval.execution, APPROVER);
  t.equal(approvalAnswered.status, 503, 'an approval whose write took no row, and whose read after it failed, answers 503');
  t.equal((await failureOf(approvalAnswered)).details, undefined, 'naming no approval, since it gave none');
  await Promise.all(approval.tasks);
  refusing.heal();

  // a move another one overtakes between its read and its write: its write moves nothing
  const overtaken = unreachableFrom(interleaved(registry.db, /INSERT INTO registry_activations/, async () => {
    await activateVersion(registry.db, { versionId: next, action: 'activate', actor: 'carol', reason: 'meanwhile' });
  }), after);
  const move = invocation();
  const moveAnswered = await post({ ...env, APP_DB: overtaken.db }, `/registry/v1/admin/versions/${next}/activate`, {
    reason: 'switch on the new commit', expectedActiveVersionId: registry.versionId,
  }, move.execution);
  t.equal(moveAnswered.status, 503, 'and so does a move another one overtook');
  t.equal((await failureOf(moveAnswered)).details, undefined, 'naming no move, since it made none');
  await Promise.all(move.tasks);
  overtaken.heal();

  t.same(all, [], 'nothing is posted');
  t.notOk(lines.includes('error: registry notification failed'), 'nor given up');
  const status = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.notOk(status.alerts.includes('notification-failing'), 'nor raised');
});

t.test('with no webhook set, a move is answered and nothing leaves the worker', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  captureLogs(t);
  const next = await seedNext(registry);
  const env  = await envWith(registry);
  delete env.COMET_REGISTRY_WEBHOOK_URL;
  const { all } = webhook(t);
  const { execution, tasks } = invocation();
  await approved(registry, next);

  t.equal((await post(env, `/registry/v1/admin/versions/${next}/activate`, { reason: 'quietly' }, execution)).status, 200,
    'the move is answered');
  await Promise.all(tasks);
  t.same(all, [], 'and no request is made');
});

/*
 * A webhook that refuses or fails is the log's to say, and the status's: the
 * command it follows has answered. Neither may name the webhook, whose URL is
 * a credential, in the spelling it was configured in or the one the runtime
 * parses it to — with every scope and level of the log switched on.
 */
t.test('a webhook that refuses or fails leaves the move answered, the log without its URL, and the status raised', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next  = await seedNext(registry);
  const env   = await envWith(registry, {
    COMET_REGISTRY_WEBHOOK_URL: 'https://HOOKS.Slack.TEST:443/services/T0NOTIFY/B0NOTIFY/notifications-secret',
    DEBUG:                      'fetch,all',
    DEBUG_LEVEL:                'debug',
  });

  let answers: () => Promise<Response> = async () => new Response(`<p>no_service: ${WEBHOOK}</p>`, { status: 404 });
  const { posted } = webhook(t, () => answers());

  const refused = invocation();
  await approved(registry, next);
  const activated = await post(env, `/registry/v1/admin/versions/${next}/activate`, { reason: 'switch on the new commit' }, refused.execution);
  t.equal(activated.status, 200, 'a move the webhook refuses is answered as made');
  const { activationId } = await activated.json() as ActivationResultV1;
  await Promise.all(refused.tasks);
  t.equal(posted.length, 1, 'once');
  t.ok(lines.includes('error: registry notification failed'), 'and the log says it was not announced');
  t.match(lines[lines.indexOf('error: registry notification failed') + 1], /requestId: '[0-9a-f-]{36}'/,
    'under a requestId');

  const status = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.ok(status.alerts.includes('notification-failing'), 'the status raises it');
  t.match(status.notifications, {
    webhook: 'on',
    failure: { activationId, approvalId: null, kind: 'activate', versionId: next, status: 404, reason: 'the webhook answered 404' },
  }, 'naming the move, and what the webhook answered');

  answers = async () => { throw new TypeError(`fetch failed: ${WEBHOOK}`); };
  const failed = invocation();
  t.equal((await post(env, `/registry/v1/admin/versions/${registry.versionId}/rollback`, { reason: 'go back' }, failed.execution)).status, 200,
    'a move whose request fails is answered as made too');
  await Promise.all(failed.tasks);
  t.equal(posted.length, 2, 'and is not sent again');
  t.match((await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus).notifications.failure,
    { kind: 'rollback', status: null, reason: 'the request failed' }, 'and the status names the move given up last');

  answers = async () => new Response('ok');
  const sent = invocation();
  await approved(registry, next);
  t.equal((await post(env, `/registry/v1/admin/versions/${next}/activate`, { reason: 'once more' }, sent.execution)).status, 200,
    'once the webhook takes messages again');
  await Promise.all(sent.tasks);
  const healthy = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.notOk(healthy.alerts.includes('notification-failing'), 'the next move announced clears the alert');
  t.equal(healthy.notifications.failure, null, 'and the record');

  t.notOk(lines.some(line => SECRET.test(line)), 'and no line logged names the webhook, in either spelling, nor its path');
});

/*
 * An approval is announced once it is given, so the channel most often hears
 * of a change before it goes live, and the move that uses it says whose it
 * was.
 */
t.test('an approval is announced once it is given, and the activation names it', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  captureLogs(t);
  const next = await seedNext(registry);
  const env  = await envWith(registry);
  const { posted } = webhook(t);

  const given = invocation();
  const answer = await post(env, `/registry/v1/admin/versions/${next}/approve`, {
    reason: 'read the changes', expectedActiveVersionId: registry.versionId,
    expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  }, given.execution, APPROVER);
  t.equal(answer.status, 200, 'bob approves the next version');
  const { approval } = await answer.json() as { approval: { id: string, createdAt: string, expiresAt: string } };
  t.equal(given.tasks.length, 1, 'which leaves one task to the invocation');
  await Promise.all(given.tasks);

  t.equal(posted.length, 1, 'that posts one message');
  t.match(posted[0]!.body.registryEvent, {
    kind:            'approve',
    environment:     'test',
    at:              approval.createdAt,
    actor:           'bob',
    reason:          'read the changes',
    version:         { id: next },
    previousVersion: { id: registry.versionId },
    activationId:    null,
    approval:        { id: approval.id, actor: 'bob', createdAt: approval.createdAt, expiresAt: approval.expiresAt },
    changes:         { networks: { removed: [ 534352 ] }, markets: { unserved: [ '534352/usdc' ] } },
  }, 'naming the version it approves, the one it was given against, and what switching it on would change');
  t.match(posted[0]!.body.text, `[test] bob approved registry version ${next} (commit ${snapshot.registryVersion.sourceCommitSha.slice(0, 7)}) at ${approval.createdAt} until ${approval.expiresAt}, against ${registry.versionId}. Markets: 0 added, 1 removed, 1 changed, 1 no longer served; networks: 0 added, 1 removed, 1 changed. Reason: "read the changes"`,
    'in the words the channel reads');

  const switched = invocation();
  t.equal((await post(env, `/registry/v1/admin/versions/${next}/activate`, { reason: 'switch on the new commit' }, switched.execution)).status, 200,
    'alice switches it on');
  await Promise.all(switched.tasks);
  t.equal(posted.length, 2, 'which is posted too');
  t.match(posted[1]!.body.registryEvent, { kind: 'activate', actor: 'alice', approval: { id: approval.id, actor: 'bob' } },
    'naming the approval it used');

  const refused = invocation();
  t.equal((await post(env, `/registry/v1/admin/versions/${next}/approve`, {
    reason: 'again', expectedActiveVersionId: next, expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  }, refused.execution, APPROVER)).status, 409, 'an approval refused — of the version on —');
  await Promise.all(refused.tasks);
  t.equal(posted.length, 2, 'is not announced');
});

/*
 * An approval whose message the webhook refuses is raised as a move's is, by
 * the approval: the channel may not have heard of a change before it goes
 * live.
 */
t.test('an approval the webhook refuses is raised by the approval until a later message is sent', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next  = await seedNext(registry);
  const env   = await envWith(registry);

  let answers: () => Promise<Response> = async () => new Response(`<p>no_service: ${WEBHOOK}</p>`, { status: 404 });
  const { posted } = webhook(t, () => answers());

  const refused = invocation();
  const answer  = await post(env, `/registry/v1/admin/versions/${next}/approve`, {
    reason: 'read the changes', expectedActiveVersionId: registry.versionId,
    expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  }, refused.execution, APPROVER);
  t.equal(answer.status, 200, 'an approval the webhook refuses is answered as given');
  const { approval } = await answer.json() as { approval: { id: string } };
  await Promise.all(refused.tasks);
  t.equal(posted.length, 1, 'once');

  const status = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.ok(status.alerts.includes('notification-failing'), 'the status raises it');
  t.match(status.notifications, {
    webhook: 'on',
    failure: { activationId: null, approvalId: approval.id, kind: 'approve', versionId: next, status: 404, reason: 'the webhook answered 404' },
  }, 'naming the approval, the version it approves, and what the webhook answered');

  answers = async () => new Response('ok');
  const sent = invocation();
  t.equal((await post(env, `/registry/v1/admin/versions/${next}/approve`, {
    reason: 'read them again', expectedActiveVersionId: registry.versionId,
    expectedSnapshotChecksum: await snapshotChecksumOf(registry.db, next),
  }, sent.execution, APPROVER)).status, 200, 'once the webhook takes messages again');
  await Promise.all(sent.tasks);
  const healthy = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.notOk(healthy.alerts.includes('notification-failing'), 'the next approval announced clears the alert');
  t.equal(healthy.notifications.failure, null, 'and the record');

  t.notOk(lines.some(line => SECRET.test(line)), 'and no line logged names the webhook');
});

t.test('an approval refused is not announced', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const lines = captureLogs(t);
  const next = await seedNext(registry);
  // a version imported and never validated
  const { versionId: draft } = await seedCandidate(registry.db, snapshot, { versionId: randomUUID(), attempt: 3 });
  const env  = await envWith(registry);
  const { all } = webhook(t);

  const on = registry.versionId;
  // each refused for its own fault alone: a snapshot it names is the version's own, but where a version has none
  const ofNext  = (await snapshotChecksumOf(registry.db, next))!;
  const ofOn    = (await snapshotChecksumOf(registry.db, on))!;
  const ofNone  = 'f'.repeat(64);
  for (const [ what, versionId, body, status ] of [
    [ 'one without a reason', next, { expectedActiveVersionId: on, expectedSnapshotChecksum: ofNext }, 400 ],
    [ 'one without expectedActiveVersionId', next, { reason: 'read', expectedSnapshotChecksum: ofNext }, 400 ],
    [ 'one without expectedSnapshotChecksum', next, { reason: 'read', expectedActiveVersionId: on }, 400 ],
    [ 'one with another property', next, { reason: 'read', expectedActiveVersionId: on, expectedSnapshotChecksum: ofNext, ttlSeconds: 60 }, 400 ],
    [ 'one of a version that does not exist', randomUUID(), { reason: 'read', expectedActiveVersionId: on, expectedSnapshotChecksum: ofNone }, 404 ],
    [ 'one of a version not validated', draft, { reason: 'read', expectedActiveVersionId: on, expectedSnapshotChecksum: ofNone }, 409 ],
    [ 'one of the version on', on, { reason: 'again', expectedActiveVersionId: on, expectedSnapshotChecksum: ofOn }, 409 ],
    [ 'one of another snapshot', next, { reason: 'read', expectedActiveVersionId: on, expectedSnapshotChecksum: ofNone }, 409 ],
    [ 'one decided against another version', next, { reason: 'late', expectedActiveVersionId: next, expectedSnapshotChecksum: ofNext }, 409 ],
  ] as const) {
    const { execution, tasks } = invocation();
    const answer = await post(env, `/registry/v1/admin/versions/${versionId}/approve`, body, execution, APPROVER);
    t.equal(answer.status, status, `${what} answers ${status}`);
    await Promise.all(tasks);
    t.same(all, [], 'and announces nothing');
  }
  t.same(all, [], 'and no request leaves the worker');
  t.notOk(lines.includes('error: registry notification failed'), 'nor is any given up');
  const status = await (await get(env, '/registry/v1/admin/status')).json() as RegistryStatus;
  t.notOk(status.alerts.includes('notification-failing'), 'nor raised');
});
