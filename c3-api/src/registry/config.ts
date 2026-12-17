import type { Env } from '../../entrypoint.js';

import type { Address } from '../../lib/model/comet-registry.js';

import { isEnvironmentName } from './approval-message.js';
import { RegistryError } from './errors.js';
import { isRef, isRepository } from './source/github.js';

/*
 * The registry's settings, read from the environment in one place and by one
 * rule, so the importer, the cache and the status cannot disagree about what
 * an environment configured.
 *
 * A number that is unset or blank takes its default; anything else has to be
 * a whole number in its range. A setting set to something it does not take is
 * never acted on, and is named in `invalid`. Reads take the default in its
 * place, because a route cannot refuse to answer over how long a cache lives.
 * The import refuses to start while one of its own settings is invalid,
 * because what it would do then is not what anybody configured. And the
 * status raises every invalid setting at once, as `configuration-invalid`,
 * rather than leaving it to be found by the failures it causes.
 */
type RegistryConfig = {
  // how long an invocation holds the import before another may take it over
  leaseSeconds:            number,
  // how many markets the Cron imports per invocation
  marketsPerInvocation:    number,
  // how often discovery asks the source for a new commit
  upstreamIntervalSeconds: number,
  // the max-age public reads advertise
  snapshotTtlSeconds:      number,
  // how old an answer may be when D1 cannot be reached; zero switches the fallback off
  staleFallbackSeconds:    number,
  // how long a signed approval message may last, from when it is issued to when it ends
  approvalTtlSeconds:      number,
  /*
   * Whether a version switched on is announced (notifications.ts): no
   * webhook set, one set, or one set to something no message can go to.
   * Never the URL itself, which is a credential: the importer, the cache and
   * the status all build this, and none of them may log a secret by logging
   * it.
   */
  webhook:                 'off' | 'on' | 'invalid',
  /*
   * Who signs a version on (approval-message.ts): the two administrators
   * both of whom sign every activation, null while the list is unset or
   * invalid, which no activation can then meet; and during an administrator
   * change, the list before it, whose signatures still let the version they
   * switched on be served. The worker's Turnkey key appears by its public
   * key alone, null while it is unset or invalid: only the Turnkey reader
   * asks for the key itself (turnkeyKeyOf).
   */
  signers:                 ApprovalSigner[] | null,
  previousSigners:         ApprovalSigner[] | null,
  turnkeyPublicKey:        string | null,
  /*
   * What serving does with an active version whose signatures do not
   * verify (cache.ts): `enforce` serves nothing in its place, `report` serves
   * it and logs the failure, for the move from approvals that carry no
   * signatures to those that do.
   */
  serveCheck:              'enforce' | 'report',
  // every setting set to something it does not take, by the name it is set under
  invalid:                 string[],
};

// an administrator who signs activations, by the address they sign with and the Turnkey sub-organization that holds its key
type ApprovalSigner = {
  address:           Address,
  subOrganizationId: string,
};

// the worker's Turnkey API key, a P-256 pair as Turnkey's CLI writes it: the compressed public key and the private scalar, in hex
type TurnkeyKey = {
  publicKey:  string,
  privateKey: string,
};

type NumericSetting = Exclude<keyof RegistryConfig, 'invalid' | 'webhook' | 'signers' | 'previousSigners' | 'turnkeyPublicKey' | 'serveCheck'>;

// the whole numbers a setting takes, the largest a safe integer unless it says otherwise
type Range = { minimum: number, maximum?: number };

/*
 * Each number by the variable that sets it, with its default and the range it
 * takes: only the fallback window takes zero, which is how an environment
 * that would rather fail than serve an older version says so. A signed
 * approval message lasts a week at most: one zero too many would otherwise
 * keep a signature good for months, long after anybody remembers giving it.
 */
const NUMBERS = {
  leaseSeconds:            { name: 'COMET_SYNC_LEASE_SECONDS',          fallback: 900,   minimum: 1 },
  marketsPerInvocation:    { name: 'COMET_SYNC_MARKETS_PER_INVOCATION', fallback: 2,     minimum: 1 },
  upstreamIntervalSeconds: { name: 'COMET_UPSTREAM_CHECK_INTERVAL_S',   fallback: 86400, minimum: 1 },
  snapshotTtlSeconds:      { name: 'REGISTRY_SNAPSHOT_CACHE_TTL_S',     fallback: 300,   minimum: 1 },
  staleFallbackSeconds:    { name: 'REGISTRY_STALE_FALLBACK_MAX_S',     fallback: 3600,  minimum: 0 },
  approvalTtlSeconds:      { name: 'COMET_REGISTRY_APPROVAL_TTL_S',     fallback: 86400, minimum: 1, maximum: 604800 },
} as const;

// the settings an import reads, which it refuses to start with while one of them is invalid
const IMPORT_SETTINGS: ReadonlySet<string> = new Set([
  'COMET_SOURCE_REPOSITORY',
  'COMET_SOURCE_REF',
  NUMBERS.leaseSeconds.name,
  NUMBERS.marketsPerInvocation.name,
  NUMBERS.upstreamIntervalSeconds.name,
]);

const WEBHOOK = 'COMET_REGISTRY_WEBHOOK_URL';

const SIGNERS          = 'COMET_REGISTRY_APPROVAL_SIGNERS';
const PREVIOUS_SIGNERS = 'COMET_REGISTRY_APPROVAL_SIGNERS_PREVIOUS';
const TURNKEY_KEY      = 'COMET_REGISTRY_TURNKEY_API_KEY';
const SERVE_CHECK      = 'COMET_REGISTRY_SERVE_CHECK';

function requirementOf({ minimum, maximum }: Range): string {
  if (maximum !== undefined) {
    return `an integer from ${minimum} to ${maximum}`;
  }
  return minimum === 0 ? 'a non-negative integer' : 'a positive integer';
}

// what each setting takes, as a refusal names it
const REQUIREMENTS: Record<string, string> = {
  COMET_SOURCE_REPOSITORY: 'owner/repository',
  COMET_SOURCE_REF:        'a git ref',
  [WEBHOOK]:               'an https URL with no username or password',
  [SIGNERS]:               'JSON {"signers": [{"address", "subOrganizationId"}, …]} naming two administrators',
  [PREVIOUS_SIGNERS]:      'JSON {"signers": [{"address", "subOrganizationId"}, …]} naming two administrators',
  [TURNKEY_KEY]:           'JSON {"publicKey", "privateKey"}: a compressed P-256 public key and its private key, in hex',
  [SERVE_CHECK]:           'enforce or report',
  ...Object.fromEntries(Object.values(NUMBERS).map(number => [ number.name, requirementOf(number) ])),
};

/*
 * A number as the environment holds it: undefined when it is unset or blank,
 * and null when it is set to something that is not a whole number in its
 * range. Wrangler passes a quoted value as a string and an unquoted one as a
 * number, so both are read as the digits they are written with; a sign, a
 * fraction or an exponent is not a whole number written out.
 */
function numberOf(value: unknown, { minimum, maximum = Number.MAX_SAFE_INTEGER }: Range): number | null | undefined {
  const text = value === undefined || value === null ? '' : String(value).trim();
  if (text.length === 0) {
    return undefined;
  }
  const parsed = /^[0-9]+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

/*
 * The webhook a version switched on or approved is announced to, by the same
 * rule as a number: undefined when it is unset or blank, null when it is set
 * to anything but an https URL, or to one with a username or a password in
 * it, and the URL otherwise. A webhook takes no credentials of that kind, and
 * the Fetch standard's Request, which Node's follows, refuses a URL that
 * carries them. Only the notifier asks for the URL itself; everything else
 * learns from RegistryConfig whether one is set.
 */
function webhookUrlOf(env: Pick<Env, 'COMET_REGISTRY_WEBHOOK_URL'>): string | null | undefined {
  const text = String(env[WEBHOOK] ?? '').trim();
  if (text.length === 0) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  // its path is a credential, and the message names who changed what is served: neither travels in the clear
  return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.href : null;
}

/*
 * The addresses of the keys every developer has, Hardhat's test accounts #0
 * and #1, which sign the approvals of the tests and of a local worker. They
 * prove nothing anywhere else, so a list that names one counts as invalid
 * in every other environment.
 */
const PUBLIC_TEST_SIGNERS: ReadonlySet<string> = new Set([
  '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
  '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
]);

const TEST_ENVIRONMENTS: ReadonlySet<string> = new Set([ 'local', 'test' ]);

// a Turnkey id, as the organizations and sub-organizations have them
const TURNKEY_ID = /^[0-9A-Za-z-]{1,64}$/;

/*
 * A signer list as an environment sets it, by the same rule as a number:
 * undefined when it is unset or blank, null when it is anything but JSON
 * naming exactly two administrators, each by an address and a Turnkey
 * sub-organization, no address or sub-organization twice. Addresses are
 * compared in lowercase, and the list is sorted by them.
 */
function signersOf(value: unknown, environment: string): ApprovalSigner[] | null | undefined {
  const text = value === undefined || value === null ? '' : String(value).trim();
  if (text.length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const list = typeof(parsed) === 'object' && parsed !== null && !Array.isArray(parsed)
    && Object.keys(parsed).length === 1 ? (parsed as { signers?: unknown }).signers : undefined;
  if (!Array.isArray(list) || list.length !== 2) {
    return null;
  }
  const signers: ApprovalSigner[] = [];
  for (const entry of list) {
    if (typeof(entry) !== 'object' || entry === null || Array.isArray(entry) || Object.keys(entry).length !== 2) {
      return null;
    }
    const { address, subOrganizationId } = entry as Record<string, unknown>;
    if (typeof(address) !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)
      || typeof(subOrganizationId) !== 'string' || !TURNKEY_ID.test(subOrganizationId)) {
      return null;
    }
    signers.push({ address: address.toLowerCase() as Address, subOrganizationId });
  }
  const [ first, second ] = signers as [ ApprovalSigner, ApprovalSigner ];
  if (first.address === second.address || first.subOrganizationId === second.subOrganizationId) {
    return null;
  }
  if (!TEST_ENVIRONMENTS.has(environment) && signers.some(signer => PUBLIC_TEST_SIGNERS.has(signer.address))) {
    return null;
  }
  return signers.sort((left, right) => left.address < right.address ? -1 : 1);
}

/*
 * The worker's Turnkey key, by the same rule: undefined when it is unset or
 * blank, null when it is anything but JSON with a compressed P-256 public key
 * and a private key, in hex. Only the Turnkey reader asks for the key itself,
 * and nothing that holds it logs it.
 */
function turnkeyKeyOf(env: Pick<Env, 'COMET_REGISTRY_TURNKEY_API_KEY'>): TurnkeyKey | null | undefined {
  const text = String(env[TURNKEY_KEY] ?? '').trim();
  if (text.length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof(parsed) !== 'object' || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length !== 2) {
    return null;
  }
  const { publicKey, privateKey } = parsed as Record<string, unknown>;
  return typeof(publicKey) === 'string' && /^0[23][0-9a-fA-F]{64}$/.test(publicKey)
    && typeof(privateKey) === 'string' && /^[0-9a-fA-F]{64}$/.test(privateKey)
    ? { publicKey: publicKey.toLowerCase(), privateKey: privateKey.toLowerCase() }
    : null;
}

function registryConfig(env: Env): RegistryConfig {
  // the source has no default: what is not a repository and a ref names no source at all
  const invalid = [
    ...(isRepository(String(env.COMET_SOURCE_REPOSITORY ?? '')) ? [] : [ 'COMET_SOURCE_REPOSITORY' ]),
    ...(isRef(String(env.COMET_SOURCE_REF ?? '')) ? [] : [ 'COMET_SOURCE_REF' ]),
  ];
  const read = (setting: NumericSetting): number => {
    const { name, fallback } = NUMBERS[setting];
    const value = numberOf(env[name], NUMBERS[setting]);
    if (value === null) {
      invalid.push(name);
    }
    return value ?? fallback;
  };
  const webhook = (): RegistryConfig['webhook'] => {
    const url = webhookUrlOf(env);
    if (url === null) {
      invalid.push(WEBHOOK);
    }
    return url === undefined ? 'off' : url === null ? 'invalid' : 'on';
  };
  /*
   * The list every activation needs: unset is as unusable as invalid. A
   * message names the environment it is signed for, so an environment whose
   * name no message can carry has nobody who can sign one.
   */
  const signers = (): ApprovalSigner[] | null => {
    if (!isEnvironmentName(env.ENVIRONMENT)) {
      invalid.push('ENVIRONMENT');
      return null;
    }
    const list = signersOf(env[SIGNERS], env.ENVIRONMENT);
    if (list === undefined || list === null) {
      invalid.push(SIGNERS);
    }
    return list ?? null;
  };
  // the list before a change, which is unset but while one lasts
  const previousSigners = (): ApprovalSigner[] | null => {
    const list = signersOf(env[PREVIOUS_SIGNERS], env.ENVIRONMENT);
    if (list === null) {
      invalid.push(PREVIOUS_SIGNERS);
    }
    return list ?? null;
  };
  const turnkeyPublicKey = (): string | null => {
    const key = turnkeyKeyOf(env);
    if (key === undefined || key === null) {
      invalid.push(TURNKEY_KEY);
    }
    return key?.publicKey ?? null;
  };
  // unset is enforce; anything else it does not take is enforce too, and named
  const serveCheck = (): RegistryConfig['serveCheck'] => {
    const text = String(env[SERVE_CHECK] ?? '').trim();
    if (text === 'report') {
      return 'report';
    }
    if (text !== '' && text !== 'enforce') {
      invalid.push(SERVE_CHECK);
    }
    return 'enforce';
  };
  return {
    leaseSeconds:            read('leaseSeconds'),
    marketsPerInvocation:    read('marketsPerInvocation'),
    upstreamIntervalSeconds: read('upstreamIntervalSeconds'),
    snapshotTtlSeconds:      read('snapshotTtlSeconds'),
    staleFallbackSeconds:    read('staleFallbackSeconds'),
    approvalTtlSeconds:      read('approvalTtlSeconds'),
    webhook:                 webhook(),
    signers:                 signers(),
    previousSigners:         previousSigners(),
    turnkeyPublicKey:        turnkeyPublicKey(),
    serveCheck:              serveCheck(),
    invalid,
  };
}

/*
 * Refuses an import while any of its own settings is invalid, naming each
 * with what it takes, before anything is asked of the source or of D1.
 */
function assertImportable(config: RegistryConfig): void {
  const refused = config.invalid.filter(name => IMPORT_SETTINGS.has(name));
  if (refused.length > 0) {
    throw new RegistryError(
      'SOURCE_CONFIGURATION_INVALID',
      refused.map(name => `${name} must be ${REQUIREMENTS[name]}`).join('; '),
    );
  }
}

export type { ApprovalSigner, RegistryConfig, TurnkeyKey };
export { assertImportable, registryConfig, turnkeyKeyOf, webhookUrlOf };
