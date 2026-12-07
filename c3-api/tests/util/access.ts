import type { Test } from 'tap';

/*
 * A Cloudflare Access team of the tests' own: its domain, the audience of its
 * administrative application, a signing key made for each run, and tokens
 * signed with it, as Access issues them.
 *
 * The audience is the one `[access.dev]` in wrangler.toml gives every request
 * the worker serves under `wrangler dev` and in the test harness, so a token
 * signed here is for the application the worker's Access context names.
 */
const TEAM_DOMAIN = 'c3-api-tests.cloudflareaccess.com';
const ISSUER      = `https://${TEAM_DOMAIN}`;
const AUDIENCE    = 'c3-api-local-admin';
const KID         = 'c3-api-tests-key';

// a service token's client ID, as Access writes one: the status monitor's in the tests
const MONITOR = '0123456789abcdef0123456789abcdef.access';

// the identity `[access.dev]` names, which a request without a token is in the local environment
const LOCAL_IDENTITY = 'local-admin@example.com';

const keys = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([ 1, 0, 1 ]), hash: 'SHA-256' },
  true,
  [ 'sign', 'verify' ],
) as CryptoKeyPair;

const publicJwk = await crypto.subtle.exportKey('jwk', keys.publicKey) as JsonWebKey;

// the keys the team publishes at /cdn-cgi/access/certs
const CERTS = { keys: [ { kid: KID, kty: 'RSA', alg: 'RS256', use: 'sig', n: publicJwk.n, e: publicJwk.e } ] };

function base64Url(bytes: Uint8Array | ArrayBuffer): string {
  return Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString('base64url');
}

function segment(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

type Claims = Record<string, unknown>;

/*
 * A token for `identity` — an email, or a service token's client ID, written
 * as Access writes each — valid for an hour from now. `claims` and `header`
 * replace what a test wants otherwise, and `key` signs with another key.
 */
async function accessToken(
  identity: { email: string } | { common_name: string },
  { claims = {}, header = {}, key = keys.privateKey }: { claims?: Claims, header?: Claims, key?: CryptoKey } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = segment({ alg: 'RS256', kid: KID, typ: 'JWT', ...header });
  const body = segment({
    iss: ISSUER,
    aud: [ AUDIENCE ],
    iat: now,
    nbf: now,
    exp: now + 3600,
    sub: 'sub',
    type: 'app',
    ...identity,
    ...claims,
  });
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${base64Url(signature)}`;
}

// a person's token, for the header the worker reads it from
async function asPerson(email: string): Promise<Record<string, string>> {
  return { 'Cf-Access-Jwt-Assertion': await accessToken({ email }) };
}

// a service token's, named by its client ID
async function asServiceToken(clientId: string): Promise<Record<string, string>> {
  return { 'Cf-Access-Jwt-Assertion': await accessToken({ common_name: clientId }) };
}

/*
 * The headers each of `identities` sends a request with, signed once: a
 * suite names its people by the short names its audit rows record. A name
 * the suite did not list is sent as it is, as a token that does not verify.
 */
async function credentials(identities: string[]): Promise<(identity: string) => Record<string, string>> {
  const signed = new Map(await Promise.all(identities.map(async identity => [ identity, await asPerson(identity) ] as const)));
  return identity => signed.get(identity) ?? { 'Cf-Access-Jwt-Assertion': identity };
}

/*
 * The test process's fetch, standing in for the team's certs: the harness
 * sends a worker's requests out through it. Every other request goes out as
 * it would. `answer` replaces the certs, and `fetched` counts the reads.
 */
function serveCerts(t: Test, answer: () => Response = () => Response.json(CERTS)): { fetched: () => number } {
  let count = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url !== `${ISSUER}/cdn-cgi/access/certs`) {
      return original(request);
    }
    count++;
    return answer();
  }) as typeof globalThis.fetch;
  t.teardown(() => { globalThis.fetch = original; });
  return { fetched: () => count };
}

/*
 * The invocation context the platform gives a request Access admitted for
 * the tests' application, for a test that calls the worker in Node, where
 * nothing sets one. It names nobody, as Access's own context does for a
 * client that is not a browser: who sent the request is its token. A test's
 * own context keeps its `waitUntil`.
 */
function admitted(execution?: ExecutionContext): ExecutionContext {
  return {
    waitUntil:              () => {},
    passThroughOnException: () => {},
    ...execution,
    access:                 { aud: AUDIENCE, getIdentity: async () => undefined },
  } as unknown as ExecutionContext;
}

type Admin = { id: string, role: 'monitor' | 'reader' | 'operator' | 'admin' };

/*
 * The settings of a worker whose administrative API this team's application
 * covers, with `admins` as its role list. They are strings, as a secret is,
 * so a test harness can give them over whatever a developer's .dev.vars says.
 */
function accessSettings(admins: Admin[]): Record<string, string> {
  return {
    ACCESS_TEAM_DOMAIN:    TEAM_DOMAIN,
    ACCESS_AUD:            AUDIENCE,
    COMET_REGISTRY_ADMINS: JSON.stringify(admins),
  };
}

export type { Admin };
export { AUDIENCE, CERTS, ISSUER, KID, LOCAL_IDENTITY, MONITOR, TEAM_DOMAIN, accessSettings, admitted, accessToken, credentials, asPerson, asServiceToken, serveCerts };
