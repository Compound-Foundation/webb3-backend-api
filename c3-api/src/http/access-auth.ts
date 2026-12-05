import type { Env } from '../../entrypoint.js';

import { ApiError } from './errors.js';

/*
 * Cloudflare Access authentication for the administrative registry routes.
 *
 * An Access application covers the administrative prefix of each deployed
 * hostname. Access logs a person in with their Cloudflare login, or admits a
 * service token, before a request reaches the worker, and the worker admits
 * a request only when all of these hold:
 *
 * 1. Cloudflare's Access context for the invocation (`ctx.access`) is there
 *    and names this environment's Access application (`ACCESS_AUD`). The
 *    platform sets it only on a request Access admitted, so a path the
 *    application does not cover, however it is spelt, is refused here rather
 *    than served.
 * 2. The `Cf-Access-Jwt-Assertion` token verifies: RS256, signed by a key of
 *    the team's (`ACCESS_TEAM_DOMAIN`), issued by that team, for this
 *    application, and inside its validity. It names who sent the request: a
 *    person's email, or a service token's client ID. The context alone does
 *    not, since for a client that is not a browser it carries the audience
 *    and nothing else.
 * 3. That identity is listed in `COMET_REGISTRY_ADMINS` with a role. A
 *    service token is a secret anyone holding it can send, not a person, so
 *    it is listed with a role that reads at most: two people approve and
 *    switch a version on, and a person holding a token could otherwise be
 *    both.
 *
 * On a machine of one's own, `[access.dev]` in wrangler.toml has `wrangler
 * dev` give every request an Access context, but no token. There, and in the
 * local environment alone, a request without a token is the identity the
 * context names (`ctx.access.getIdentity()`). Every deployed environment
 * requires the token.
 */

/*
 * What an identity may do. A role may call everything the one before it may,
 * so the order is the nesting: the status alone, then every administrative
 * read, then imports and overlay writes, then validating a version, approving
 * one, and switching versions on and off.
 */
const ROLES = [ 'monitor', 'reader', 'operator', 'admin' ] as const;

type Role = (typeof ROLES)[number];

function isRole(value: unknown): value is Role {
  return (ROLES as readonly unknown[]).includes(value);
}

function allows(held: Role, required: Role): boolean {
  return ROLES.indexOf(held) >= ROLES.indexOf(required);
}

/*
 * Who an admitted request is from, and what it may do. `name` is the Access
 * identity, which the audit records as the actor and the rate limiter counts
 * by, and `role` is the role the list gives it.
 */
type Credential = {
  name: string,
  role: Role,
};

/*
 * The part of the invocation's context the check reads: what the platform
 * sets on a request Access admitted, or nothing.
 */
type AccessContext = {
  readonly aud: string,
  getIdentity?(): Promise<Record<string, unknown> | undefined>,
};

type AccessSettings = Pick<Env, 'ENVIRONMENT' | 'ACCESS_TEAM_DOMAIN' | 'ACCESS_AUD' | 'COMET_REGISTRY_ADMINS'>;

const ADMINS        = 'COMET_REGISTRY_ADMINS';
const MISCONFIGURED = `the administrative API is misconfigured in this environment`;

/*
 * A setting the worker cannot read refuses every administrative request
 * rather than taking what it can: a typo must not quietly give somebody a
 * role, or keep one somebody meant to remove. Anyone may ask, so the answer
 * names the setting alone; the line logged under its request id says what is
 * wrong with it.
 */
function malformed(setting: string, problem: string): ApiError {
  return new ApiError('FORBIDDEN', `${MISCONFIGURED}: ${setting} is malformed`, { code: 'ACCESS_MISCONFIGURED' }, {}, { problem });
}

function notConfigured(): ApiError {
  return new ApiError('FORBIDDEN', `the administrative API is not configured in this environment`, { code: 'ACCESS_NOT_CONFIGURED' });
}

/*
 * A refusal of the request's credential. `code` tells a client which: that
 * Access did not admit the request for this application, or that its token
 * does not verify. What is wrong with a token goes to the log alone.
 */
function refused(code: 'ACCESS_REQUIRED' | 'ACCESS_TOKEN_INVALID', message: string, logged?: Record<string, unknown>): ApiError {
  return new ApiError('FORBIDDEN', message, { code }, {}, logged);
}

function invalidToken(problem: string): ApiError {
  return refused('ACCESS_TOKEN_INVALID', `the Cloudflare Access token is not valid`, { problem });
}

/*
 * An identity is recorded as the actor of everything it does. It is
 * lowercase, so a person has one spelling, and it has no `:`, so no identity
 * reads as the one the worker records by itself, `registry-cron:<environment>`.
 * An email and a service token's client ID fit; the 64 characters are the
 * longest the audit tables take.
 */
const NAME = /^[a-z0-9][a-z0-9._@-]{0,63}$/;

/*
 * A service token's client ID, as Access writes it: 32 lowercase hex digits
 * and `.access`. A token names a service token by its `common_name` claim,
 * which is the client ID on a service token and something else on another
 * kind of login, such as a client certificate's common name, chosen by
 * whoever issued the certificate: so a `common_name` is taken as a service
 * token only when it has this form.
 */
const SERVICE_TOKEN = /^[0-9a-f]{32}\.access$/;

// the roles a service token may be listed with: the status, and the administrative reads
const SERVICE_TOKEN_ROLES: readonly Role[] = [ 'monitor', 'reader' ];

/*
 * An identity in lowercase, the one spelling the list and the audit keep.
 * Only ASCII letters are folded: Unicode's own lowercasing turns some
 * letters into ASCII ones (the Kelvin sign into `k`), which would make an
 * identity Access tells apart from another the same here. Anything else is
 * left as it is, and NAME refuses it.
 */
function lowercase(identity: string): string {
  return identity.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

/*
 * A list in JSON that names a field twice in one entry is read by
 * JSON.parse with the last of them, without a word: an entry naming `role`
 * twice would be given its last role, whatever a reviewer read first. So the
 * text JSON.parse took is read again for a field named twice in one object,
 * at any depth, comparing names as JSON.parse reads them, so a letter written
 * as an escape hides no repeat. The text is JSON, so a string ends at the
 * first quote no backslash escapes, and a string is a field's name where a
 * colon follows it.
 */
function repeatedField(text: string): string | undefined {
  // for each object or list open at this point, the names of the object's fields so far, or null for a list
  const open: Array<Set<string> | null> = [];
  let entry = 0;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === '{') {
      open.push(new Set());
    } else if (char === '[') {
      open.push(null);
    } else if (char === '}' || char === ']') {
      open.pop();
    } else if (char === ',' && open.length === 1) {
      entry++;
    } else if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      let next = end + 1;
      while (next < text.length && ' \t\n\r'.includes(text[next]!)) {
        next++;
      }
      const names = open[open.length - 1];
      if (names && text[next] === ':') {
        const name = JSON.parse(text.slice(at, end + 1)) as string;
        if (names.has(name)) {
          return `${ADMINS}[${entry}] names ${open.length === 2 && (name === 'id' || name === 'role') ? name : 'a field'} twice`;
        }
        names.add(name);
      }
      at = end;
    }
  }
  return undefined;
}

/*
 * The identities of COMET_REGISTRY_ADMINS and their roles: a list of `{ id,
 * role }`, which wrangler.toml gives as an array of tables, and a local
 * .dev.vars as the same list in JSON. An identity is listed once, as it is
 * spelt, lowercase: one listed twice could be given two roles, and one with
 * a capital letter could never match the lowercase identity Access is read
 * as.
 */
function listedAdmins(value: unknown): Map<string, Role> {
  if (value === undefined || value === null) {
    return new Map();
  }
  let list = value;
  if (typeof(value) === 'string') {
    if (value.trim().length === 0) {
      return new Map();
    }
    try {
      list = JSON.parse(value);
    } catch {
      throw malformed(ADMINS, `${ADMINS} is not JSON`);
    }
    const repeated = repeatedField(value);
    if (repeated !== undefined) {
      throw malformed(ADMINS, repeated);
    }
  }
  if (!Array.isArray(list)) {
    throw malformed(ADMINS, `${ADMINS} is not a list`);
  }
  const admins = new Map<string, Role>();
  for (const [ index, entry ] of list.entries()) {
    const at = `${ADMINS}[${index}]`;
    if (typeof(entry) !== 'object' || entry === null || Array.isArray(entry)) {
      throw malformed(ADMINS, `${at} is not an object`);
    }
    // exactly these, so a misspelt field is refused rather than ignored
    if (Object.keys(entry).sort().join(',') !== 'id,role') {
      throw malformed(ADMINS, `${at} must have exactly id and role`);
    }
    const { id, role } = entry as Record<string, unknown>;
    if (typeof(id) !== 'string' || !NAME.test(id)) {
      throw malformed(ADMINS, `${at}.id must be 1 to 64 lowercase letters, digits, '.', '_', '@' or '-', the first a letter or a digit`);
    }
    if (!isRole(role)) {
      throw malformed(ADMINS, `${at}.role must be one of ${ROLES.join(', ')}`);
    }
    if (SERVICE_TOKEN.test(id) && !SERVICE_TOKEN_ROLES.includes(role)) {
      throw malformed(ADMINS, `${at} is a service token, which may be listed as ${SERVICE_TOKEN_ROLES.join(' or ')} alone`);
    }
    if (admins.has(id)) {
      throw malformed(ADMINS, `${at} lists ${id} a second time`);
    }
    admins.set(id, role);
  }
  return admins;
}

/*
 * The Access application of an environment: the team that issues its tokens,
 * as `https://<team>.cloudflareaccess.com`, and the application's audience
 * tag. Null while either is unset, which closes the administrative API.
 */
type AccessConfig = {
  issuer:   string,
  audience: string,
};

const TEAM_DOMAIN = /^[a-z0-9-]+\.cloudflareaccess\.com$/;

function accessConfig(settings: Pick<AccessSettings, 'ACCESS_TEAM_DOMAIN' | 'ACCESS_AUD'>): AccessConfig | null {
  const domain   = (settings.ACCESS_TEAM_DOMAIN ?? '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '');
  const audience = (settings.ACCESS_AUD ?? '').trim();
  if (domain.length === 0 || audience.length === 0) {
    return null;
  }
  if (!TEAM_DOMAIN.test(domain)) {
    throw malformed('ACCESS_TEAM_DOMAIN', `ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com`);
  }
  return { issuer: `https://${domain}`, audience };
}

/*
 * Reads the JSON the team publishes its signing keys as. One that cannot be
 * read is the platform not answering, a 503: without the keys no token can
 * be verified, and none is taken.
 */
type CertsFetcher = (url: string) => Promise<unknown>;

const CERTS_TIMEOUT_MS = 5_000;

/*
 * The runtime's fetch, with a short timeout and no redirect: a redirect comes
 * back as a 3xx, which is not a set of keys.
 */
const fetchCerts: CertsFetcher = async url => {
  let response: Response;
  try {
    response = await fetch(new Request(url, { redirect: 'manual', signal: AbortSignal.timeout(CERTS_TIMEOUT_MS) }));
  } catch (error) {
    throw new ApiError('UPSTREAM_UNAVAILABLE', `Cloudflare Access did not answer`, undefined, {}, {
      problem: `the Access certs could not be read (${error instanceof Error ? error.name : 'error'})`,
    });
  }
  if (!response.ok) {
    throw new ApiError('UPSTREAM_UNAVAILABLE', `Cloudflare Access did not answer`, undefined, {}, {
      problem: `the Access certs answered HTTP ${response.status}`,
    });
  }
  try {
    return await response.json();
  } catch {
    throw new ApiError('UPSTREAM_UNAVAILABLE', `Cloudflare Access did not answer`, undefined, {}, {
      problem: `the Access certs are not JSON`,
    });
  }
};

// how far apart the team's clock and the worker's may be on a token's validity, in seconds
const LEEWAY_S = 30;

const SEGMENT = /^[A-Za-z0-9_-]*$/;

function base64UrlBytes(segment: string): Uint8Array<ArrayBuffer> {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (segment.length % 4)) % 4);
  const binary = atob(base64);
  const bytes  = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function jsonObjectOf(segment: string): Record<string, unknown> {
  if (!SEGMENT.test(segment)) {
    throw invalidToken(`a segment is not base64url`);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(base64UrlBytes(segment)));
  } catch {
    throw invalidToken(`a segment is not JSON`);
  }
  if (typeof(value) !== 'object' || value === null || Array.isArray(value)) {
    throw invalidToken(`a segment is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

// the team's RSA key that `kid` names, from the keys it publishes now
async function signingKey(issuer: string, kid: string, certs: CertsFetcher): Promise<CryptoKey> {
  const published = await certs(`${issuer}/cdn-cgi/access/certs`);
  const keys = typeof(published) === 'object' && published !== null ? (published as { keys?: unknown }).keys : undefined;
  if (!Array.isArray(keys)) {
    throw new ApiError('UPSTREAM_UNAVAILABLE', `Cloudflare Access did not answer`, undefined, {}, {
      problem: `the Access certs are not a set of keys`,
    });
  }
  const jwk = (keys as unknown[]).find((key): key is { n: string, e: string } => {
    if (typeof(key) !== 'object' || key === null) {
      return false;
    }
    const { kid: named, kty, alg, n, e } = key as Record<string, unknown>;
    return named === kid && kty === 'RSA' && (alg === undefined || alg === 'RS256') && typeof(n) === 'string' && typeof(e) === 'string';
  });
  if (jwk === undefined) {
    throw invalidToken(`the token names a signing key the team does not publish`);
  }
  try {
    return await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      [ 'verify' ],
    );
  } catch {
    throw invalidToken(`the signing key the token names cannot be imported`);
  }
}

/*
 * Verifies an Access token and returns the identity it names, lowercase: a
 * person's `email`, or a service token's `common_name`, its client ID.
 */
async function verifyAccessToken(token: string, config: AccessConfig, certs: CertsFetcher, now: number): Promise<string> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw invalidToken(`the token is not a JWT`);
  }
  const [ headerPart, claimsPart, signaturePart ] = parts as [ string, string, string ];
  const header = jsonObjectOf(headerPart);
  const claims = jsonObjectOf(claimsPart);
  if (header.alg !== 'RS256') {
    throw invalidToken(`the token is not signed with RS256`);
  }
  const kid = header.kid;
  if (typeof(kid) !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(kid)) {
    throw invalidToken(`the token names no signing key`);
  }
  // decoded before the keys are fetched: a signature that is no base64url costs no request
  let signature: Uint8Array<ArrayBuffer>;
  try {
    if (!SEGMENT.test(signaturePart)) {
      throw new TypeError(`not base64url`);
    }
    signature = base64UrlBytes(signaturePart);
  } catch {
    throw invalidToken(`the signature is not base64url`);
  }
  const key   = await signingKey(config.issuer, kid, certs);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    signature,
    new TextEncoder().encode(`${headerPart}.${claimsPart}`),
  );
  if (!valid) {
    throw invalidToken(`the signature does not verify`);
  }
  if (claims.iss !== config.issuer) {
    throw invalidToken(`the token is from another Access team`);
  }
  const audiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [ claims.aud ];
  if (!audiences.includes(config.audience)) {
    throw invalidToken(`the token is for another Access application`);
  }
  const seconds = now / 1000;
  if (typeof(claims.exp) !== 'number' || claims.exp + LEEWAY_S <= seconds) {
    throw invalidToken(`the token has expired`);
  }
  if (typeof(claims.nbf) === 'number' && claims.nbf - LEEWAY_S > seconds) {
    throw invalidToken(`the token is not valid yet`);
  }
  /*
   * A person is named by a non-empty email, and a service token by a client
   * ID in `common_name`, with no email. Neither can be read as the other: a
   * client ID has no `@`, and an email of a client ID's form is refused.
   */
  if (typeof(claims.email) === 'string' && claims.email.length > 0) {
    const email = lowercase(claims.email);
    if (SERVICE_TOKEN.test(email)) {
      throw invalidToken(`the token's email has the form of a service token's client ID`);
    }
    return email;
  }
  if (typeof(claims.common_name) === 'string' && SERVICE_TOKEN.test(claims.common_name)) {
    return claims.common_name;
  }
  throw invalidToken(`the token names no person and no service token`);
}

/*
 * The identity the local Access context names, which `[access.dev]` in
 * wrangler.toml sets for `wrangler dev`.
 */
async function localIdentity(access: AccessContext): Promise<string> {
  const identity = await access.getIdentity?.();
  const email    = identity?.email;
  if (typeof(email) !== 'string' || email.length === 0) {
    throw refused('ACCESS_REQUIRED', `a Cloudflare Access token is required`);
  }
  return lowercase(email);
}

type AuthenticationOptions = {
  certs?: CertsFetcher,
  now?:   number,
};

/*
 * Admits a request to the administrative routes, or refuses it. The
 * environment's settings are read before the request, so a misconfigured or
 * unconfigured environment answers the same whatever a request sends: an
 * environment with no Access application or no admins listed refuses every
 * request rather than defaulting to open.
 */
async function authenticateAdmin(
  request: Request,
  settings: AccessSettings,
  access: AccessContext | undefined,
  { certs = fetchCerts, now = Date.now() }: AuthenticationOptions = {},
): Promise<Credential> {
  const config = accessConfig(settings);
  const admins = listedAdmins(settings.COMET_REGISTRY_ADMINS);
  if (config === null || admins.size === 0) {
    throw notConfigured();
  }
  if (access === undefined || access === null) {
    throw refused('ACCESS_REQUIRED', `Cloudflare Access did not admit this request`);
  }
  if (access.aud !== config.audience) {
    throw refused('ACCESS_REQUIRED', `Cloudflare Access admitted this request for another application`);
  }
  const token = request.headers.get('cf-access-jwt-assertion');
  let name: string;
  if (token !== null && token.length > 0) {
    name = await verifyAccessToken(token, config, certs, now);
  } else if (settings.ENVIRONMENT === 'local') {
    name = await localIdentity(access);
  } else {
    throw refused('ACCESS_REQUIRED', `a Cloudflare Access token is required`);
  }
  /*
   * Who was refused goes to the log as well as the answer: an identity Access
   * admitted that is listed nowhere is one somebody gave a login to and not
   * a role, or forgot to remove from the Access policy.
   */
  if (!NAME.test(name)) {
    throw new ApiError('FORBIDDEN', `the Access identity ${name} cannot be recorded as an actor`, { code: 'NOT_AN_ADMIN' }, {}, { name });
  }
  const role = admins.get(name);
  if (role === undefined) {
    throw new ApiError('FORBIDDEN', `${name} is not an administrator of this environment`, { code: 'NOT_AN_ADMIN' }, {}, { name });
  }
  return { name, role };
}

/*
 * An identity the list knows, on a route its role does not reach: a 403 that
 * says, in the answer and the line logged about it, who it was and which role
 * the route needs.
 */
function refuseRole(credential: Credential, required: Role): ApiError {
  return new ApiError(
    'FORBIDDEN',
    `${credential.name} has the role ${credential.role}, and this route needs ${required}`,
    { role: credential.role, requiredRole: required },
    {},
    { name: credential.name, role: credential.role, requiredRole: required },
  );
}

export type { AccessContext, AccessSettings, CertsFetcher, Credential, Role };
export { ROLES, accessConfig, allows, authenticateAdmin, listedAdmins, refuseRole, verifyAccessToken };
