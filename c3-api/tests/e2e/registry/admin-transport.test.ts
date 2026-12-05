import t, { Test } from 'tap';

import C3Api, { Env } from '../../../entrypoint.js';
import { ROUTES } from '../../../src/registry/admin-router.js';

import { MONITOR, accessSettings, admitted, asPerson, asServiceToken, serveCerts } from '../../util/access.js';
import { activeRegistryDatabase } from '../../util/registry-database.js';
import type { RegistryDatabase } from '../../util/registry-database.js';
import { makeTestEnv } from '../../util/test-env.js';

import '../../../shim/node-self.js';

/*
 * How the administrative API is reached: through Cloudflare Access, over
 * https, and over plain http from this machine alone; and that what it
 * answers is kept by no cache.
 *
 * The worker runs in Node here, and sees the URL a request was sent to as
 * the test wrote it, and the invocation context the test gives it: Access's,
 * or none. The harness the other registry tests run it in reaches it over
 * plain http alone, so it cannot show an https request served, and gives
 * every request the Access context of `[access.dev]`, so it cannot show one
 * Access did not admit.
 */
const auth    = await asPerson('alice');
const monitor = await asServiceToken(MONITOR);

// the team's keys, which the worker reads to verify a token
serveCerts(t);

type Envelope = { error: { code: string, message: string, requestId: string, details?: Record<string, unknown> } };

// an answer that may be no error at all: the status, or a preflight's empty body, served where it should have been refused
type Answer = Partial<Envelope>;

/*
 * The environment, with limiters that record every key they are asked
 * about, and take each: a request refused for its scheme is asked of
 * neither.
 */
async function envWith(registry: RegistryDatabase, overrides: Partial<Env> = {}): Promise<{ env: Env, limited: string[] }> {
  const limited: string[] = [];
  const limiter = {
    limit: async ({ key }: { key: string }) => {
      limited.push(key);
      return { success: true };
    },
  };
  const env = makeTestEnv({
    MEMORY_CACHE_SEED:                'registry-admin-transport',
    APP_DB:                           registry.db,
    ...accessSettings([ { id: 'alice', role: 'admin' }, { id: MONITOR, role: 'monitor' } ]),
    REGISTRY_ADMIN_RATE_LIMITER:      limiter,
    REGISTRY_ADMIN_AUTH_RATE_LIMITER: limiter,
    ...overrides,
  });
  return { env, limited };
}

async function database(t: Test): Promise<RegistryDatabase> {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  return registry;
}

// a request Access admitted, as every request on a path its application covers is; `access: false` sends one it did not
function send(env: Env, url: string, init: RequestInit = {}, { access = true }: { access?: boolean } = {}): Promise<Response> {
  return C3Api.fetch(new Request(url, init), env, access ? admitted() : undefined);
}

// a refusal is logged, as every 403 is: its lines are kept here, out of the test's output, for a test that reads them
function warnings(t: Test): string[] {
  const lines: string[] = [];
  const { warn } = console;
  console.warn = (...parameters: unknown[]) => { lines.push(parameters.map(String).join(' ')); };
  t.teardown(() => { console.warn = warn; });
  return lines;
}

// what a request over plain http is answered, whatever it carries
async function refusedForHttp(t: Test, response: Response, what: string): Promise<void> {
  t.equal(response.status, 403, `${what} is refused`);
  t.equal(response.headers.get('www-authenticate'), null, 'asking for no credential, which would cross the network in clear text again');
  const { error } = await response.json().catch(() => ({})) as Answer;
  t.same([ error?.code, error?.message, error?.details ], [
    'FORBIDDEN',
    'the administrative API takes requests over https only',
    { code: 'HTTPS_REQUIRED' },
  ], 'saying that https is what it takes');
}

/*
 * Over plain http, the Access token of an administrative request crossed the
 * network in clear text. The request is refused at once — never redirected,
 * which would have the client send the token again — whatever it asks for,
 * and before its address or its identity is counted.
 */
t.test('an administrative request over plain http is refused before anything else is done with it', async t => {
  const logged = warnings(t);
  const { env, limited } = await envWith(await database(t));

  await refusedForHttp(t, await send(env, 'http://api.test.local/registry/v1/admin/status', { headers: auth }),
    'the status, asked for by an identity the environment lists,');
  for (const path of [ '/registry/v1/admin', '/registry/v1/admin/', '/registry/v1/admin/nothing-here', '/registry/v1/administrator' ]) {
    await refusedForHttp(t, await send(env, `http://api.test.local${path}`, { headers: auth }),
      `${path}, under the administrative prefix and no route,`);
  }
  // a command that, served, would read the database alone: an import would reach for GitHub
  await refusedForHttp(t, await send(env, 'http://api.test.local/registry/v1/admin/versions/00000000-0000-4000-8000-000000000000/validate', {
    method:  'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body:    '{}',
  }), 'a command');
  await refusedForHttp(t, await send(env, 'http://api.test.local/registry/v1/admin/status', { method: 'OPTIONS' }), 'a preflight');
  // a host that only starts like this machine's is another one
  await refusedForHttp(t, await send(env, 'http://localhost.example.test/registry/v1/admin/status', { headers: auth }),
    'a host named like this machine');
  // the scheme and the host are the URL's: what a header says of either changes nothing
  await refusedForHttp(t, await send(env, 'http://api.test.local/registry/v1/admin/status', {
    headers: { ...auth, 'X-Forwarded-Proto': 'https', 'Forwarded': 'proto=https', 'CF-Visitor': '{"scheme":"https"}', 'Host': 'localhost' },
  }), 'a request whose headers claim https, or this machine,');

  t.same(limited, [], 'and none of them spent anything of its address\'s budget, nor of an identity\'s');
  t.ok(logged.some(line => line.includes('registry route refused')), 'each is logged as a refusal, as every 403 is');
  t.ok(logged.some(line => line.includes(`scheme: 'http:'`)), 'with the scheme it came over, which tells it from the other refusals');
});

/*
 * The role list is read before the request's Access token, so an environment
 * whose list the worker cannot read refuses every request alike, whatever it
 * sends (access-auth.ts). A request answered for its scheme by such an
 * environment, rather than for its list, was refused before the list was
 * read, and so before its token was.
 */
t.test('a request over plain http is refused before the role list is read', async t => {
  warnings(t);
  const { env, limited } = await envWith(await database(t), { COMET_REGISTRY_ADMINS: 'not a list' });

  await refusedForHttp(t, await send(env, 'http://api.test.local/registry/v1/admin/status', { headers: auth }),
    'a request to an environment whose list the worker cannot read');
  t.same(limited, [], 'having spent nothing');

  const secure = await send(env, 'https://api.test.local/registry/v1/admin/status', { headers: auth });
  t.equal(secure.status, 403, 'the same request over https is refused too');
  const { error } = await secure.json() as Envelope;
  t.equal(error.message, 'the administrative API is misconfigured in this environment: COMET_REGISTRY_ADMINS is malformed',
    'but for the list, which it read');
});

/*
 * A worker run on this machine with `wrangler dev` is reached over plain
 * http at localhost, 127.0.0.1 or [::1], as the runbook's preflight reaches
 * it, and is answered as over https: both limiters, then the identity.
 */
t.test('an administrative request is served over https, and over plain http from this machine', async t => {
  warnings(t);
  const registry = await database(t);
  const { env, limited } = await envWith(registry);

  for (const origin of [ 'https://api.test.local', 'http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787' ]) {
    limited.length = 0;
    const response = await send(env, `${origin}/registry/v1/admin/status`, { headers: auth });
    t.equal(response.status, 200, `${origin} is served`);
    t.equal(limited.length, 2, 'once its address and its identity have spent from their budgets');
    const unknown = await send(env, `${origin}/registry/v1/admin/nothing-here`, { headers: auth });
    t.equal(unknown.status, 404, 'and a path no route takes is no route, as before');
  }

  const anonymous = await send(env, 'https://api.test.local/registry/v1/admin/status');
  t.equal(anonymous.status, 403, 'over https a request without an Access token is refused');
  t.match(await anonymous.json(), { error: { message: 'a Cloudflare Access token is required', details: { code: 'ACCESS_REQUIRED' } } });
});

/*
 * A browser sends Access's login cookie with a request to the API whichever
 * page asked for it, and Access turns it into a token: a page on another site
 * could otherwise have an admin's browser make a change in their name. The
 * browser says where a request came from, and one that says another site is
 * refused before anything else is done with it. A client that is no browser
 * says neither, and is served.
 */
t.test('an administrative request a page on another site sent is refused before anything else is done with it', async t => {
  const logged = warnings(t);
  const { env, limited } = await envWith(await database(t));
  const status = 'https://api.test.local/registry/v1/admin/status';
  const rollback = 'https://api.test.local/registry/v1/admin/versions/00000000-0000-4000-8000-000000000000/rollback';

  const crossSite: Array<[ string, string, RequestInit ]> = [
    [ 'a read from another site', status, { headers: { ...auth, 'Sec-Fetch-Site': 'cross-site' } } ],
    [ 'a read from another host of the same site', status, { headers: { ...auth, 'Sec-Fetch-Site': 'same-site' } } ],
    // a body with no type, which a browser sends from any page without asking first
    [ 'a command from another site', rollback, { method: 'POST', headers: { ...auth, 'Sec-Fetch-Site': 'cross-site', 'Origin': 'https://evil.test' }, body: '{"reason":"x"}' } ],
    [ 'a command from a browser that names its origin alone', rollback, { method: 'POST', headers: { ...auth, 'Origin': 'https://evil.test' }, body: '{"reason":"x"}' } ],
    [ 'a command from a sandboxed page', rollback, { method: 'POST', headers: { ...auth, 'Origin': 'null' }, body: '{"reason":"x"}' } ],
    [ 'a command from the same host over another scheme', rollback, { method: 'POST', headers: { ...auth, 'Origin': 'http://api.test.local' }, body: '{"reason":"x"}' } ],
    [ 'a preflight from another site', status, { method: 'OPTIONS', headers: { 'Origin': 'https://evil.test', 'Sec-Fetch-Site': 'cross-site' } } ],
  ];
  for (const [ what, url, init ] of crossSite) {
    const response = await send(env, url, init);
    t.equal(response.status, 403, `${what} is refused`);
    const { error } = await response.json() as Envelope;
    t.same([ error.message, error.details ], [ 'the administrative API takes no requests sent from another site', { code: 'CROSS_SITE_REQUEST' } ], 'saying why');
  }
  t.same(limited, [], 'and none of them spent anything of a budget');
  t.ok(logged.some(line => line.includes(`origin: 'https://evil.test'`)), 'each is logged with where it came from');

  const served: Array<[ string, Record<string, string> ]> = [
    [ 'a client that is no browser', {} ],
    [ 'a page of the API\'s own', { 'Sec-Fetch-Site': 'same-origin', 'Origin': 'https://api.test.local' } ],
    [ 'an address typed into the browser', { 'Sec-Fetch-Site': 'none' } ],
  ];
  for (const [ what, headers ] of served) {
    t.equal((await send(env, status, { headers: { ...auth, ...headers } })).status, 200, `${what} is served`);
  }
});

/*
 * The platform sets the Access context only on a request Access admitted, and
 * Access admits a request only on a path its application covers. A request
 * without one reached the worker on a path the application missed — a
 * spelling of an administrative path it does not match — and is refused on
 * every route, whatever token it carries: the token shows who logged in, not
 * that Access admitted this request.
 */
t.test('a request Access did not admit is refused on every route, however its path is spelt', async t => {
  warnings(t);
  const { env } = await envWith(await database(t));
  // a path for each route, written from its pattern: a version id where the first segment goes, and 1 for any other
  const VERSION = '00000000-0000-4000-8000-000000000000';
  const paths = ROUTES.map(({ method, pattern }) => ({
    method,
    path: pattern.source
      .replace(/^\^/, '').replace(/\$$/, '')
      .replace(/\\\//g, '/')
      .replace(/\(\[\^\/\]\+\)/, VERSION)
      .replace(/\(\[\^\/\]\+\)/g, '1'),
  }));
  t.equal(new Set(paths.map(({ method, path }) => `${method} ${path}`)).size, ROUTES.length, 'one request for each route');

  for (const { method, path } of paths) {
    for (const spelt of [ path, `${path}/` ]) {
      const response = await send(env, `https://api.test.local${spelt}`, {
        method,
        headers: { ...auth, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
        ...(method === 'GET' ? {} : { body: '{}' }),
      }, { access: false });
      t.not(response.status, 200, `${method} ${spelt} is not served`);
      if (response.status === 403) {
        t.match(await response.json(), { error: { message: 'Cloudflare Access did not admit this request', details: { code: 'ACCESS_REQUIRED' } } },
          `${method} ${spelt} is refused as a request Access did not admit`);
      } else {
        t.equal(response.status, 404, `${method} ${spelt} is no route at all`);
      }
    }
  }

  const odd = [
    '/registry/v1/admin/status/',
    '/registry/v1/admin/status//',
    '/registry/v1//admin/status',
    '/registry/v1/admin/./status',
    '/registry/v1/admin/x/../status',
    '/registry/v1/%61dmin/status',
    '/registry/v1/admin/%73tatus',
    '/registry/v1/ADMIN/status',
    '/REGISTRY/v1/admin/status',
  ];
  for (const path of odd) {
    const response = await send(env, `https://api.test.local${path}`, { headers: auth }, { access: false });
    // a path that is not the registry's, in another case or with a letter escaped, is a legacy route's to refuse
    t.ok(response.status >= 400 && response.status < 500, `${path} is refused or no route, ${response.status}`);
    t.notMatch(JSON.stringify(await response.json().catch(() => ({}))), /"active"|"cache"/, 'and says nothing of the registry');
  }

  const admittedStatus = await send(env, 'https://api.test.local/registry/v1/admin/status', { headers: auth });
  t.equal(admittedStatus.status, 200, 'while the same request, admitted, is served');
});

t.test('a public registry read is served over plain http as over https', async t => {
  const registry = await database(t);
  const { env, limited } = await envWith(registry);

  for (const origin of [ 'http://api.test.local', 'https://api.test.local' ]) {
    const response = await send(env, `${origin}/registry/v1/active`);
    t.equal(response.status, 200, `${origin} is served`);
    t.equal(response.headers.get('x-registry-version'), registry.versionId, 'the active version');
    t.equal((await send(env, `${origin}/registry/v1/active`, { method: 'OPTIONS' })).status, 204, 'and so is its preflight');
  }
  t.same(limited, [], 'without either administrative limiter');
});

/*
 * An administrative answer tells the registry's state and the names of the
 * people who changed it, and none may be kept by a cache, a browser's own
 * included: whatever it says, a refusal of any kind and a preflight too.
 */
async function notStored(t: Test, response: Response, status: number, what: string): Promise<void> {
  t.equal(response.status, status, `${what} answers ${status}`);
  t.equal(response.headers.get('cache-control'), 'no-store', 'which no cache may keep');
  t.equal(response.headers.get('pragma'), 'no-cache', 'and Pragma, for an HTTP/1.0 cache that looks for it');
  await response.arrayBuffer();
}

// a database that answers every statement with a fault, which is a 500, not an outage
function faulty(): D1Database {
  const fail = () => { throw new Error('D1_ERROR: no such table: registry_versions: SQLITE_ERROR'); };
  return { prepare: fail, batch: fail, exec: fail, dump: fail } as unknown as D1Database;
}

t.test('no administrative answer may be kept by a cache', async t => {
  warnings(t);
  const { error } = console;
  console.error = () => {};
  t.teardown(() => { console.error = error; });

  const registry = await database(t);
  const { env } = await envWith(registry);
  const admin   = 'https://api.test.local/registry/v1/admin';

  await notStored(t, await send(env, `${admin}/status`, { headers: auth }), 200, 'the status');
  await notStored(t, await send(env, `${admin}/versions`, { headers: auth }), 200, 'the versions');
  await notStored(t, await send(env, `${admin}/status`), 403, 'a request without a token');
  await notStored(t, await send(env, `${admin}/status`, { headers: { 'Cf-Access-Jwt-Assertion': 'wrong' } }), 403, 'a token that does not verify');
  await notStored(t, await send(env, `${admin}/status`, { headers: auth }, { access: false }), 403, 'a request Access did not admit');
  await notStored(t, await send(env, `${admin}/versions`, { headers: monitor }), 403, 'an identity whose role does not reach the route');
  await notStored(t, await send(env, 'http://api.test.local/registry/v1/admin/status', { headers: auth }), 403, 'a request over plain http');
  await notStored(t, await send(env, `${admin}/nothing-here`, { headers: auth }), 404, 'a path no route takes');
  await notStored(t, await send(env, `${admin}/nothing-here`), 404, 'and the same without a token');
  await notStored(t, await send(env, `${admin}/versions/00000000-0000-4000-8000-000000000000`, { headers: auth }), 404,
    'a version no row has');
  await notStored(t, await send(env, `${admin}/status`, { method: 'DELETE', headers: auth }), 405, 'a method the route does not take');
  await notStored(t, await send(env, `${admin}/status`, { method: 'OPTIONS' }), 204, 'a preflight');

  const refusing = { limit: async () => ({ success: false }) };
  const { env: crowded } = await envWith(registry, { REGISTRY_ADMIN_AUTH_RATE_LIMITER: refusing });
  await notStored(t, await send(crowded, `${admin}/status`, { headers: auth }), 429, 'an address past its budget');
  const { env: spent } = await envWith(registry, { REGISTRY_ADMIN_RATE_LIMITER: refusing });
  await notStored(t, await send(spent, `${admin}/status`, { headers: auth }), 429, 'an identity past its budget');

  const { env: broken } = await envWith(registry, { APP_DB: faulty() });
  await notStored(t, await send(broken, `${admin}/versions`, { headers: auth }), 500, 'a database that answers with a fault');
});

t.test('a public registry answer keeps caching as it decides', async t => {
  const registry = await database(t);
  const { env } = await envWith(registry);

  const active = await send(env, 'https://api.test.local/registry/v1/active');
  t.equal(active.status, 200);
  t.match(active.headers.get('cache-control'), /^public, max-age=\d+$/, 'the active version may be kept, for as long as it says');
  t.match(active.headers.get('etag'), /^"/, 'and asked about again by its tag');
  t.equal(active.headers.get('pragma'), null, 'without the administrative routes\' Pragma');

  for (const [ path, method, status ] of [ [ '/registry/v1/nothing-here', 'GET', 404 ], [ '/registry/v1/active', 'OPTIONS', 204 ] ] as const) {
    const response = await send(env, `https://api.test.local${path}`, { method });
    t.equal(response.status, status, `${method} ${path} answers ${status}`);
    t.same([ response.headers.get('cache-control'), response.headers.get('pragma') ], [ null, null ], 'and says nothing of caching');
  }
});
