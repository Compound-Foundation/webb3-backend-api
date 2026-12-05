import t from 'tap';

import {
  ROLES,
  accessConfig,
  allows,
  authenticateAdmin,
  listedAdmins,
  refuseRole,
} from '../../../src/http/access-auth.js';
import type { AccessContext, AccessSettings, CertsFetcher, Credential } from '../../../src/http/access-auth.js';
import { ApiError, failureResponse } from '../../../src/http/errors.js';

import { AUDIENCE, CERTS, ISSUER, LOCAL_IDENTITY, MONITOR, TEAM_DOMAIN, accessToken } from '../../util/access.js';

/*
 * The worker's half of Cloudflare Access: what it requires of a request that
 * Access admitted, and of the environment that says which application and
 * which people. These run in Node against the module; the registry's suites
 * run the same checks through the worker in workerd.
 */

// a deployed environment's settings: an application, and alice an admin
const SETTINGS: AccessSettings = {
  ENVIRONMENT:           'stage',
  ACCESS_TEAM_DOMAIN:    TEAM_DOMAIN,
  ACCESS_AUD:            AUDIENCE,
  COMET_REGISTRY_ADMINS: [
    { id: 'alice@example.com', role: 'admin' },
    { id: 'olga@example.com', role: 'operator' },
    { id: MONITOR, role: 'monitor' },
  ],
};

// what the platform sets on a request Access admitted for the application
const ADMITTED: AccessContext = { aud: AUDIENCE };

// the team's keys, as Access publishes them, counted
function certsServed(answer: () => Promise<unknown> = async () => CERTS): CertsFetcher & { urls: string[] } {
  const urls: string[] = [];
  return Object.assign(async (url: string) => {
    urls.push(url);
    return answer();
  }, { urls });
}

const certs = certsServed();

function request(headers: Record<string, string> = {}): Request {
  return new Request('https://api.test.local/registry/v1/admin/status', { headers });
}

async function outcomeOf(
  headers: Record<string, string>,
  // `access: null` is a request Access did not admit, which the platform gives no context
  { settings = SETTINGS, access = ADMITTED, fetcher = certs, now }: {
    settings?: AccessSettings,
    access?:   AccessContext | null,
    fetcher?:  CertsFetcher,
    now?:      number,
  } = {},
): Promise<Credential | ApiError> {
  try {
    return await authenticateAdmin(request(headers), settings, access ?? undefined, { certs: fetcher, ...(now === undefined ? {} : { now }) });
  } catch (error) {
    if (error instanceof ApiError) {
      return error;
    }
    throw error;
  }
}

async function withToken(token: string, options: Parameters<typeof outcomeOf>[1] = {}): Promise<Credential | ApiError> {
  return outcomeOf({ 'Cf-Access-Jwt-Assertion': token }, options);
}

t.test('a person Access admitted is taken by their email, with the role the list gives them', async t => {
  t.same(await withToken(await accessToken({ email: 'alice@example.com' })), { name: 'alice@example.com', role: 'admin' });
  t.same(await withToken(await accessToken({ email: 'olga@example.com' })), { name: 'olga@example.com', role: 'operator' });
  t.same(certs.urls.at(-1), `${ISSUER}/cdn-cgi/access/certs`, 'verified against the keys the team publishes');
});

t.test('an email is read in lowercase, the one spelling the list and the audit keep', async t => {
  t.same(await withToken(await accessToken({ email: 'Alice@Example.COM' })), { name: 'alice@example.com', role: 'admin' });
});

t.test('a service token is taken by its client ID', async t => {
  t.same(await withToken(await accessToken({ common_name: MONITOR })), { name: MONITOR, role: 'monitor' });
  t.same(await withToken(await accessToken({ email: '', common_name: MONITOR })), { name: MONITOR, role: 'monitor' },
    'an empty email beside it names nobody');
});

/*
 * Only ASCII letters are folded: Unicode's lowercasing turns the Kelvin sign
 * into `k`, which would make an identity Access tells apart from kate's hers.
 */
t.test('an identity is lowercased letter by ASCII letter, and nothing folds into one', async t => {
  const settings = { ...SETTINGS, COMET_REGISTRY_ADMINS: [ { id: 'kate@example.com', role: 'admin' } ] };
  const refused  = await withToken(await accessToken({ email: '\u212Aate@example.com' }), { settings });
  t.match(refused, { status: 403, details: { code: 'NOT_AN_ADMIN' } }, 'a Kelvin sign is no k');
  t.notMatch(refused, { name: 'kate@example.com' });
  t.same(await withToken(await accessToken({ email: 'KATE@example.com' }), { settings }), { name: 'kate@example.com', role: 'admin' });
});

t.test('a person Access admitted whom the list does not name is refused, and named in the log', async t => {
  const refused = await withToken(await accessToken({ email: 'mallory@example.com' }));
  t.match(refused, { status: 403, code: 'FORBIDDEN', message: 'mallory@example.com is not an administrator of this environment' });
  t.same((refused as ApiError).details, { code: 'NOT_AN_ADMIN' });
  t.same((refused as ApiError).logged, { name: 'mallory@example.com' });
});

t.test('an identity the audit cannot record as an actor is refused', async t => {
  const refused = await withToken(await accessToken({ email: 'alice+admin@example.com' }));
  t.match(refused, { status: 403, details: { code: 'NOT_AN_ADMIN' } }, 'a + is no character of an actor name');
});

/*
 * The context is the platform's word that Access admitted this request for
 * this application. Without it, the request reached the worker on a path the
 * application does not cover, and a token it carries proves nothing about
 * this request: it is refused whatever it carries.
 */
t.test('a request Access did not admit is refused, whatever token it carries', async t => {
  const token = await accessToken({ email: 'alice@example.com' });
  const without = await withToken(token, { access: null });
  t.match(without, { status: 403, message: 'Cloudflare Access did not admit this request' });
  t.same((without as ApiError).details, { code: 'ACCESS_REQUIRED' });

  const another = await withToken(token, { access: { aud: 'another-application' } });
  t.match(another, { status: 403, message: 'Cloudflare Access admitted this request for another application' });
  t.same((another as ApiError).details, { code: 'ACCESS_REQUIRED' });
});

t.test('a deployed environment requires the token, even with an Access context', async t => {
  const refused = await outcomeOf({}, { access: { aud: AUDIENCE, getIdentity: async () => ({ email: 'alice@example.com' }) } });
  t.match(refused, { status: 403, message: 'a Cloudflare Access token is required' });
  t.same((refused as ApiError).details, { code: 'ACCESS_REQUIRED' });
});

/*
 * `[access.dev]` gives `wrangler dev` an Access context and no token. In the
 * local environment alone, a request without a token is the identity the
 * context names; a token, where one is sent, is still verified.
 */
t.test('locally, a request without a token is the identity of the Access context', async t => {
  const local: AccessSettings = { ...SETTINGS, ENVIRONMENT: 'local', COMET_REGISTRY_ADMINS: [ { id: LOCAL_IDENTITY, role: 'admin' } ] };
  const access: AccessContext = { aud: AUDIENCE, getIdentity: async () => ({ email: LOCAL_IDENTITY.toUpperCase() }) };
  t.same(await outcomeOf({}, { settings: local, access }), { name: LOCAL_IDENTITY, role: 'admin' });

  const nameless = await outcomeOf({}, { settings: local, access: { aud: AUDIENCE, getIdentity: async () => undefined } });
  t.match(nameless, { status: 403, details: { code: 'ACCESS_REQUIRED' } }, 'a context naming nobody is no identity');

  const forged = await withToken('not.a.token', { settings: local, access });
  t.match(forged, { status: 403, details: { code: 'ACCESS_TOKEN_INVALID' } }, 'and a token sent locally is verified all the same');
});

t.test('a token that does not verify is refused, and why goes to the log alone', async t => {
  const other = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([ 1, 0, 1 ]), hash: 'SHA-256' },
    true,
    [ 'sign', 'verify' ],
  ) as CryptoKeyPair;
  const alice = { email: 'alice@example.com' };
  const now   = Math.floor(Date.now() / 1000);
  const cases: Array<[ string, string, string ]> = [
    [ 'not a JWT', 'not-a-token', 'the token is not a JWT' ],
    [ 'four segments', `${await accessToken(alice)}.more`, 'the token is not a JWT' ],
    [ 'a segment that is not base64url', 'a+b.c.d', 'a segment is not base64url' ],
    [ 'signed by another key', await accessToken(alice, { key: other.privateKey }), 'the signature does not verify' ],
    [ 'a key the team does not publish', await accessToken(alice, { header: { kid: 'retired' } }), 'the token names a signing key the team does not publish' ],
    [ 'no key named', await accessToken(alice, { header: { kid: undefined } }), 'the token names no signing key' ],
    [ 'not RS256', await accessToken(alice, { header: { alg: 'HS256' } }), 'the token is not signed with RS256' ],
    [ 'unsigned', await accessToken(alice, { header: { alg: 'none' } }), 'the token is not signed with RS256' ],
    [ 'another team', await accessToken(alice, { claims: { iss: 'https://another.cloudflareaccess.com' } }), 'the token is from another Access team' ],
    [ 'another application', await accessToken(alice, { claims: { aud: [ 'another-application' ] } }), 'the token is for another Access application' ],
    [ 'expired', await accessToken(alice, { claims: { exp: now - 60 } }), 'the token has expired' ],
    [ 'no expiry', await accessToken(alice, { claims: { exp: undefined } }), 'the token has expired' ],
    [ 'not valid yet', await accessToken(alice, { claims: { nbf: now + 600 } }), 'the token is not valid yet' ],
    [ 'nobody named', await accessToken({ common_name: '' }), 'the token names no person and no service token' ],
    // a client certificate's common name is chosen by whoever issued it, and is taken as no service token
    [ 'a common name that is no client ID', await accessToken({ common_name: 'alice@example.com' }), 'the token names no person and no service token' ],
    [ 'a client ID in capitals', await accessToken({ common_name: MONITOR.toUpperCase() }), 'the token names no person and no service token' ],
    [ 'an email of a client ID\'s form', await accessToken({ email: MONITOR }), 'the token\'s email has the form of a service token\'s client ID' ],
    // a base64url segment of a length no bytes encode to
    [ 'a signature of no possible length', `${(await accessToken(alice)).split('.').slice(0, 2).join('.')}.a`, 'the signature is not base64url' ],
    [ 'a signature that is not base64url', `${(await accessToken(alice)).split('.').slice(0, 2).join('.')}.a+b`, 'the signature is not base64url' ],
  ];
  for (const [ what, token, problem ] of cases) {
    const refused = await withToken(token);
    t.match(refused, { status: 403, code: 'FORBIDDEN', message: 'the Cloudflare Access token is not valid' }, what);
    t.same((refused as ApiError).details, { code: 'ACCESS_TOKEN_INVALID' }, `${what}: the answer says only that`);
    t.same((refused as ApiError).logged, { problem }, `${what}: the log says why`);
  }
});

t.test('a signature that is no base64url is refused before the keys are fetched', async t => {
  const fetcher = certsServed();
  const [ head, claims ] = (await accessToken({ email: 'alice@example.com' })).split('.');
  t.match(await withToken(`${head}.${claims}.a`, { fetcher }), { logged: { problem: 'the signature is not base64url' } });
  t.same(fetcher.urls, [], 'having asked nothing of Access');
});

t.test('a signature made over other claims does not verify', async t => {
  const [ head, , signature ] = (await accessToken({ email: 'olga@example.com' })).split('.');
  const [ , claims ] = (await accessToken({ email: 'alice@example.com' })).split('.');
  t.match(await withToken(`${head}.${claims}.${signature}`), { logged: { problem: 'the signature does not verify' } });
});

t.test('a clock half a minute off either way is taken', async t => {
  const token = await accessToken({ email: 'alice@example.com' });
  const exp   = Math.floor(Date.now() / 1000) + 3600;
  t.same(await withToken(token, { now: (exp + 20) * 1000 }), { name: 'alice@example.com', role: 'admin' }, 'just after expiry');
  t.match(await withToken(token, { now: (exp + 31) * 1000 }), { logged: { problem: 'the token has expired' } }, 'not later');
});

t.test('keys that cannot be read are Access not answering: a 503, and no one is admitted', async t => {
  const token = await accessToken({ email: 'alice@example.com' });
  const unreadable = await withToken(token, { fetcher: certsServed(async () => ({ keys: 'none' })) });
  t.match(unreadable, { status: 503, code: 'UPSTREAM_UNAVAILABLE', logged: { problem: 'the Access certs are not a set of keys' } });

  const failing = await withToken(token, { fetcher: certsServed(async () => { throw new ApiError('UPSTREAM_UNAVAILABLE', 'Cloudflare Access did not answer'); }) });
  t.match(failing, { status: 503, code: 'UPSTREAM_UNAVAILABLE' });
});

t.test('the deployed certs fetcher refuses a redirect and an answer that is not a key set', async t => {
  const original = globalThis.fetch;
  t.teardown(() => { globalThis.fetch = original; });
  const token = await accessToken({ email: 'alice@example.com' });
  const answers: Array<[ string, () => Response, string ]> = [
    [ 'a redirect', () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } }), 'the Access certs answered HTTP 302' ],
    [ 'an error', () => new Response('down', { status: 500 }), 'the Access certs answered HTTP 500' ],
    [ 'not JSON', () => new Response('<html>'), 'the Access certs are not JSON' ],
  ];
  for (const [ what, answer, problem ] of answers) {
    let redirect: string | undefined;
    globalThis.fetch = (async (input: Request) => {
      redirect = input.redirect;
      return answer();
    }) as typeof globalThis.fetch;
    const refused = await authenticateAdmin(request({ 'Cf-Access-Jwt-Assertion': token }), SETTINGS, ADMITTED).catch(error => error);
    t.match(refused, { status: 503, logged: { problem } }, what);
    t.equal(redirect, 'manual', `${what}: a redirect is never followed`);
  }

  globalThis.fetch = (async () => { throw new TypeError('network'); }) as typeof globalThis.fetch;
  const unreachable = await authenticateAdmin(request({ 'Cf-Access-Jwt-Assertion': token }), SETTINGS, ADMITTED).catch(error => error);
  t.match(unreachable, { status: 503, logged: { problem: 'the Access certs could not be read (TypeError)' } });

  globalThis.fetch = (async () => Response.json(CERTS)) as typeof globalThis.fetch;
  t.same(await authenticateAdmin(request({ 'Cf-Access-Jwt-Assertion': token }), SETTINGS, ADMITTED), { name: 'alice@example.com', role: 'admin' });
});

/*
 * No application, or nobody listed, is a closed administrative API, whatever
 * a request sends: the settings are read before the request is.
 */
t.test('an environment without an application or without admins is closed', async t => {
  const token = await accessToken({ email: 'alice@example.com' });
  const closed: AccessSettings[] = [
    { ...SETTINGS, ACCESS_AUD: '' },
    { ...SETTINGS, ACCESS_TEAM_DOMAIN: '   ' },
    { ENVIRONMENT: 'stage', COMET_REGISTRY_ADMINS: SETTINGS.COMET_REGISTRY_ADMINS },
    { ...SETTINGS, COMET_REGISTRY_ADMINS: [] },
    { ...SETTINGS, COMET_REGISTRY_ADMINS: '' },
    { ENVIRONMENT: 'stage', ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUDIENCE },
  ];
  for (const settings of closed) {
    t.match(await withToken(token, { settings }), {
      status:  403,
      message: 'the administrative API is not configured in this environment',
      details: { code: 'ACCESS_NOT_CONFIGURED' },
    });
    t.match(await outcomeOf({}, { settings, access: null }), { message: 'the administrative API is not configured in this environment' });
  }
});

t.test('the team domain is read with or without its scheme, and nothing else is a team', async t => {
  t.same(accessConfig({ ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUDIENCE }), { issuer: ISSUER, audience: AUDIENCE });
  t.same(accessConfig({ ACCESS_TEAM_DOMAIN: `https://${TEAM_DOMAIN.toUpperCase()}/`, ACCESS_AUD: ` ${AUDIENCE} ` }), { issuer: ISSUER, audience: AUDIENCE });
  for (const domain of [ 'evil.example.com', 'c3.cloudflareaccess.com.evil.test', 'http://c3.cloudflareaccess.com', 'a.b.cloudflareaccess.com' ]) {
    t.throws(() => accessConfig({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUDIENCE }), {
      message: 'the administrative API is misconfigured in this environment: ACCESS_TEAM_DOMAIN is malformed',
    }, domain);
  }
});

t.test('the role list is read from wrangler.toml, or from JSON in a local .dev.vars', async t => {
  const list = [ { id: 'alice@example.com', role: 'admin' }, { id: MONITOR, role: 'monitor' } ];
  const expected = new Map([ [ 'alice@example.com', 'admin' ], [ MONITOR, 'monitor' ] ]);
  t.same(listedAdmins(list), expected);
  t.same(listedAdmins(JSON.stringify(list)), expected);
  t.same(listedAdmins([ { id: MONITOR, role: 'reader' } ]), new Map([ [ MONITOR, 'reader' ] ]), 'a service token may read');
  t.same(listedAdmins('[{"id":"a@example.com","role":"admin"},{"id":"b@example.com","role":"admin"}]').size, 2,
    'the same fields in two entries are no repeat');
  t.same(listedAdmins(undefined), new Map());
  t.same(listedAdmins('  '), new Map());
});

t.test('a role list the worker cannot read closes the administrative API to everyone', async t => {
  const token = await accessToken({ email: 'alice@example.com' });
  const cases: Array<[ unknown, string ]> = [
    [ '{', 'COMET_REGISTRY_ADMINS is not JSON' ],
    [ { id: 'alice@example.com', role: 'admin' }, 'COMET_REGISTRY_ADMINS is not a list' ],
    [ 42, 'COMET_REGISTRY_ADMINS is not a list' ],
    [ [ 'alice@example.com' ], 'COMET_REGISTRY_ADMINS[0] is not an object' ],
    [ [ { id: 'alice@example.com' } ], 'COMET_REGISTRY_ADMINS[0] must have exactly id and role' ],
    [ [ { id: 'alice@example.com', role: 'admin', name: 'Alice' } ], 'COMET_REGISTRY_ADMINS[0] must have exactly id and role' ],
    [ [ { id: 'Alice@example.com', role: 'admin' } ], `COMET_REGISTRY_ADMINS[0].id must be 1 to 64 lowercase letters, digits, '.', '_', '@' or '-', the first a letter or a digit` ],
    [ [ { id: 'registry-cron:stage', role: 'admin' } ], `COMET_REGISTRY_ADMINS[0].id must be 1 to 64 lowercase letters, digits, '.', '_', '@' or '-', the first a letter or a digit` ],
    [ [ { id: 'alice@example.com', role: 'owner' } ], 'COMET_REGISTRY_ADMINS[0].role must be one of monitor, reader, operator, admin' ],
    [ [ { id: 'alice@example.com', role: 'reader' }, { id: 'alice@example.com', role: 'admin' } ], 'COMET_REGISTRY_ADMINS[1] lists alice@example.com a second time' ],
    // a service token is a secret, not a person: it may never approve or switch a version on
    [ [ { id: MONITOR, role: 'admin' } ], 'COMET_REGISTRY_ADMINS[0] is a service token, which may be listed as monitor or reader alone' ],
    [ [ { id: MONITOR, role: 'operator' } ], 'COMET_REGISTRY_ADMINS[0] is a service token, which may be listed as monitor or reader alone' ],
    // JSON.parse reads a field named twice by its last, without a word
    [ '[{"id":"bob@example.com","role":"reader","role":"admin"}]', 'COMET_REGISTRY_ADMINS[0] names role twice' ],
    [ '[{"id":"alice@example.com","role":"admin"},{"id":"bob@example.com","role":"reader","\\u0072ole":"admin"}]', 'COMET_REGISTRY_ADMINS[1] names role twice' ],
  ];
  for (const [ value, problem ] of cases) {
    const refused = await withToken(token, { settings: { ...SETTINGS, COMET_REGISTRY_ADMINS: value } });
    t.match(refused, {
      status:  403,
      message: 'the administrative API is misconfigured in this environment: COMET_REGISTRY_ADMINS is malformed',
      details: { code: 'ACCESS_MISCONFIGURED' },
      logged:  { problem },
    }, problem);
  }
});

t.test('roles nest: each takes every route the roles before it take', async t => {
  t.same(ROLES, [ 'monitor', 'reader', 'operator', 'admin' ]);
  t.same(ROLES.filter(required => allows('monitor', required)), [ 'monitor' ]);
  t.same(ROLES.filter(required => allows('reader', required)), [ 'monitor', 'reader' ]);
  t.same(ROLES.filter(required => allows('operator', required)), [ 'monitor', 'reader', 'operator' ]);
  t.same(ROLES.filter(required => allows('admin', required)), [ 'monitor', 'reader', 'operator', 'admin' ]);
});

t.test('an identity below the role a route needs is refused, and logged by name', async t => {
  const refused = refuseRole({ name: 'olga@example.com', role: 'operator' }, 'admin');
  t.match(refused, {
    status:  403,
    code:    'FORBIDDEN',
    message: 'olga@example.com has the role operator, and this route needs admin',
  });
  t.same(refused.details, { role: 'operator', requiredRole: 'admin' }, 'the answer says which role it needs');

  const warnings: unknown[][] = [];
  const response = failureResponse(refused, refused, {
    requestId: 'request-1',
    pathname:  '/registry/v1/admin/versions/v/activate',
    label:     'registry route',
    debug:     { error: () => undefined, warn: (...parameters: unknown[]) => warnings.push(parameters) },
  });
  t.equal(response.status, 403);
  t.same(warnings, [ [ 'registry route refused', {
    requestId:    'request-1',
    pathname:     '/registry/v1/admin/versions/v/activate',
    status:       403,
    code:         'FORBIDDEN',
    name:         'olga@example.com',
    role:         'operator',
    requiredRole: 'admin',
  } ] ], 'and the log line says who it was');
});
