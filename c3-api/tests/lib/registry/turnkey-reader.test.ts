import t from 'tap';

import { randomUUID } from 'node:crypto';

import type { RegistryActivationMessageV1 } from '../../../lib/model/comet-registry.js';
import { typedDataOf } from '../../../src/registry/approval-message.js';
import { cachedSignedMessages, readSignedMessages } from '../../../src/registry/turnkey-reader.js';
import type { ReaderDeps, TurnkeyFetch } from '../../../src/registry/turnkey-reader.js';
import { OTHER_SIGNERS, TEST_SIGNERS, TEST_TURNKEY_KEY, fakeTurnkey, signatureOf } from '../../util/fake-turnkey.js';
import type { Activity, FakeTurnkey, TestSigner } from '../../util/fake-turnkey.js';

/*
 * The reader against the fake Turnkey, handed over as its fetch: what it
 * asks, how it pages, what it counts and what it skips. The routes that use
 * it are approvals.test.ts's.
 */
const NOW  = Date.UTC(2026, 11, 16, 12);
const TTL  = 86_400;
const [ FIRST, SECOND ] = TEST_SIGNERS as readonly [ TestSigner, TestSigner ];

function messageOf(versionId: string = randomUUID()): RegistryActivationMessageV1 {
  return {
    environment:       'test',
    versionId,
    schemaVersion:     1,
    servedChecksum:    `0x${'ab'.repeat(32)}`,
    previousVersionId: '',
    issuedAt:          Math.floor(NOW / 1000) - 60,
    notAfter:          Math.floor(NOW / 1000) - 60 + TTL,
  };
}

type Logged = Array<[ string, Record<string, unknown> ]>;

function depsOf(fetch: TurnkeyFetch): { deps: ReaderDeps, logged: Logged } {
  const logged: Logged = [];
  return {
    deps: {
      key:        TEST_TURNKEY_KEY,
      signers:    TEST_SIGNERS.map(({ address, subOrganizationId }) => ({ address, subOrganizationId })),
      ttlSeconds: TTL,
      debug:      { warn: (line: unknown, fields: unknown) => logged.push([ line as string, fields as Record<string, unknown> ]) },
      now:        () => NOW,
      fetch,
    },
    logged,
  };
}

function served(fake: FakeTurnkey): TurnkeyFetch {
  return request => fake.fetch(request);
}

// a copy of an activity under an id of its own, as another signing of the same message
function copyOf(activity: Activity, createdAt: number = NOW): Activity {
  return { ...activity, id: randomUUID(), createdAt: { seconds: String(Math.floor(createdAt / 1000)), nanos: '0' } };
}

t.test('each administrator is read in their sub-organization, stamped with the worker\'s key, and a message both signed is found', async t => {
  const fake    = fakeTurnkey();
  const message = messageOf();
  const first   = fake.sign(FIRST, message, { createdAt: NOW });
  fake.sign(FIRST, message, { createdAt: NOW - 1000 });
  const second  = fake.sign(SECOND, message, { createdAt: NOW });
  const { deps, logged } = depsOf(served(fake));

  const messages = await readSignedMessages(deps);
  t.same(fake.requests, [
    { organizationId: FIRST.subOrganizationId,  before: null, stamped: true },
    { organizationId: SECOND.subOrganizationId, before: null, stamped: true },
  ], 'one administrator after the other, each request stamped');
  t.equal(messages.length, 1, 'one message');
  t.same(messages[0]!.message, message, 'as signed');
  t.same(messages[0]!.signatures, [
    { signer: FIRST.address,  signature: signatureOf(FIRST, message).signature,  turnkeyActivityId: first.id },
    { signer: SECOND.address, signature: signatureOf(SECOND, message).signature, turnkeyActivityId: second.id },
  ].sort((left, right) => left.signer < right.signer ? -1 : 1), 'with one signature of each administrator, the newest, ordered by address');
  t.same(logged, [], 'and nothing to log');

  const refusing = fakeTurnkey({ publicKey: `02${'11'.repeat(32)}` });
  await t.rejects(readSignedMessages(depsOf(served(refusing)).deps), {
    name:    'TurnkeyUnavailable',
    message: `Turnkey answered 401 to the activities of ${FIRST.subOrganizationId}`,
  }, 'a Turnkey that does not take the stamp leaves the read unavailable, naming the status alone');

  // the worker's public key, with a private key that is not its own
  const { deps: mismatched } = depsOf(served(fakeTurnkey()));
  await t.rejects(readSignedMessages({ ...mismatched, key: { ...TEST_TURNKEY_KEY, privateKey: '22'.repeat(32) } }), {
    name:    'TurnkeyUnavailable',
    message: `Turnkey answered 401 to the activities of ${FIRST.subOrganizationId}`,
  }, 'as does a stamp made with a private key that is not the public key\'s');
});

t.test('pages go back to the oldest signing that can count, and no further', async t => {
  const fake    = fakeTurnkey();
  const message = messageOf();
  fake.sign(FIRST, message, { createdAt: NOW - 10_000 });
  // a full page of newer signings of another message, then the one sought on the next
  const other = fake.sign(FIRST, messageOf(), { createdAt: NOW });
  fake.activities.unshift(...Array.from({ length: 99 }, () => copyOf(other)));
  fake.sign(SECOND, message, { createdAt: NOW });
  const { deps } = depsOf(served(fake));

  const messages = await readSignedMessages(deps);
  t.same(fake.requests.map(({ organizationId, before }) => [ organizationId, before ]), [
    [ FIRST.subOrganizationId,  null ],
    [ FIRST.subOrganizationId,  fake.activities.filter(activity => activity.organizationId === FIRST.subOrganizationId)[99]!.id ],
    [ SECOND.subOrganizationId, null ],
  ], 'a full page is followed by the page before its last activity');
  t.ok(messages.some(found => found.message.versionId === message.versionId && found.signatures.length === 2), 'where the signing sought is');

  // the window: the TTL and the clock skew before now
  const window = deps.ttlSeconds + 300;
  const aged   = fakeTurnkey();
  const kept   = messageOf();
  const old    = messageOf();
  aged.sign(FIRST, kept, { createdAt: NOW - (window - 1) * 1000 });
  aged.sign(FIRST, old,  { createdAt: NOW - (window + 1) * 1000 });
  aged.sign(SECOND, old, { createdAt: NOW - (window + 1) * 1000 });
  const filler = aged.sign(FIRST, messageOf(), { createdAt: NOW });
  aged.activities.unshift(...Array.from({ length: 97 }, () => copyOf(filler)));
  const read = await readSignedMessages(depsOf(served(aged)).deps);
  t.same(aged.requests.map(({ organizationId }) => organizationId), [ FIRST.subOrganizationId, SECOND.subOrganizationId ],
    'a full page that reaches past the window is the last');
  t.ok(read.some(found => found.message.versionId === kept.versionId), 'a signing inside the window counts');
  t.notOk(read.some(found => found.message.versionId === old.versionId), 'and one before it does not');
});

t.test('paging that does not end, or goes back on itself, stops with a warning', async t => {
  const fake    = fakeTurnkey();
  const message = messageOf();
  const signed  = fake.sign(FIRST, message, { createdAt: NOW });
  fake.activities.push(...Array.from({ length: 1_100 }, () => copyOf(signed)));
  const { deps, logged } = depsOf(served(fake));
  const messages = await readSignedMessages(deps);
  t.equal(fake.requests.filter(({ organizationId }) => organizationId === FIRST.subOrganizationId).length, 10, 'ten pages at most');
  t.same(logged, [ [ 'registry approval signatures: read 10 pages without reaching the oldest that can count',
    { subOrganizationId: FIRST.subOrganizationId } ] ], 'and a warning that it stopped');
  t.equal(messages[0]?.signatures[0]?.turnkeyActivityId, signed.id, 'what it read counts');

  // every page the first administrator's first one
  const page    = fake.activities.slice(0, 100);
  const looping = depsOf(async () => Response.json({ activities: page }));
  t.same(await readSignedMessages(looping.deps), messages, 'a page that repeats the one before counts once');
  t.same(looping.logged.filter(([ line ]) => line === 'registry approval signatures: Turnkey paged unexpectedly'), [
    [ 'registry approval signatures: Turnkey paged unexpectedly', { subOrganizationId: FIRST.subOrganizationId } ],
    [ 'registry approval signatures: Turnkey paged unexpectedly', { subOrganizationId: SECOND.subOrganizationId } ],
  ], 'stops the paging of each administrator, with a warning');
});

t.test('an activity that is not a signing of an approval by the administrator is skipped, and logged once, saying why', async t => {
  const message  = messageOf();
  const fake     = fakeTurnkey();
  const template = fake.sign(FIRST, message, { createdAt: NOW });
  const intentOf = (activity: Activity) => activity.intent.signRawPayloadIntentV2 as Record<string, unknown>;
  const variant  = (change: (activity: Activity) => void): Activity => {
    const activity = structuredClone(template);
    activity.id = randomUUID();
    change(activity);
    return activity;
  };
  const { r, s, v } = signatureOf(OTHER_SIGNERS[0]!, message);
  const cases: Array<[ string, Activity ]> = [
    [ 'not a completed signing',                               variant(activity => { activity.status = 'ACTIVITY_STATUS_FAILED'; }) ],
    [ 'not of the administrator\'s sub-organization',          variant(activity => { activity.organizationId = SECOND.subOrganizationId; }) ],
    [ 'no intent or result of a signing',                      variant(activity => { activity.result = {}; }) ],
    [ 'signed with another key than the administrator\'s',     variant(activity => { intentOf(activity).signWith = SECOND.address; }) ],
    [ 'not EIP-712 typed data',                                variant(activity => { intentOf(activity).encoding = 'PAYLOAD_ENCODING_HEXADECIMAL'; }) ],
    [ 'not a registry activation message',                     variant(activity => {
      intentOf(activity).payload = JSON.stringify({ ...typedDataOf(message), primaryType: 'Mail' });
    }) ],
    [ 'its result is not a signature',                         variant(activity => { activity.result = { signRawPayloadResult: { r, s, v: '07' } }; }) ],
    [ 'its signature does not recover to the administrator\'s address', variant(activity => { activity.result = { signRawPayloadResult: { r, s, v } }; }) ],
    [ 'no id or instant',                                      variant(activity => { (activity as { createdAt: unknown }).createdAt = { seconds: 'now' }; }) ],
  ];
  const answer = async (request: Request) => {
    const { organizationId } = await request.json() as { organizationId: string };
    return Response.json({ activities: organizationId === FIRST.subOrganizationId ? cases.map(([ , activity ]) => activity) : [] });
  };
  const { deps, logged } = depsOf(answer);

  t.same(await readSignedMessages(deps), [], 'none counts');
  t.same(logged, cases.map(([ reason, activity ]) => [ 'registry approval signature skipped', {
    subOrganizationId: FIRST.subOrganizationId,
    activityId:        activity.id,
    reason,
  } ]), 'each is logged with its reason');
  await readSignedMessages(deps);
  t.equal(logged.length, cases.length, 'and once: a read that meets it again logs nothing');
});

t.test('a Turnkey that does not answer, or not with a list, leaves the read unavailable', async t => {
  const failures: Array<[ string, TurnkeyFetch, string ]> = [
    [ 'a 500',            async () => new Response('{"message":"secret detail"}', { status: 500 }), `Turnkey answered 500 to the activities of ${FIRST.subOrganizationId}` ],
    [ 'no JSON',          async () => new Response('<html>', { status: 200 }),                     `Turnkey answered the activities of ${FIRST.subOrganizationId} with something that is not JSON` ],
    [ 'no list',          async () => Response.json({ activities: {} }),                          `Turnkey answered the activities of ${FIRST.subOrganizationId} without a list of them` ],
    [ 'a failed request', async () => { throw new TypeError('fetch failed'); },                    `the request to Turnkey failed` ],
    [ 'two 429s',         async () => new Response('', { status: 429 }),                           `Turnkey answered 429 to the activities of ${FIRST.subOrganizationId}` ],
  ];
  for (const [ name, fetch, message ] of failures) {
    await t.rejects(readSignedMessages(depsOf(fetch).deps), { name: 'TurnkeyUnavailable', message }, name);
  }

  const deadlines: number[] = [];
  const { timeout } = AbortSignal;
  AbortSignal.timeout = (ms: number) => { deadlines.push(ms); return timeout.call(AbortSignal, 20); };
  t.teardown(() => { AbortSignal.timeout = timeout; });
  const hanging: TurnkeyFetch = request => new Promise((_, reject) => {
    // a timer of its own keeps the process up meanwhile, which the deadline's does not
    const held = setTimeout(() => undefined, 60_000);
    request.signal.addEventListener('abort', () => {
      clearTimeout(held);
      reject(request.signal.reason);
    }, { once: true });
  });
  await t.rejects(readSignedMessages(depsOf(hanging).deps),
    { name: 'TurnkeyUnavailable', message: 'Turnkey did not answer within 10 seconds' }, 'one that does not answer within the deadline');
  AbortSignal.timeout = timeout;
  t.same(deadlines, [ 10_000 ], 'one deadline of 10 seconds for the whole read');
});

t.test('the listing reuses what a read came to for half a minute, per registry, a failure too', async t => {
  const fake    = fakeTurnkey();
  fake.signAll(messageOf(), { createdAt: NOW });
  let now = NOW;
  const { deps } = depsOf(served(fake));
  const timed    = { ...deps, now: () => now };
  const registry = {};

  const first = await cachedSignedMessages(timed, registry);
  t.equal(fake.requests.length, 2, 'the first read asks each administrator');
  now += 29_000;
  t.equal(await cachedSignedMessages(timed, registry), first, 'a read within half a minute is the same');
  t.equal(fake.requests.length, 2, 'and asks nothing');
  await cachedSignedMessages(timed, {});
  t.equal(fake.requests.length, 4, 'another registry reads its own');

  now += 2_000;
  fake.status = 500;
  await t.rejects(cachedSignedMessages(timed, registry), { name: 'TurnkeyUnavailable' }, 'a read half a minute later asks again');
  t.equal(fake.requests.length, 5, 'stopping at the first answer that fails');
  fake.status = null;
  now += 29_000;
  await t.rejects(cachedSignedMessages(timed, registry), { name: 'TurnkeyUnavailable' }, 'a failure is reused for half a minute as well');
  t.equal(fake.requests.length, 5, 'asking nothing');
  now += 2_000;
  t.same(await cachedSignedMessages(timed, registry), first, 'and then read anew');
  t.equal(fake.requests.length, 7, 'asking each administrator');

  await cachedSignedMessages({ ...timed, ttlSeconds: TTL + 1 }, registry);
  t.equal(fake.requests.length, 9, 'as does a read with other settings');
});

/*
 * A read belongs to the request that started it, and one whose request was
 * cancelled may never settle: a listing made while it is under way reads for
 * itself rather than wait on it.
 */
t.test('a read under way is not shared: a listing made meanwhile reads for itself', async t => {
  const fake = fakeTurnkey();
  fake.signAll(messageOf(), { createdAt: NOW });
  let release: () => void = () => undefined;
  let reached: () => void = () => undefined;
  const held    = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  let asked     = 0;
  // the first request is answered only once released
  const { deps } = depsOf(async request => {
    if (asked++ === 0) {
      reached();
      await held;
    }
    return fake.fetch(request);
  });
  const registry = {};

  // the second read starts once the first waits: each read stamps its own requests,
  // and a stamp begun later can be done first, which would hold the second read instead
  const first  = cachedSignedMessages(deps, registry);
  await waiting;
  const second = await cachedSignedMessages(deps, registry);
  t.equal(second.length, 1, 'the second read answers while the first waits');
  release();
  t.same(await first, second, 'and the first, once answered, comes to the same');
  t.equal(asked, 4, 'each read asking each administrator');
});
