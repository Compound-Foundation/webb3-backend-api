import t, { Test } from 'tap';

import { randomUUID } from 'node:crypto';

import C3Api, { Env } from '../../../entrypoint.js';
import { sha256 } from '../../../lib/hash.js';
import type { RegistryActivationMessageV1, RegistryActivationV1 } from '../../../lib/model/comet-registry.js';
import { messageDigest, recoverSigner, typedDataOf } from '../../../src/registry/approval-message.js';
import { activateVersion, readSnapshot } from '../../../src/registry/repository.js';
import { SERVED_SCHEMA_VERSION, servedChecksum } from '../../../src/registry/served-form.js';

import { OTHER_SIGNERS, TEST_SIGNERS, fakeTurnkey, signatureOf, signerListOf } from '../../util/fake-turnkey.js';
import type { FakeTurnkey, TestSigner } from '../../util/fake-turnkey.js';
import { activeRegistryDatabase } from '../../util/registry-database.js';
import type { RegistryDatabase } from '../../util/registry-database.js';
import { seedCandidate, signSeeded, validateSeeded } from '../../util/registry-fixture.js';
import { makeTestEnv } from '../../util/test-env.js';

import '../../../shim/node-self.js';

/*
 * Switching a version on takes both administrators: each signs one message of
 * it in their own Turnkey sub-organization, and an activation by either finds
 * both signatures there and goes through. A rollback is one person's, as
 * break-glass, but goes back one step only: to the version the one on
 * replaced when it was last activated, if that is older. Whatever a move
 * wrote, a version is served only while the signatures it was switched on
 * with recover to the administrators. These tests hold the rules through the
 * worker, as a client meets them, against a fake Turnkey; each has a
 * database of its own, so no read of the signatures one test kept is another's.
 */
const ALICE  = 'registry-alice-token-for-tests';
const VIEWER = 'registry-viewer-token-for-tests';

const [ FIRST_SIGNER, SECOND_SIGNER ] = TEST_SIGNERS as [ TestSigner, TestSigner ];

async function envOf(registry: RegistryDatabase, overrides: Partial<Env> = {}): Promise<Env> {
  return makeTestEnv({
    MEMORY_CACHE_SEED:                'registry-approvals',
    COMET_REGISTRY_ADMIN_TOKENS:      JSON.stringify([
      { name: 'alice',  sha256: await sha256(ALICE),  role: 'admin',  notAfter: null },
      { name: 'viewer', sha256: await sha256(VIEWER), role: 'reader', notAfter: null },
    ]),
    REGISTRY_ADMIN_RATE_LIMITER:      { limit: async () => ({ success: true }) },
    REGISTRY_ADMIN_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
    APP_DB:                           registry.db,
    ...overrides,
  });
}

// an answer's body as JSON, whose fields each test reads as the route documents them
type Answer = {
  status:  number,
  headers: Headers,
  body:    Record<string, any> & { error?: { code: string, message: string, details?: { code?: string } } },
};

async function answerOf(response: Response): Promise<Answer> {
  return { status: response.status, headers: response.headers, body: await response.json() as Answer['body'] };
}

async function call(env: Env, method: 'GET' | 'POST', path: string, token: string, body?: unknown): Promise<Answer> {
  return answerOf(await C3Api.fetch(new Request(`https://api.test.local${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env));
}

// a public read, as any client makes it
async function read(env: Env, path: string): Promise<Answer> {
  return answerOf(await C3Api.fetch(new Request(`https://api.test.local${path}`), env));
}

const hashOf   = (env: Env, versionId: string) => call(env, 'GET', `/registry/v1/admin/versions/${versionId}/hash`, VIEWER);
const activate = (env: Env, versionId: string, body: unknown = { reason: 'switch it on' }) =>
  call(env, 'POST', `/registry/v1/admin/versions/${versionId}/activate`, ALICE, body);
const rollback = (env: Env, versionId: string, body: unknown = { reason: 'go back' }) =>
  call(env, 'POST', `/registry/v1/admin/versions/${versionId}/rollback`, ALICE, body);

// the status of an answer, and the registry's own code of a refusal, or the class of answer of any other
const codeOf = (answer: Answer) => [ answer.status, answer.body.error?.details?.code ?? answer.body.error?.code ];

const activeOf = (db: D1Database) => db.prepare(`SELECT active_version_id FROM registry_state`).first<string | null>('active_version_id');
const moves    = async (db: D1Database) => (await db.prepare(`SELECT COUNT(*) AS n FROM registry_activations`).first<number>('n')) ?? 0;

// the message the hash route offers, signed in Turnkey by `signers`
async function signOffered(env: Env, turnkey: FakeTurnkey, versionId: string, signers: readonly TestSigner[] = TEST_SIGNERS): Promise<RegistryActivationMessageV1> {
  const offered = await hashOf(env, versionId);
  if (offered.status !== 200) {
    throw new Error(`no message of ${versionId} was offered: ${offered.status} ${offered.body.error?.message}`);
  }
  const message = offered.body.message as RegistryActivationMessageV1;
  for (const signer of signers) {
    turnkey.sign(signer, message);
  }
  return message;
}

// signed by both administrators and activated, as the console does it
async function switchOn(env: Env, turnkey: FakeTurnkey, versionId: string): Promise<void> {
  await signOffered(env, turnkey, versionId);
  const activated = await activate(env, versionId);
  if (activated.status !== 200) {
    throw new Error(`${versionId} was not switched on: ${activated.status} ${activated.body.error?.message}`);
  }
}

/*
 * A database whose fixture version is validated, and on if `activate` says
 * so, a fake Turnkey in place of the real one, and the worker's environment
 * over both. Each further version is a later attempt than the one before, so
 * the order a rollback goes back in is the order they were made in.
 */
async function setUp(t: Test, { activate = false }: { activate?: boolean } = {}) {
  const registry = await activeRegistryDatabase({ activate });
  t.teardown(() => registry.dispose());
  const turnkey = fakeTurnkey();
  turnkey.install(t);
  let attempt = 1;
  const version = async (): Promise<string> => {
    const { versionId } = await seedCandidate(registry.db, registry.snapshot, { versionId: randomUUID(), attempt: ++attempt });
    await validateSeeded(registry.db, versionId);
    return versionId;
  };
  return { registry, turnkey, env: await envOf(registry), version };
}

// switched on as anyone who can write to D1 could, with a message `signers` signed
async function switchedOnBy(db: D1Database, versionId: string, signers: readonly TestSigner[]): Promise<void> {
  await activateVersion(db, {
    versionId, action: 'activate', actor: 'mallory', reason: 'by hand', approval: await signSeeded(db, versionId, {}, signers),
  });
}

function captureLogs(t: Test): string[] {
  const lines: string[] = [];
  const { error, warn, log } = console;
  console.error = (...parameters: unknown[]) => { lines.push(`error: ${parameters.map(String).join(' ')}`); };
  console.warn  = (...parameters: unknown[]) => { lines.push(`warn: ${parameters.map(String).join(' ')}`); };
  console.log   = (...parameters: unknown[]) => { lines.push(`log: ${parameters.map(String).join(' ')}`); };
  t.teardown(() => {
    console.error = error;
    console.warn  = warn;
    console.log   = log;
  });
  return lines;
}

// the fields logged with each line that says this: the logger writes them as the next line
function fieldsOf(lines: string[], line: string): string[] {
  return lines.flatMap((each, index) => each === line ? [ lines[index + 1] ?? '' ] : []);
}

t.test('the hash route offers a message of the version, and an activation needs both administrators to have signed it', async t => {
  const { registry, turnkey, env } = await setUp(t);
  const first  = registry.versionId;
  const served = await registry.db.prepare(`SELECT served_checksum FROM registry_versions WHERE id = ?1`).bind(first).first<string>('served_checksum');

  const before  = Math.floor(Date.now() / 1000);
  const offered = await hashOf(env, first);
  t.equal(offered.status, 200, 'a token that only reads may read it');
  const message = offered.body.message as RegistryActivationMessageV1;
  t.same({ ...message, issuedAt: 0, notAfter: 0 }, {
    environment:       'test',
    versionId:         first,
    schemaVersion:     SERVED_SCHEMA_VERSION,
    servedChecksum:    `0x${served}`,
    previousVersionId: '',
    issuedAt:          0,
    notAfter:          0,
  }, 'a new message of the version as validation recorded what it serves, replacing nothing');
  t.ok(message.issuedAt >= before && message.issuedAt <= before + 2, 'issued now');
  t.equal(message.notAfter - message.issuedAt, 86_400, 'and in force for the TTL');
  t.same(offered.body, { versionId: first, message, hash: messageDigest(message), signers: [], typedData: typedDataOf(message) },
    'with its hash, the typed data each administrator signs, and nobody having signed it yet');

  const unsigned = await activate(env, first);
  t.same(codeOf(unsigned), [ 403, 'APPROVAL_SIGNATURE_INVALID' ], 'an activation nobody signed is refused');
  t.match(unsigned.body.error?.message, `no administrator has signed a message of registry version ${first}`, 'saying so');

  turnkey.sign(FIRST_SIGNER, message);
  const half = await hashOf(env, first);
  t.same([ half.body.hash, half.body.signers ], [ messageDigest(message), [ FIRST_SIGNER.address ] ],
    'once one signs, the route offers that message, naming who signed it');
  const alone = await activate(env, first);
  t.same(codeOf(alone), [ 403, 'APPROVAL_SIGNATURE_INVALID' ], 'one signature is not enough');
  t.match(alone.body.error?.message, `the newest is signed by ${FIRST_SIGNER.address} alone`, 'and the refusal says whose there is');

  turnkey.sign(SECOND_SIGNER, message);
  const activated = await activate(env, first);
  t.equal(activated.status, 200, 'once both have signed, the activation goes through');
  t.match(activated.body, { action: 'activate', changed: true, targetVersionId: first, previousVersionId: null, approvalId: messageDigest(message) },
    'with the message they signed as its approval');
  t.ok(turnkey.requests.length > 0 && turnkey.requests.every(request => request.stamped), 'Turnkey was asked with stamped requests only');
  t.same([ ...new Set(turnkey.requests.map(request => request.organizationId)) ].sort(), [ 'test-sub-org-0', 'test-sub-org-1' ],
    'in each administrator\'s sub-organization');

  const active = await read(env, '/registry/v1/active');
  t.equal(active.status, 200, 'the version is served');
  const activation = active.body.activation as RegistryActivationV1;
  t.same(activation.message, message, 'with the message both signed');
  t.same(activation.signatures.map(signature => recoverSigner(messageDigest(message), signature)), TEST_SIGNERS.map(signer => signer.address).sort(),
    'and their signatures, which recover to the administrators, in the order of their addresses');
  t.match(active.headers.get('etag'), messageDigest(message), 'and its tag names the approval it was switched on with');

  const asked = turnkey.requests.length;
  const again = await activate(env, first);
  t.same([ again.status, again.body.changed, again.body.approvalId ], [ 200, false, null ], 'switching on the version on changes nothing');
  t.equal(turnkey.requests.length, asked, 'and asks Turnkey nothing');
});

t.test('a message is offered for a validated version that is not on, and nothing is approved by a token', async t => {
  const { registry, turnkey, env } = await setUp(t, { activate: true });

  t.same(codeOf(await hashOf(env, randomUUID())), [ 404, 'NOT_FOUND' ], 'a version that does not exist has none');
  const { versionId: importing } = await seedCandidate(registry.db, registry.snapshot, { versionId: randomUUID(), attempt: 2 });
  const draft = await hashOf(env, importing);
  t.same(codeOf(draft), [ 409, 'CANDIDATE_STATE_CONFLICT' ], 'nor a version still importing');
  t.match(draft.body.error?.message, 'only a validated version is signed; this one is importing');
  const on = await hashOf(env, registry.versionId);
  t.same(codeOf(on), [ 409, 'CANDIDATE_STATE_CONFLICT' ], 'nor the version on');
  t.match(on.body.error?.message, `registry version ${registry.versionId} is on already`);

  const approve = await call(env, 'POST', `/registry/v1/admin/versions/${importing}/approve`, ALICE, { reason: 'read it' });
  t.equal(approve.status, 404, 'and there is no route that approves with a token');
  t.same(turnkey.requests, [], 'none of which asks Turnkey');
});

t.test('an activation takes a reason, and nothing else', async t => {
  const { registry, turnkey, env, version } = await setUp(t, { activate: true });
  const next = await version();
  for (const [ what, body ] of [
    [ 'the version it expects to replace', { reason: 'switch it on', expectedActiveVersionId: registry.versionId } ],
    [ 'a checksum', { reason: 'switch it on', expectedSnapshotChecksum: 'a'.repeat(64) } ],
    [ 'no reason', {} ],
  ] as const) {
    t.equal((await activate(env, next, body)).status, 400, `a body with ${what} is refused`);
  }
  t.same(turnkey.requests, [], 'before Turnkey is asked');
});

/*
 * A message switches its version on once: the activation writes it as its
 * approval, and a move back makes switching the version on again a new
 * decision, which needs a new message.
 */
t.test('a message is used once, and a move back makes switching on again a new decision', async t => {
  const { registry, turnkey, env, version } = await setUp(t, { activate: true });
  const first  = registry.versionId;
  const second = await version();

  const message  = await signOffered(env, turnkey, second);
  t.equal(message.previousVersionId, first, 'a message names the version it replaces');
  const switched = await activate(env, second);
  t.same([ switched.status, switched.body.approvalId ], [ 200, messageDigest(message) ], 'it switches its version on');
  t.equal((await rollback(env, first)).status, 200, 'and one person goes back');

  const reused = await activate(env, second);
  t.same(codeOf(reused), [ 409, 'APPROVAL_REQUIRED' ], 'the message is not used again');
  t.match(reused.body.error?.message, `was issued before version ${second} was last switched on`, 'saying why');

  const offered = await hashOf(env, second);
  t.not(offered.body.hash, messageDigest(message), 'a new message is offered');
  t.same(offered.body.signers, [], 'which nobody has signed');
  for (const signer of TEST_SIGNERS) {
    turnkey.sign(signer, offered.body.message);
  }
  const again = await activate(env, second);
  t.same([ again.status, again.body.approvalId ], [ 200, offered.body.hash ], 'and once both sign it, the version goes on again');
});

t.test('a message signed against another version than the one on needs signing again', async t => {
  const { registry, turnkey, env, version } = await setUp(t, { activate: true });
  const first  = registry.versionId;
  const second = await version();
  const third  = await version();

  await signOffered(env, turnkey, second);
  await switchOn(env, turnkey, third);

  const late = await activate(env, second);
  t.same(codeOf(late), [ 409, 'CANDIDATE_STATE_CONFLICT' ], 'the message signed while the first was on is refused');
  t.match(late.body.error?.message, `the signed message replaces ${first}, and ${third} is on now; review the changes again and sign a new message`);
  t.equal((await hashOf(env, second)).body.message.previousVersionId, third, 'and the message offered now replaces the version on');
  t.equal(await activeOf(registry.db), third, 'nothing moved');
});

/*
 * A message counts only as it is: of this environment, of what the version
 * serves, in force now and for no longer than the TTL. Anything else is
 * refused, saying which field, and moves nothing.
 */
t.test('a message that ended, or is not of the version as it serves here, is refused', async t => {
  const { registry, turnkey, env, version } = await setUp(t, { activate: true });
  const second  = await version();
  const offered = (await hashOf(env, second)).body.message as RegistryActivationMessageV1;
  const now     = Math.floor(Date.now() / 1000);

  for (const [ what, fields, status, code, reason ] of [
    [ 'one that ended', { issuedAt: now - 7200, notAfter: now - 3600 }, 409, 'APPROVAL_REQUIRED', 'the signed message ended at' ],
    [ 'one of another environment', { environment: 'production' }, 422, 'APPROVAL_MISMATCH', `the signed message's environment is production, not test` ],
    [ 'one of other networks', { servedChecksum: `0x${'a'.repeat(64)}` }, 422, 'APPROVAL_MISMATCH',
      `the signed message's servedChecksum is not the checksum of what version ${second} serves` ],
    [ 'one in force for longer than the TTL', { notAfter: offered.issuedAt + 2 * 86_400 }, 422, 'APPROVAL_MISMATCH',
      `the signed message's notAfter is more than 86400 seconds after its issuedAt` ],
    [ 'one issued ahead of the worker\'s clock', { issuedAt: now + 3600, notAfter: now + 7200 }, 422, 'APPROVAL_MISMATCH',
      `the signed message's issuedAt is ahead of the worker's clock` ],
  ] as const) {
    turnkey.activities = [];
    turnkey.signAll({ ...offered, ...fields });
    const refused = await activate(env, second);
    t.same(codeOf(refused), [ status, code ], `${what} is refused`);
    t.match(refused.body.error?.message, reason, 'saying why');
  }
  t.equal(await activeOf(registry.db), registry.versionId, 'and nothing moved');
});

/*
 * Turnkey's answer only carries signatures: the worker recovers each itself,
 * against the address its own list names. One that recovers to anyone else
 * counts for nothing, and is logged by its activity.
 */
t.test('a signature that does not recover to its administrator counts for nothing, and is logged', async t => {
  const { turnkey, env, version } = await setUp(t, { activate: true });
  const logs    = captureLogs(t);
  const second  = await version();
  const message = (await hashOf(env, second)).body.message as RegistryActivationMessageV1;

  // an activity of the first administrator's sub-organization whose signature is another key's
  const forged = turnkey.sign(FIRST_SIGNER, message);
  const { r, s, v } = signatureOf(OTHER_SIGNERS[0]!, message);
  forged.result = { signRawPayloadResult: { r, s, v } };
  turnkey.sign(SECOND_SIGNER, message);

  const refused = await activate(env, second);
  t.same(codeOf(refused), [ 403, 'APPROVAL_SIGNATURE_INVALID' ], 'the activation is refused');
  t.match(refused.body.error?.message, `the newest is signed by ${SECOND_SIGNER.address} alone`, 'as signed by the other administrator alone');
  t.ok(fieldsOf(logs, 'warn: registry approval signature skipped').some(fields => fields.includes(`activityId: '${forged.id}'`)
    && fields.includes('its signature does not recover to the administrator\'s address')), 'and the activity is logged, saying why');
});

t.test('a Turnkey that does not answer is a 503 that moves nothing, and one that refuses once for its rate is asked again', async t => {
  const { registry, turnkey, env, version } = await setUp(t, { activate: true });
  captureLogs(t);
  const second = await version();
  await signOffered(env, turnkey, second);

  turnkey.status = 500;
  const refused = await activate(env, second);
  t.same([ refused.status, refused.body.error?.code ], [ 503, 'UPSTREAM_UNAVAILABLE' ], 'the activation is answered 503');
  t.equal(refused.body.error?.message, 'a service the registry depends on did not answer', 'naming no service');
  t.equal(refused.headers.get('retry-after'), null, 'with no time to retry after');
  t.equal(await activeOf(registry.db), registry.versionId, 'and nothing moved');
  t.equal((await hashOf(env, second)).status, 503, 'the hash route too');

  const listing = await call(env, 'GET', '/registry/v1/admin/versions', VIEWER);
  t.equal(listing.status, 200, 'while the version listing answers');
  t.equal(listing.body.signatures, 'unavailable', 'saying the signatures could not be read');
  t.equal(listing.body.versions.find((listed: { id: string }) => listed.id === second)?.stage, 'validated', 'and listing the version as validated');

  turnkey.status      = null;
  turnkey.rateLimited = 1;
  const asked     = turnkey.requests.length;
  const activated = await activate(env, second);
  t.equal(activated.status, 200, 'a request refused for the rate is asked once more, and the activation goes through');
  t.equal(turnkey.requests[asked]?.organizationId, turnkey.requests[asked + 1]?.organizationId, 'the same request, again');
});

/*
 * Where a version waiting to be switched on stands, as the listing and the
 * detail say it: `signing` once an administrator signed a message of it in
 * force, `approved` once both did. Each case has a database of its own: the
 * listing reuses a read of the signatures for half a minute.
 */
t.test('the version listing and detail say where a waiting version stands with its signatures', async t => {
  for (const [ signers, stage ] of [ [ [], 'validated' ], [ [ FIRST_SIGNER ], 'signing' ], [ TEST_SIGNERS, 'approved' ] ] as const) {
    await t.test(`signed by ${signers.length}`, async t => {
      const { turnkey, env, version } = await setUp(t, { activate: true });
      const next = await version();
      await signOffered(env, turnkey, next, signers);

      const listing = await call(env, 'GET', '/registry/v1/admin/versions', VIEWER);
      t.equal(listing.body.signatures, undefined, 'the signatures were read');
      t.equal(listing.body.versions.find((listed: { id: string }) => listed.id === next)?.stage, stage, `the version is ${stage}`);
      const detail = await call(env, 'GET', `/registry/v1/admin/versions/${next}`, VIEWER);
      t.same([ detail.body.signatures, detail.body.version.stage ], [ undefined, stage ], 'as its detail says');
    });
  }
});

/*
 * D1 holds no rule a signature can be checked by: whoever can write to it
 * could switch a version on with signatures of anyone. Serving checks them
 * again, and refuses such a version where it enforces; where it only
 * reports, the version is served, and the log says what failed.
 */
t.test('a version switched on with signatures that are not the administrators\' is not served', async t => {
  const { registry, env, version } = await setUp(t);
  const logs   = captureLogs(t);
  const forged = await version();
  await switchedOnBy(registry.db, forged, OTHER_SIGNERS);

  const refused = await read(env, '/registry/v1/active');
  t.same([ refused.status, refused.body.error?.code ], [ 503, 'REGISTRY_NOT_ACTIVE' ], 'the version is not served');
  t.ok(fieldsOf(logs, 'error: registry serve check failed').some(fields => fields.includes(`versionId: '${forged}'`)
    && fields.includes(`mode: 'enforce'`) && fields.includes('its signatures are not those of the administrators')), 'and the log says why');

  const reporting = await envOf(registry, { COMET_REGISTRY_SERVE_CHECK: 'report' });
  const served    = await read(reporting, '/registry/v1/active');
  t.equal(served.status, 200, 'an environment that only reports serves it');
  t.same((served.body.activation as RegistryActivationV1).signatures.map(signature =>
    recoverSigner(messageDigest(served.body.activation.message), signature)), OTHER_SIGNERS.map(signer => signer.address).sort(),
  'with the signatures as they were stored, for a client to check');
});

/*
 * During an administrator change, the list before it still serves what its
 * administrators signed, so the versions switched on before the change go on
 * being served; a new activation takes the signatures of the list now.
 */
t.test('the list before an administrator change serves what it signed, and switches nothing on', async t => {
  const { registry, turnkey, version } = await setUp(t);
  const before = await version();
  await switchedOnBy(registry.db, before, OTHER_SIGNERS);

  const changing = await envOf(registry, { COMET_REGISTRY_APPROVAL_SIGNERS_PREVIOUS: signerListOf(OTHER_SIGNERS) });
  t.equal((await read(changing, '/registry/v1/active')).status, 200, 'a version the list before the change signed is served during it');
  captureLogs(t);
  t.equal((await read(await envOf(registry), '/registry/v1/active')).status, 503, 'and no longer once the change is over');

  const next = await version();
  await signOffered(changing, turnkey, next, OTHER_SIGNERS);
  const refused = await activate(changing, next);
  t.same(codeOf(refused), [ 403, 'APPROVAL_SIGNATURE_INVALID' ], 'an activation the administrators before the change signed is refused');
  t.match(refused.body.error?.message, `no administrator has signed a message of registry version ${next}`,
    'their sub-organizations being no longer read');
});

/*
 * A version validated before served checksums were recorded carries none:
 * its message names the checksum of what it serves, computed from its rows,
 * and it is switched on and served like any other.
 */
t.test('a version validated before served checksums were recorded is signed by what it serves', async t => {
  const { registry, turnkey, env } = await setUp(t, { activate: true });
  const { versionId: older } = await seedCandidate(registry.db, registry.snapshot, { versionId: randomUUID(), attempt: 2 });
  await validateSeeded(registry.db, older, { unrecorded: true });

  const offered = await hashOf(env, older);
  t.equal(offered.status, 200, 'its message is offered');
  t.equal(offered.body.message.servedChecksum, `0x${await servedChecksum(await readSnapshot(registry.db, older))}`,
    'naming the checksum of what it serves');
  for (const signer of TEST_SIGNERS) {
    turnkey.sign(signer, offered.body.message);
  }
  t.equal((await activate(env, older)).status, 200, 'once both sign it, it is switched on');
  t.equal((await read(env, '/registry/v1/active')).status, 200, 'and served');
});

/*
 * A rollback needs nobody's signature, so that undoing a bad version takes
 * one person. It goes back one step: to the version the one on replaced when
 * an activation last switched it on. Going back further is another rollback,
 * from there; going anywhere else is an activation, which needs both.
 */
t.test('a rollback goes back one step alone, and each step back is a rollback of its own', async t => {
  const { registry, turnkey, env, version } = await setUp(t);
  const db = registry.db;
  const [ first, second, third, fourth, fifth ] = [ await version(), await version(), await version(), await version(), await version() ];

  const nothing = await rollback(env, first);
  t.same(codeOf(nothing), [ 409, 'ROLLBACK_TARGET_INVALID' ], 'with nothing on, there is nothing to roll back');
  t.match(nothing.body.error?.message, 'nothing is on', 'and says so');

  for (const versionId of [ first, second, third, fourth ]) {
    await switchOn(env, turnkey, versionId);
  }

  const never = await rollback(env, fifth);
  t.same(codeOf(never), [ 409, 'ROLLBACK_TARGET_INVALID' ], 'a version never on is not rolled back to');
  t.match(never.body.error?.message, `a rollback goes back one step, from ${fourth} to ${third}`, 'the refusal naming what a rollback restores now');
  t.match(never.body.error?.message, `to switch ${fifth} on, activate it once both administrators have signed it`,
    'and how the version asked for is switched on');

  const twoSteps = await rollback(env, second);
  t.same(codeOf(twoSteps), [ 409, 'ROLLBACK_TARGET_INVALID' ], 'two steps back at once are refused, though that version was on');
  t.match(twoSteps.body.error?.message, `from ${fourth} to ${third}`, 'naming the one step there is');
  t.same([ await activeOf(db), await moves(db) ], [ fourth, 4 ], 'and nothing moves');

  const same = await rollback(env, fourth);
  t.same([ same.status, same.body.changed ], [ 200, false ], 'a rollback to the version on changes nothing');

  const asked = turnkey.requests.length;
  const back  = await rollback(env, third, { reason: 'go back', expectedActiveVersionId: fourth });
  t.equal(back.status, 200, 'one step back, alone');
  t.same([ back.body.approvalId, back.body.previousVersionId ], [ null, fourth ], 'with no approval, naming what it replaced');
  t.equal(turnkey.requests.length, asked, 'and without asking Turnkey');
  const further = await rollback(env, second, { reason: 'go back', expectedActiveVersionId: third });
  t.equal(further.status, 200, 'and the step before it is another rollback, to what the third replaced when it was switched on');

  const forward = await rollback(env, third);
  t.same(codeOf(forward), [ 409, 'ROLLBACK_TARGET_INVALID' ], 'a newer version is not rolled back to, though it was on');
  t.match(forward.body.error?.message, `from ${second} to ${first}`, 'naming the step back from the version on');
  t.equal(await activeOf(db), second, 'and the second version is on');
  t.same(((await db.prepare(`SELECT action FROM registry_activations ORDER BY rowid`).all<{ action: string }>()).results ?? []).map(row => row.action),
    [ 'activate', 'activate', 'activate', 'activate', 'rollback', 'rollback' ], 'each step back recorded as a move of its own');
});

/*
 * An activation may switch on a version older than the one on, signed like
 * any other. What it replaced is newer, so nothing is rolled back to from it
 * alone: bringing the newer one back takes both signatures too.
 */
t.test('a version switched on in place of a newer one is not rolled back from alone', async t => {
  const { turnkey, env, version } = await setUp(t);
  const first  = await version();
  const second = await version();
  await switchOn(env, turnkey, first);
  await switchOn(env, turnkey, second);
  await switchOn(env, turnkey, first);

  const back = await rollback(env, second);
  t.same(codeOf(back), [ 409, 'ROLLBACK_TARGET_INVALID' ], 'the newer version the downgrade replaced is not restored alone');
  t.match(back.body.error?.message, `${first} replaced no older version when it was last activated, so nothing is restored alone`,
    'nor anything else');
  const same = await rollback(env, first);
  t.same([ same.status, same.body.changed ], [ 200, false ], 'while a rollback to the version on is the no-op it always is');

  await switchOn(env, turnkey, second);
  t.equal((await rollback(env, first)).status, 200, 'once a signed activation brings the newer one back, a rollback goes back from it');
});

/*
 * Where serving enforces the check, a rollback to a version it would refuse
 * is refused before it moves anything: it would leave every route answering
 * 503 at once. Where serving only reports, it goes through.
 */
t.test('a rollback to a version the serve check would refuse is refused where serving enforces it', async t => {
  const { registry, turnkey, env, version } = await setUp(t);
  captureLogs(t);
  const first  = await version();
  const second = await version();
  await switchedOnBy(registry.db, first, OTHER_SIGNERS);
  await switchOn(env, turnkey, second);

  const refused = await rollback(env, first);
  t.same(codeOf(refused), [ 409, 'ROLLBACK_TARGET_INVALID' ], 'the rollback is refused');
  t.match(refused.body.error?.message,
    `registry version ${first} would not be served after a rollback, as the serve check refuses it: its signatures are not those of the administrators`,
    'saying why');
  t.equal(await activeOf(registry.db), second, 'and nothing moved');

  const reporting = await envOf(registry, { COMET_REGISTRY_SERVE_CHECK: 'report' });
  t.equal((await rollback(reporting, first)).status, 200, 'where serving only reports, the rollback goes through');
});
