import t from 'tap';

import { unstable_readConfig } from 'wrangler';

import type { Env } from '../../../entrypoint.js';

import { cacheDepsOf } from '../../../src/registry/cache.js';
import { assertImportable, registryConfig, webhookUrlOf } from '../../../src/registry/config.js';
import { isRegistryError } from '../../../src/registry/errors.js';
import { importerDeps } from '../../../src/registry/scheduled.js';

import { OTHER_SIGNERS, TEST_SIGNERS, TEST_TURNKEY_KEY, signerListOf } from '../../util/fake-turnkey.js';
import { quietLog } from '../../util/quiet-log.js';
import { makeTestEnv } from '../../util/test-env.js';

/*
 * The registry's settings are read in one place and by one rule, so the
 * importer, the cache and the status cannot disagree about what an
 * environment configured: unset and blank are the default, and anything else
 * is a whole number in the setting's range or not used at all — named, and
 * answered with the default by a read.
 */

// who signs in the tests' environment, and the key it reads Turnkey with (test-env.ts); serving enforces the check
const SIGNING = {
  signers:          TEST_SIGNERS.map(({ address, subOrganizationId }) => ({ address, subOrganizationId }))
    .sort((left, right) => left.address < right.address ? -1 : 1),
  previousSigners:  null,
  turnkeyPublicKey: TEST_TURNKEY_KEY.publicKey,
  serveCheck:       'enforce',
};

const DEFAULTS = {
  leaseSeconds:            900,
  marketsPerInvocation:    2,
  upstreamIntervalSeconds: 86400,
  snapshotTtlSeconds:      300,
  staleFallbackSeconds:    3600,
  approvalTtlSeconds:      86400,
  webhook:                 'off',
  ...SIGNING,
};

// an environment as wrangler gives it, where an unquoted value arrives as a number
function envOf(overrides: Record<string, unknown>): Env {
  return makeTestEnv(overrides as Partial<Env>);
}

function configOf(overrides: Record<string, unknown>) {
  return registryConfig(envOf(overrides));
}

t.test('unset and blank settings take their defaults', async t => {
  t.same(configOf({}), { ...DEFAULTS, invalid: [] }, 'the values every environment configures are the defaults');

  const blank = configOf({
    COMET_SYNC_LEASE_SECONDS:          undefined,
    COMET_SYNC_MARKETS_PER_INVOCATION: '',
    COMET_UPSTREAM_CHECK_INTERVAL_S:   '  ',
    REGISTRY_SNAPSHOT_CACHE_TTL_S:     '',
    REGISTRY_STALE_FALLBACK_MAX_S:     '',
    COMET_REGISTRY_APPROVAL_TTL_S:     undefined,
  });
  t.same(blank, { ...DEFAULTS, invalid: [] }, 'blank is unset, for every setting alike');
  t.equal(blank.staleFallbackSeconds, 3600, 'so a blank fallback window does not switch the fallback off');
});

t.test('a whole number is read as written, quoted or not', async t => {
  t.same(configOf({
    COMET_SYNC_LEASE_SECONDS:          '600',
    COMET_SYNC_MARKETS_PER_INVOCATION: 5,
    COMET_UPSTREAM_CHECK_INTERVAL_S:   ' 3600 ',
    REGISTRY_SNAPSHOT_CACHE_TTL_S:     60,
    REGISTRY_STALE_FALLBACK_MAX_S:     '0',
    COMET_REGISTRY_APPROVAL_TTL_S:     7200,
  }), {
    leaseSeconds:            600,
    marketsPerInvocation:    5,
    upstreamIntervalSeconds: 3600,
    snapshotTtlSeconds:      60,
    staleFallbackSeconds:    0,
    approvalTtlSeconds:      7200,
    webhook:                 'off',
    ...SIGNING,
    invalid:                 [],
  }, 'a number wrangler passes unquoted counts as the same number, and zero switches the fallback off');
});

/*
 * A signed message lets its version be switched on for a second up to a
 * week. A value past that is a typo — one zero too many leaves a signature
 * good for months — and stands for nothing but the default.
 */
t.test('a signed message lasts a second up to a week, and anything else is named', async t => {
  t.equal(configOf({ COMET_REGISTRY_APPROVAL_TTL_S: '1' }).approvalTtlSeconds, 1, 'a second is the least');
  t.equal(configOf({ COMET_REGISTRY_APPROVAL_TTL_S: '604800' }).approvalTtlSeconds, 604800, 'and a week the most');
  for (const value of [ '0', '604801', '8640000', '99999999999999999999' ]) {
    const config = configOf({ COMET_REGISTRY_APPROVAL_TTL_S: value });
    t.same(config.invalid, [ 'COMET_REGISTRY_APPROVAL_TTL_S' ], `${value} is out of its range, and named`);
    t.equal(config.approvalTtlSeconds, 86400, 'and a day, the default, stands in for it');
  }
  t.doesNotThrow(() => assertImportable(configOf({ COMET_REGISTRY_APPROVAL_TTL_S: '0' })),
    'the import, which approves nothing, runs whatever it is set to');
});

/*
 * The webhook a move is announced to is an https URL, whose
 * path is its credential. The configuration says whether one is set, and
 * never holds it: the importer, the cache and the status all build it.
 */
t.test('the webhook is on, off or invalid, and the configuration never holds it', async t => {
  const url = 'https://hooks.example.test/services/T0SECRET/B0SECRET/webhook-secret';

  for (const value of [ undefined, '', '   ' ]) {
    t.same(configOf({ COMET_REGISTRY_WEBHOOK_URL: value }), { ...DEFAULTS, invalid: [] }, `${JSON.stringify(value)} is no webhook`);
  }

  const on = configOf({ COMET_REGISTRY_WEBHOOK_URL: ` ${url}\n` });
  t.same(on, { ...DEFAULTS, webhook: 'on', invalid: [] }, 'an https URL is one, around whatever whitespace it was put with');
  t.notOk(JSON.stringify(on).includes('T0SECRET'), 'and the configuration says no more than that');
  t.equal(webhookUrlOf(makeTestEnv({ COMET_REGISTRY_WEBHOOK_URL: url })), url, 'the notifier alone reads the URL');
  t.equal(webhookUrlOf(makeTestEnv({ COMET_REGISTRY_WEBHOOK_URL: 'https://HOOKS.Example.TEST:443/services/T0' })),
    'https://hooks.example.test/services/T0', 'as the runtime parses it');

  for (const value of [
    'http://hooks.example.test/services/T0', 'hooks.example.test/services/T0', 'not a url', 'ftp://hooks.example.test/x',
    // a username or a password in the URL, which no webhook takes and the Fetch standard's Request refuses
    'https://user:secret@hooks.example.test/services/T0', 'https://user@hooks.example.test/services/T0', 'https://:secret@hooks.example.test/services/T0',
  ]) {
    const config = configOf({ COMET_REGISTRY_WEBHOOK_URL: value });
    t.equal(config.webhook, 'invalid', `${JSON.stringify(value)} is no webhook a message can go to`);
    t.same(config.invalid, [ 'COMET_REGISTRY_WEBHOOK_URL' ], 'and is named, by the secret it is set under');
    t.equal(webhookUrlOf(makeTestEnv({ COMET_REGISTRY_WEBHOOK_URL: value })), null, 'so nothing is sent to it');
  }
  t.doesNotThrow(() => assertImportable(configOf({ COMET_REGISTRY_WEBHOOK_URL: 'not a url' })),
    'the import, which announces nothing, runs whatever it is set to');
});

t.test('anything else is named, and the default stands in for it', async t => {
  for (const value of [ '24h', '-1', '1.5', '1e3', '0x10', 'NaN', '99999999999999999999' ]) {
    const config = configOf({ COMET_UPSTREAM_CHECK_INTERVAL_S: value });
    t.same(config.invalid, [ 'COMET_UPSTREAM_CHECK_INTERVAL_S' ], `${JSON.stringify(value)} is not a whole number of seconds`);
    t.equal(config.upstreamIntervalSeconds, 86400, 'and reads as the default');
  }

  const zero = configOf({ COMET_SYNC_LEASE_SECONDS: '0', REGISTRY_SNAPSHOT_CACHE_TTL_S: '0' });
  t.same(zero.invalid, [ 'COMET_SYNC_LEASE_SECONDS', 'REGISTRY_SNAPSHOT_CACHE_TTL_S' ],
    'zero is a value only the fallback window takes');

  const source = configOf({ COMET_SOURCE_REPOSITORY: 'comet', COMET_SOURCE_REF: 'refs/heads/../evil' });
  t.same(source.invalid, [ 'COMET_SOURCE_REPOSITORY', 'COMET_SOURCE_REF' ],
    'and a source that is not owner/repository at a git ref is named too: it has no default');
});

t.test('the cache reads what the importer and the status read', async t => {
  const env = makeTestEnv({ REGISTRY_SNAPSHOT_CACHE_TTL_S: '120', REGISTRY_STALE_FALLBACK_MAX_S: '' });
  t.same(
    [ cacheDepsOf(env, quietLog).ttlSeconds, cacheDepsOf(env, quietLog).staleSeconds ],
    [ 120, 3600 ],
    'a blank fallback window keeps the fallback, as a blank import setting keeps its default',
  );
  t.equal(cacheDepsOf(makeTestEnv({ REGISTRY_STALE_FALLBACK_MAX_S: 'off' }), quietLog).staleSeconds, 3600,
    'and a window that is no number is answered with the default, as the status says');
  t.equal(cacheDepsOf(makeTestEnv({ REGISTRY_STALE_FALLBACK_MAX_S: '0' }), quietLog).staleSeconds, 0,
    'while zero switches it off');
});

/*
 * The import refuses to start while a setting of its own is invalid, before
 * it asks anything of the source or of D1, and names every one of them with
 * what it takes. A read setting does not stop it.
 */
t.test('the import refuses its own invalid settings, all of them at once', async t => {
  const env = makeTestEnv({ COMET_UPSTREAM_CHECK_INTERVAL_S: '24h', COMET_SYNC_LEASE_SECONDS: '-1' });
  try {
    importerDeps(env, quietLog);
    t.fail('the import starts');
  } catch (error) {
    t.ok(isRegistryError(error) && error.code === 'SOURCE_CONFIGURATION_INVALID', 'the import is refused');
    t.equal(
      (error as Error).message,
      'COMET_SYNC_LEASE_SECONDS must be a positive integer; COMET_UPSTREAM_CHECK_INTERVAL_S must be a positive integer',
      'naming each setting with what it takes',
    );
  }

  t.doesNotThrow(() => assertImportable(configOf({ REGISTRY_STALE_FALLBACK_MAX_S: 'off' })),
    'a setting only reads take is answered with its default, and the import runs');
  t.same(importerDeps(envOf({ COMET_SYNC_MARKETS_PER_INVOCATION: 7 }), quietLog).config, {
    leaseSeconds:            900,
    marketsPerInvocation:    7,
    upstreamIntervalSeconds: 86400,
  }, 'and the importer runs with the values the status reports');
});

/*
 * Who signs an activation is JSON naming exactly two administrators, each by
 * the address they sign with and the Turnkey sub-organization that holds its
 * key. Anything else is named, and leaves nobody who can sign: there is no
 * default list. The keys of Hardhat's accounts are public, so a list that
 * names one counts only where the tests and a local worker run.
 */
t.test('the administrators are a list of two, and anything else is named and signs nothing', async t => {
  const [ first, second ] = OTHER_SIGNERS.map(({ address, subOrganizationId }) => ({ address, subOrganizationId })) as [
    { address: string, subOrganizationId: string },
    { address: string, subOrganizationId: string },
  ];
  const listOf = (signers: unknown[]) => JSON.stringify({ signers });

  t.same(configOf({ COMET_REGISTRY_APPROVAL_SIGNERS: listOf([ { ...second, address: second.address.toUpperCase().replace(/^0X/, '0x') }, first ]) }).signers,
    [ first, second ].sort((left, right) => left.address < right.address ? -1 : 1),
    'an address in any case is taken in lowercase, and the list sorted by address');

  for (const [ name, value ] of [
    [ 'unset',                         undefined ],
    [ 'blank',                         ' ' ],
    [ 'not JSON',                      '{' ],
    [ 'a list without its key',        JSON.stringify([ first, second ]) ],
    [ 'one administrator',             listOf([ first ]) ],
    [ 'three',                         listOf([ first, second, { ...first, address: `0x${'12'.repeat(20)}`, subOrganizationId: 'x' } ]) ],
    [ 'one address twice',             listOf([ first, { ...second, address: first.address.toUpperCase().replace(/^0X/, '0x') } ]) ],
    [ 'one sub-organization twice',    listOf([ first, { ...second, subOrganizationId: first.subOrganizationId } ]) ],
    [ 'a field more',                  listOf([ { ...first, name: 'alice' }, second ]) ],
    [ 'an address that is none',       listOf([ { ...first, address: '0x1234' }, second ]) ],
    [ 'a sub-organization that is none', listOf([ { ...first, subOrganizationId: 'a b' }, second ]) ],
    [ 'a key more',                    JSON.stringify({ signers: [ first, second ], threshold: 2 }) ],
  ] as const) {
    const config = configOf({ COMET_REGISTRY_APPROVAL_SIGNERS: value });
    t.equal(config.signers, null, `${name} names nobody`);
    t.same(config.invalid, [ 'COMET_REGISTRY_APPROVAL_SIGNERS' ], 'and is named');
  }

  const production = configOf({ ENVIRONMENT: 'production' });
  t.equal(production.signers, null, 'Hardhat\'s accounts sign nothing outside the tests and a local worker');
  t.same(production.invalid, [ 'COMET_REGISTRY_APPROVAL_SIGNERS' ], 'and the list that names them is named');
  t.same(configOf({ ENVIRONMENT: 'production', COMET_REGISTRY_APPROVAL_SIGNERS: listOf([ first, second ]) }).invalid, [],
    'while other administrators are taken there');
  t.same(configOf({ ENVIRONMENT: 'local' }).invalid, [], 'and Hardhat\'s are taken by a local worker');

  const unnamed = configOf({ ENVIRONMENT: 'pro duction' });
  t.equal(unnamed.signers, null, 'an environment whose name no message can carry has nobody to sign one');
  t.same(unnamed.invalid, [ 'ENVIRONMENT' ], 'and its name is named');

  t.doesNotThrow(() => assertImportable(configOf({ COMET_REGISTRY_APPROVAL_SIGNERS: '{' })),
    'the import, which switches nothing on, runs whatever it is set to');
});

/*
 * The list before an administrator change is set only while the change
 * lasts: unset is no change, and not named.
 */
t.test('the list before an administrator change is unset but during one', async t => {
  t.equal(configOf({}).previousSigners, null, 'unset is no change');
  t.same(configOf({}).invalid, [], 'and is not named');
  const changing = configOf({ COMET_REGISTRY_APPROVAL_SIGNERS_PREVIOUS: signerListOf(OTHER_SIGNERS) });
  t.same(changing.previousSigners?.map(signer => signer.address), OTHER_SIGNERS.map(signer => signer.address).sort(), 'a list is read as the list is');
  const invalid = configOf({ COMET_REGISTRY_APPROVAL_SIGNERS_PREVIOUS: '[]' });
  t.equal(invalid.previousSigners, null, 'one that is not a list of two counts for nothing');
  t.same(invalid.invalid, [ 'COMET_REGISTRY_APPROVAL_SIGNERS_PREVIOUS' ], 'and is named');
});

/*
 * The worker's Turnkey key is a secret: the configuration names it by its
 * public key alone, which the status reports for a monitor to compare with
 * the register.
 */
t.test('the Turnkey key appears by its public key alone, and anything else is named', async t => {
  const config = configOf({ COMET_REGISTRY_TURNKEY_API_KEY: JSON.stringify({
    publicKey:  TEST_TURNKEY_KEY.publicKey.toUpperCase(),
    privateKey: TEST_TURNKEY_KEY.privateKey.toUpperCase(),
  }) });
  t.equal(config.turnkeyPublicKey, TEST_TURNKEY_KEY.publicKey, 'a key in either case, by its public key in lowercase');
  t.notOk(JSON.stringify(config).toLowerCase().includes(TEST_TURNKEY_KEY.privateKey), 'and never its private key');

  for (const [ name, value ] of [
    [ 'unset',                    undefined ],
    [ 'not JSON',                 TEST_TURNKEY_KEY.privateKey ],
    [ 'an uncompressed key',      JSON.stringify({ ...TEST_TURNKEY_KEY, publicKey: `04${TEST_TURNKEY_KEY.publicKey.slice(2)}` }) ],
    [ 'a short private key',      JSON.stringify({ ...TEST_TURNKEY_KEY, privateKey: TEST_TURNKEY_KEY.privateKey.slice(2) }) ],
    [ 'a field more',             JSON.stringify({ ...TEST_TURNKEY_KEY, organizationId: 'x' }) ],
  ] as const) {
    const named = configOf({ COMET_REGISTRY_TURNKEY_API_KEY: value });
    t.equal(named.turnkeyPublicKey, null, `${name} is no key`);
    t.same(named.invalid, [ 'COMET_REGISTRY_TURNKEY_API_KEY' ], 'and is named');
  }
});

/*
 * Serving enforces the check unless an environment says it only reports,
 * while it moves to signed approvals; anything else enforces, and is named.
 */
t.test('the serve check enforces unless it is set to report', async t => {
  for (const value of [ undefined, '', 'enforce', ' enforce ' ]) {
    const config = configOf({ COMET_REGISTRY_SERVE_CHECK: value });
    t.same([ config.serveCheck, config.invalid ], [ 'enforce', [] ], `${JSON.stringify(value)} enforces`);
  }
  t.equal(configOf({ COMET_REGISTRY_SERVE_CHECK: 'report' }).serveCheck, 'report', 'report reports');
  const unknown = configOf({ COMET_REGISTRY_SERVE_CHECK: 'off' });
  t.same([ unknown.serveCheck, unknown.invalid ], [ 'enforce', [ 'COMET_REGISTRY_SERVE_CHECK' ] ], 'and anything else enforces, named');
});

/*
 * What each environment of wrangler.toml sets is taken. A setting the
 * registry does not take shows only in the status of a deployed worker, and a
 * list of administrators it does not take stops serving at once where the
 * serve check enforces, so a change to one fails here first. The secrets, and
 * what a local worker takes from .dev.vars, are not in the file: they are
 * named as unset, which is not this test's to judge.
 */
t.test('every registry setting wrangler.toml sets is one the registry takes', async t => {
  const read = (environment?: string) =>
    unstable_readConfig({ config: './wrangler.toml', ...(environment === undefined ? {} : { env: environment }) }, { hideWarnings: true });
  const environments = read().definedEnvironments ?? [];
  t.ok(environments.includes('production'), 'production is among the environments read');
  for (const environment of [ undefined, ...environments ]) {
    const set = Object.fromEntries(Object.entries(read(environment).vars).filter(([ , value ]) => typeof(value) === 'string'));
    const { invalid } = registryConfig(set as unknown as Env);
    t.same(invalid.filter(name => name in set), [], `${environment ?? 'the default environment'} sets nothing the registry does not take`);
  }
});
