import type { Env } from '../../entrypoint.js';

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
  // how long an approval lets its version be switched on, from when it is given
  approvalTtlSeconds:      number,
  /*
   * Whether a version switched on or approved is announced (notifications.ts):
   * no webhook set, one set, or one set to something no message can go to.
   * Never the URL itself, which is a credential: the importer, the cache and
   * the status all build this, and none of them may log a secret by logging
   * it.
   */
  webhook:                 'off' | 'on' | 'invalid',
  // every setting set to something it does not take, by the name it is set under
  invalid:                 string[],
};

type NumericSetting = Exclude<keyof RegistryConfig, 'invalid' | 'webhook'>;

// the whole numbers a setting takes, the largest a safe integer unless it says otherwise
type Range = { minimum: number, maximum?: number };

/*
 * Each number by the variable that sets it, with its default and the range it
 * takes: only the fallback window takes zero, which is how an environment
 * that would rather fail than serve an older version says so. An approval
 * lasts a week at most: one zero too many would otherwise keep an approval
 * good for months, long after anybody remembers giving it.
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
  return {
    leaseSeconds:            read('leaseSeconds'),
    marketsPerInvocation:    read('marketsPerInvocation'),
    upstreamIntervalSeconds: read('upstreamIntervalSeconds'),
    snapshotTtlSeconds:      read('snapshotTtlSeconds'),
    staleFallbackSeconds:    read('staleFallbackSeconds'),
    approvalTtlSeconds:      read('approvalTtlSeconds'),
    webhook:                 webhook(),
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

export type { RegistryConfig };
export { assertImportable, numberOf, registryConfig, webhookUrlOf };
