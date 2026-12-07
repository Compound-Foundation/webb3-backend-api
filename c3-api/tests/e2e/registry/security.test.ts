import t from 'tap';

import { createTestHarness } from 'wrangler';

import type { Env } from '../../../entrypoint.js';
import { ROLES } from '../../../src/http/access-auth.js';
import type { Role } from '../../../src/http/access-auth.js';
import { ROUTES } from '../../../src/registry/admin-router.js';

import { LOCAL_IDENTITY, MONITOR, accessToken, asPerson, asServiceToken, serveCerts } from '../../util/access.js';
import { applyMigrations } from '../../util/d1.js';
import { registryWorker } from '../../util/registry-worker.js';

/*
 * What protects the administrative API, exercised through the worker: the
 * Cloudflare Access identity and its role, the two limiters, and the size of
 * what a caller may send.
 *
 * The registry's admin routes can rebuild and switch what the registry
 * serves, so the interesting cases are the ones where something is refused:
 * an answer that is refused cheaply, refused before it says anything about
 * the registry, and refused the same way whatever the caller sent.
 *
 * `[access.dev]` in wrangler.toml gives every request the Access context of
 * the tests' application, as Access does a request it admitted; who sent it
 * is the token it carries, signed by the tests' team (util/access.ts).
 */
// the identity most cases send as: alice, an admin
const ADMIN = 'alice';

/*
 * An identity of the list for each role, named by its role. The monitor is a
 * service token, as the status monitor is, named by its client ID.
 */
const ROLE_IDENTITIES: Record<Role, string> = {
  monitor:  MONITOR,
  reader:   'reader',
  operator: 'operator',
  admin:    'admin',
};

const ADMINS = [
  { id: ADMIN, role: 'admin' as const },
  ...ROLES.map(role => ({ id: ROLE_IDENTITIES[role], role })),
];

const server = createTestHarness({ workers: [ registryWorker(ADMINS) ] });

t.before(async () => {
  await server.listen();
});
t.teardown(() => server.close());

// the team's keys, which the worker reads to verify a token
serveCerts(t);

const auth = await asPerson(ADMIN);

// the headers of each role's identity: a person's token, or for the monitor a service token's
async function asRole(role: Role): Promise<Record<string, string>> {
  return role === 'monitor' ? asServiceToken(ROLE_IDENTITIES.monitor) : asPerson(ROLE_IDENTITIES[role]);
}

/*
 * A worker with an empty, migrated database, and the role list the harness
 * started with, or the one `worker` gives. A reset restores what the harness
 * started with, so a test that changes the worker leaves none of it behind.
 */
async function freshDatabase(worker?: ReturnType<typeof registryWorker>): Promise<D1Database> {
  await server.reset();
  if (worker !== undefined) {
    await server.update({ workers: [ worker ] });
  }
  const { APP_DB } = await server.getWorker<Env>().getEnv();
  await applyMigrations(APP_DB);
  return APP_DB;
}

/*
 * A request reaches the worker only once Access has admitted it, and is
 * served only as the identity of an Access token that verifies. A token that
 * does not is refused with one code, whatever is wrong with it; a request
 * without one is the identity `[access.dev]` names, which this list does not.
 */
t.test('the Access token is what the routes are behind, and nothing else', async t => {
  await freshDatabase();

  const token = await accessToken({ email: ADMIN });
  const other = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([ 1, 0, 1 ]), hash: 'SHA-256' },
    true,
    [ 'sign', 'verify' ],
  ) as CryptoKeyPair;
  const invalid: Array<[ string, Record<string, string> ]> = [
    [ 'garbage',                  { 'Cf-Access-Jwt-Assertion': 'garbage' } ],
    [ 'a forged signature',       { 'Cf-Access-Jwt-Assertion': await accessToken({ email: ADMIN }, { key: other.privateKey }) } ],
    [ 'an expired token',         { 'Cf-Access-Jwt-Assertion': await accessToken({ email: ADMIN }, { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }) } ],
    [ 'another application\'s',   { 'Cf-Access-Jwt-Assertion': await accessToken({ email: ADMIN }, { claims: { aud: [ 'another-application' ] } }) } ],
    [ 'another team\'s',          { 'Cf-Access-Jwt-Assertion': await accessToken({ email: ADMIN }, { claims: { iss: 'https://another.cloudflareaccess.com' } }) } ],
    [ 'a truncated token',        { 'Cf-Access-Jwt-Assertion': token.slice(0, -2) } ],
  ];
  for (const [ name, headers ] of invalid) {
    const response = await server.fetch('/registry/v1/admin/status', { headers });
    t.equal(response.status, 403, `${name} is refused`);
    const body = await response.json() as { error: { code: string, message: string, details: unknown } };
    t.same([ body.error.code, body.error.message, body.error.details ], [
      'FORBIDDEN', 'the Cloudflare Access token is not valid', { code: 'ACCESS_TOKEN_INVALID' },
    ], 'with one answer for every way of getting it wrong');
  }

  for (const [ name, headers ] of [
    [ 'no token', {} ],
    [ 'an empty one', { 'Cf-Access-Jwt-Assertion': '' } ],
    [ 'the token as a bearer token', { 'Authorization': `Bearer ${token}` } ],
  ] as const) {
    const response = await server.fetch('/registry/v1/admin/status', { headers });
    t.equal(response.status, 403, `${name} is refused`);
    const body = await response.json() as { error: { message: string, details: unknown } };
    t.same([ body.error.message, body.error.details ], [
      `${LOCAL_IDENTITY} is not an administrator of this environment`, { code: 'NOT_AN_ADMIN' },
    ], 'as the identity [access.dev] names, which the list does not');
  }

  const stranger = await server.fetch('/registry/v1/admin/status', { headers: await asPerson('mallory@example.com') });
  t.equal(stranger.status, 403, 'a person Access admitted whom the list does not name is refused');
  t.match(await stranger.json(), { error: { message: 'mallory@example.com is not an administrator of this environment' } });

  t.equal((await server.fetch('/registry/v1/admin/status', { headers: auth })).status, 200, 'a listed identity is served');
  const shouted = { 'Cf-Access-Jwt-Assertion': await accessToken({ email: ADMIN.toUpperCase() }) };
  t.equal((await server.fetch('/registry/v1/admin/status', { headers: shouted })).status, 200,
    'and so is it whatever the case of its email');
});

/*
 * The status monitor is an Access service token, named by its client ID,
 * which the list gives the monitor role.
 */
t.test('a service token is taken by its client ID, with the role the list gives it', async t => {
  await freshDatabase();

  const monitor = await asServiceToken(ROLE_IDENTITIES.monitor);
  t.equal((await server.fetch('/registry/v1/admin/status', { headers: monitor })).status, 200, 'the monitor reads the status');
  t.equal((await server.fetch('/registry/v1/admin/versions', { headers: monitor })).status, 403, 'and nothing its role does not reach');
});

/*
 * With no token, the local environment takes the identity `[access.dev]`
 * names, so `wrangler dev` needs no Access login; listed, it is served.
 */
t.test('locally, a request without a token is the identity [access.dev] names', async t => {
  await freshDatabase(registryWorker([ { id: LOCAL_IDENTITY, role: 'reader' } ]));

  t.equal((await server.fetch('/registry/v1/admin/versions')).status, 200, 'served with the role the list gives it');
  const operator = await server.fetch('/registry/v1/admin/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  t.equal(operator.status, 403, 'and no more');
});

t.test('an administrative body is bounded', async t => {
  await freshDatabase();

  const oversized = JSON.stringify({ reason: 'x'.repeat(70 * 1024) });
  const response = await server.fetch('/registry/v1/admin/sync', {
    method:  'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body:    oversized,
  });
  t.equal(response.status, 413, 'a body past the limit is refused as too large, not as malformed');
  const refused = await response.json() as { error: { code: string, message: string } };
  t.equal(refused.error.code, 'PAYLOAD_TOO_LARGE');
  t.match(refused.error.message, /exceeds \d+ bytes/);

  const wrongType = await server.fetch('/registry/v1/admin/sync', {
    method:  'POST',
    headers: { ...auth, 'Content-Type': 'text/plain' },
    body:    'reason=x',
  });
  t.equal(wrongType.status, 400, 'and so is a body that is not JSON');

  /*
   * An oversized body from somebody the list does not name is refused for
   * who sent it, not for its size: the identity is checked first, so nothing
   * about the routes is learned by sending garbage at them.
   */
  const anonymous = await server.fetch('/registry/v1/admin/sync', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    oversized,
  });
  t.equal(anonymous.status, 403);
  t.match(await anonymous.json(), { error: { details: { code: 'NOT_AN_ADMIN' } } });
});

/*
 * The limiter counts in windows of its period (60 seconds in wrangler.toml)
 * that start on the clock, and a new window starts its count over. A series
 * of requests that ran into the next one would see no refusal at all, or one
 * past the limit, so the series waits for a new window when the current one
 * has too little left to hold it: it takes a second or two.
 */
const LIMITER_PERIOD_MS = 60_000;

const windowOf = (time: number) => Math.floor(time / LIMITER_PERIOD_MS);

async function startOfWindow(): Promise<number> {
  const left = LIMITER_PERIOD_MS - Date.now() % LIMITER_PERIOD_MS;
  if (left < 10_000) {
    await new Promise(resolve => setTimeout(resolve, left + 100));
  }
  return windowOf(Date.now());
}

/*
 * The limiter is permissive abuse protection, not the concurrency authority —
 * that is the D1 sync lock. What matters here is that it is wired at all,
 * that it counts per route family, and that it answers with a code a script
 * can back off on.
 */
t.test('administrative requests are rate limited per route family', async t => {
  await freshDatabase();

  const LIMIT = 30;
  let refused: { json: () => Promise<unknown>, headers: Headers } | null = null;
  let allowed = 0;
  const window = await startOfWindow();
  for (let attempt = 0; attempt < LIMIT + 5; attempt++) {
    const response = await server.fetch('/registry/v1/admin/status', { headers: auth });
    if (response.status === 429) {
      refused = response as unknown as { json: () => Promise<unknown>, headers: Headers };
      break;
    }
    t.equal(response.status, 200);
    allowed += 1;
  }
  // every read route is one family, so the reads the status spent are another read's too
  const versions = await server.fetch('/registry/v1/admin/versions', { headers: auth });
  const monitor  = await server.fetch('/registry/v1/admin/status', { headers: await asRole('monitor') });
  t.equal(windowOf(Date.now()), window, 'the requests were counted in one window of the limiter');

  t.not(refused, null, 'the limiter refuses a caller that keeps going');
  if (refused === null) {
    return;
  }
  t.ok(allowed <= LIMIT, `it allowed ${allowed} reads, which is within the configured ${LIMIT}`);
  const body = await refused.json() as { error: { code: string } };
  t.equal(body.error.code, 'RATE_LIMITED', 'with the code a script backs off on');
  t.equal(refused.headers.get('retry-after'), '60', 'and how long to back off for: the period the limiter counts in');
  t.equal(versions.status, 429, 'every read shares one budget: another read route is refused as well');
  t.equal(monitor.status, 200, 'and the budget is the identity\'s: a monitor polling with a service token of its own reads on');

  /*
   * Reads and activations are counted separately, so a monitor polling the
   * status cannot lock an operator out of switching a version on. The
   * activation below is refused for its own reason, which is what proves the
   * limiter let it through.
   */
  const activation = await server.fetch('/registry/v1/admin/versions/00000000-0000-4000-8000-000000000000/activate', {
    method:  'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body:    JSON.stringify({ reason: 'not this one' }),
  });
  t.equal(activation.status, 404, 'another family still answers, on its own merits');
});

/*
 * Every request under the administrative prefix spends from the budget of the
 * address it comes from (CF-Connecting-IP) before its identity is checked: a
 * caller probing paths, or sending tokens that do not verify, pays for every
 * one, and once the budget is spent a listed identity from that address is
 * refused like the others. Another address has a budget of its own.
 */
t.test('administrative requests are rate limited per address, before the identity is checked', async t => {
  await freshDatabase();

  const LIMIT   = 60;
  const guesser = '198.51.100.7';
  const from    = (address: string, headers: Record<string, string> = {}) => ({ headers: { 'CF-Connecting-IP': address, ...headers } });
  const sending = (token: string) => (token === ADMIN ? auth : { 'Cf-Access-Jwt-Assertion': token });

  const window   = await startOfWindow();
  const statuses = new Set<number>();
  // half the budget enumerating paths no route takes, half sending tokens that do not verify
  for (let attempt = 0; attempt < LIMIT; attempt++) {
    const response = attempt % 2 === 0
      ? await server.fetch(`/registry/v1/admin/guess-${attempt}`, from(guesser))
      : await server.fetch('/registry/v1/admin/status', from(guesser, sending(`wrong-${attempt}`)));
    statuses.add(response.status);
  }
  t.same([ ...statuses ].sort(), [ 403, 404 ], 'the budget is spent on answers that refuse the guess');

  const over = await server.fetch('/registry/v1/admin/status', from(guesser, sending('wrong-again')));
  t.equal(windowOf(Date.now()), window, 'the requests were counted in one window of the limiter');
  t.equal(over.status, 429, 'the next token that does not verify is refused as too many requests, not as invalid');
  t.equal(over.headers.get('retry-after'), '60', 'saying how long to back off for');
  const { error } = await over.json() as { error: { code: string, message: string } };
  t.same([ error.code, error.message ], [ 'RATE_LIMITED', 'too many administrative requests from this address' ],
    'with the code a script backs off on, naming the budget that ran out');

  t.equal((await server.fetch('/registry/v1/admin/status', from(guesser, sending(ADMIN)))).status, 429,
    'a listed identity is refused from that address too');
  t.equal((await server.fetch('/registry/v1/admin/guess-again', from(guesser))).status, 429,
    'and so is a path no route takes');

  t.equal((await server.fetch('/registry/v1/admin/status', from('198.51.100.8', sending('wrong')))).status, 403,
    'another address is answered as before');
  t.equal((await server.fetch('/registry/v1/admin/status', from('198.51.100.8', sending(ADMIN)))).status, 200,
    'and its operator served');
});

/*
 * An IPv6 client is given a whole /64, and can send each request from another
 * address of it. The budget is the /64's: guesses spread over the addresses
 * of one subnet are counted together, while another /64 has a budget of its
 * own.
 */
t.test('the addresses of one IPv6 /64 share one budget', async t => {
  await freshDatabase();

  const LIMIT  = 60;
  const from   = (address: string, token: string) => ({
    headers: { 'CF-Connecting-IP': address, ...(token === ADMIN ? auth : { 'Cf-Access-Jwt-Assertion': token }) },
  });

  const window   = await startOfWindow();
  const statuses = new Set<number>();
  for (let attempt = 0; attempt < LIMIT; attempt++) {
    const address  = `2001:db8:1:2::${(attempt + 1).toString(16)}`;
    const response = await server.fetch('/registry/v1/admin/status', from(address, `wrong-${attempt}`));
    statuses.add(response.status);
  }
  t.same([ ...statuses ], [ 403 ], 'each token from another address of the /64 that does not verify is refused');

  const over = await server.fetch('/registry/v1/admin/status', from('2001:db8:1:2:ffff:ffff:ffff:ffff', ADMIN));
  t.equal(windowOf(Date.now()), window, 'the requests were counted in one window of the limiter');
  t.equal(over.status, 429, 'and once the /64 has spent its budget, a listed identity is refused from any address of it');

  t.equal((await server.fetch('/registry/v1/admin/status', from('2001:db8:1:3::1', ADMIN))).status, 200,
    'while another /64 is served');
});

/*
 * The harness reaches the worker over plain http at 127.0.0.1, which a worker
 * on this machine takes. A request it sends to another host over plain http
 * is refused for its scheme before its address spends anything
 * (admin-transport.test.ts): however many of them an address sends, its
 * budget is whole for the requests that are served.
 */
t.test('a request over plain http to another host spends nothing of its address\'s budget', async t => {
  await freshDatabase();

  const LIMIT   = 60;
  const headers = { ...auth, 'CF-Connecting-IP': '198.51.100.40' };

  const window   = await startOfWindow();
  const answered = new Set<string>();
  for (let attempt = 0; attempt <= LIMIT; attempt++) {
    const response = await server.fetch('http://api.test.local/registry/v1/admin/status', { headers });
    const { error } = await response.json() as { error?: { details?: { code?: string } } };
    answered.add(`${response.status} ${error?.details?.code}`);
  }
  t.same([ ...answered ], [ '403 HTTPS_REQUIRED' ], 'each is refused for its scheme, the one past the budget too');

  t.equal((await server.fetch('/registry/v1/admin/status', { headers })).status, 200,
    'and the same request from the same address, to this machine, is served');
  t.equal(windowOf(Date.now()), window, 'the requests were counted in one window of the limiter');
});

/*
 * Every administrative route, with a request an identity allowed on it is
 * answered for on its own merits without changing anything: an unknown id, or
 * a body refused as malformed. `role` is the least role the route takes.
 */
const UNKNOWN = '00000000-0000-4000-8000-000000000000';

// unlike a move, an approval always names the version on it was read against
const APPROVAL = { reason: 'not this one', expectedActiveVersionId: null, expectedSnapshotChecksum: '0'.repeat(64) };

const ROUTE_TABLE: Array<{ method: string, path: string, body?: unknown, role: Role }> = [
  { method: 'POST', path: '/registry/v1/admin/sync',                                         body: { markets: 0 },                  role: 'operator' },
  { method: 'GET',  path: `/registry/v1/admin/sync-runs/${UNKNOWN}`,                                                                role: 'reader' },
  { method: 'POST', path: `/registry/v1/admin/sync-runs/${UNKNOWN}/cancel`,                  body: { reason: 'not this one' },      role: 'operator' },
  { method: 'GET',  path: '/registry/v1/admin/status',                                                                              role: 'monitor' },
  { method: 'GET',  path: '/registry/v1/admin/versions',                                                                            role: 'reader' },
  { method: 'GET',  path: `/registry/v1/admin/versions/${UNKNOWN}`,                                                                 role: 'reader' },
  { method: 'GET',  path: `/registry/v1/admin/versions/${UNKNOWN}/changes`,                                                         role: 'reader' },
  { method: 'POST', path: `/registry/v1/admin/versions/${UNKNOWN}/validate`,                 body: {},                              role: 'admin' },
  { method: 'POST', path: `/registry/v1/admin/versions/${UNKNOWN}/approve`,                  body: APPROVAL,                        role: 'admin' },
  { method: 'POST', path: `/registry/v1/admin/versions/${UNKNOWN}/activate`,                 body: { reason: 'not this one' },      role: 'admin' },
  { method: 'POST', path: `/registry/v1/admin/versions/${UNKNOWN}/rollback`,                 body: { reason: 'not this one' },      role: 'admin' },
  { method: 'PUT',  path: `/registry/v1/admin/versions/${UNKNOWN}/networks/1/overlay`,       body: { reason: 'x', overlay: {} },    role: 'operator' },
  { method: 'GET',  path: `/registry/v1/admin/versions/${UNKNOWN}/networks/1/overlay`,                                              role: 'reader' },
  { method: 'PUT',  path: `/registry/v1/admin/versions/${UNKNOWN}/markets/1/usdc/overlay`,   body: { reason: 'x', overlay: {} },    role: 'operator' },
  { method: 'GET',  path: `/registry/v1/admin/versions/${UNKNOWN}/markets/1/usdc/overlay`,                                          role: 'reader' },
  { method: 'PUT',  path: `/registry/v1/admin/versions/${UNKNOWN}/overlays`,                 body: { reason: 'x' },                 role: 'operator' },
];

// a route the router takes and the table leaves out would go untested, so the table is held to the router
t.test('the table of roles names every administrative route once', async t => {
  for (const route of ROUTES) {
    const rows = ROUTE_TABLE.filter(row => row.method === route.method && route.pattern.test(row.path));
    t.equal(rows.length, 1, `${route.method} ${route.pattern} has one row`);
  }
  for (const row of ROUTE_TABLE) {
    t.equal(ROUTES.filter(route => route.method === row.method && route.pattern.test(row.path)).length, 1,
      `${row.method} ${row.path} is a route`);
  }
});

t.test('an identity reaches the routes of its role and of every role before it, and no other', async t => {
  await freshDatabase();

  for (const [ rank, role ] of ROLES.entries()) {
    // each role from an address of its own, so the address's budget is not what answers
    const address = `198.51.100.${20 + rank}`;
    for (const row of ROUTE_TABLE) {
      const response = await server.fetch(row.path, {
        method:  row.method,
        headers: {
          ...await asRole(role),
          'CF-Connecting-IP': address,
          ...(row.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(row.body === undefined ? {} : { body: JSON.stringify(row.body) }),
      });
      const what = `${role} on ${row.method} ${row.path}`;
      // roles nest: each takes every route the roles before it take
      if (rank >= ROLES.indexOf(row.role)) {
        t.notOk([ 401, 403 ].includes(response.status), `${what} is answered on its own merits, ${response.status}`);
        continue;
      }
      t.equal(response.status, 403, `${what} is refused`);
      const { error } = await response.json() as { error: { code: string, message: string, details: unknown } };
      t.same([ error.code, error.details ], [ 'FORBIDDEN', { role, requiredRole: row.role } ], 'saying which role it needs');
      t.equal(error.message, `${ROLE_IDENTITIES[role]} has the role ${role}, and this route needs ${row.role}`);
    }
  }
});

/*
 * A refusal for the role comes before the identity's budget is counted: a monitor
 * that keeps asking for what its role does not reach, a version list, still
 * polls the status within the same minute.
 */
t.test('a refusal for the role spends nothing of the identity\'s budget', async t => {
  await freshDatabase();

  const LIMIT = 30;
  const address = '198.51.100.40';
  const headers = { ...await asRole('monitor'), 'CF-Connecting-IP': address };
  const window = await startOfWindow();
  const refused = new Set<number>();
  for (let attempt = 0; attempt < LIMIT; attempt++) {
    refused.add((await server.fetch('/registry/v1/admin/versions', { headers })).status);
  }
  const status = await server.fetch('/registry/v1/admin/status', { headers });
  t.equal(windowOf(Date.now()), window, 'the requests were counted in one window of the limiter');
  t.same([ ...refused ], [ 403 ], `${LIMIT} reads the role does not reach are refused for the role`);
  t.equal(status.status, 200, 'and the same service token still reads the status within the minute');
});

/*
 * A refusal is logged under the answer's request id with who was refused: an
 * identity below the route's role, and one Access admitted that the list does
 * not name, which somebody gave a login and no role. Never the token itself.
 */
t.test('a refused identity is logged by its name, and never by its token', async t => {
  await freshDatabase();
  server.clearLogs();

  const monitor  = await asRole('monitor');
  const stranger = await asPerson('mallory@example.com');
  const from = (headers: Record<string, string>) => ({ headers: { ...headers, 'CF-Connecting-IP': '198.51.100.30' } });
  const role = await server.fetch('/registry/v1/admin/versions', from(monitor));
  t.equal(role.status, 403, 'a monitor reading the versions is refused');
  const unlisted = await server.fetch('/registry/v1/admin/status', from(stranger));
  t.equal(unlisted.status, 403, 'and so is a person the list does not name');

  const logged = server.getLogs().map(line => line.message).join('\n');
  t.match(logged, /registry route refused/, 'both are logged as refusals');
  t.match(logged, new RegExp(`name: '${MONITOR}'`), 'with the identity that lacked the role');
  t.match(logged, /requiredRole: 'reader'/, 'and the role the route needs');
  t.match(logged, /name: 'mallory@example.com'/, 'and the identity no role was given');
  for (const token of [ monitor['Cf-Access-Jwt-Assertion']!, stranger['Cf-Access-Jwt-Assertion']! ]) {
    t.notOk(logged.includes(token.split('.')[2]!), 'never a token');
  }
});

/*
 * A role list the worker cannot read closes the administrative API: every
 * identity is refused, those of its entries that are well formed included,
 * until the list is fixed. The answer names the setting alone; the log line
 * names the entry and what is wrong with it.
 */
t.test('a role list the worker cannot read closes the administrative API to everyone', async t => {
  await freshDatabase(registryWorker([
    { id: ADMIN, role: 'admin' },
    { id: ROLE_IDENTITIES.monitor, role: 'monitor' },
    { id: 'Somebody@example.com', role: 'admin' },
  ]));
  server.clearLogs();

  for (const [ headers, what ] of [ [ auth, 'an admin the list names' ], [ await asRole('monitor'), 'a monitor' ] ] as const) {
    const response = await server.fetch('/registry/v1/admin/status', { headers: { ...headers, 'CF-Connecting-IP': '198.51.100.32' } });
    t.equal(response.status, 403, `${what} is refused`);
    const { error } = await response.json() as { error: { code: string, message: string } };
    t.same([ error.code, error.message ], [
      'FORBIDDEN',
      'the administrative API is misconfigured in this environment: COMET_REGISTRY_ADMINS is malformed',
    ], 'naming the setting alone');
  }

  const logged = server.getLogs().map(line => line.message).join('\n');
  t.match(logged, /COMET_REGISTRY_ADMINS\[2\]\.id must be/, 'the log names the entry and what is wrong with it');
});

/*
 * The list and the application are the only things an identity is taken
 * from: an environment without either has no administrative API, and refuses
 * every request as its own fault, whatever the request sends.
 */
t.test('an environment without a role list or an application refuses every administrative request', async t => {
  for (const [ worker, which ] of [
    [ registryWorker(), 'no role list' ],
    [ registryWorker(ADMINS, { ACCESS_AUD: '' }), 'no application' ],
  ] as const) {
    await freshDatabase(worker);
    for (const [ headers, what ] of [ [ auth, 'a token' ], [ {}, 'no token' ] ] as const) {
      const response = await server.fetch('/registry/v1/admin/status', { headers: { ...headers, 'CF-Connecting-IP': '198.51.100.34' } });
      t.equal(response.status, 403, `${which}: a request with ${what} is refused`);
      const { error } = await response.json() as { error: { code: string, message: string } };
      t.same([ error.code, error.message ], [ 'FORBIDDEN', 'the administrative API is not configured in this environment' ],
        'saying the API is not configured');
    }
  }
});
