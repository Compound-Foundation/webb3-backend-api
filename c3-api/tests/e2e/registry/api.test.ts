import t from 'tap';

import { randomUUID } from 'node:crypto';

import type { Env } from '../../../entrypoint.js';
import type { ActiveSnapshotV1 } from '../../../lib/model/comet-registry.js';
import { overlayOfMarket } from '../../../src/registry/overlay.js';

import { seedValidated } from '../../util/registry-admin.js';
import { loadRegistrySnapshotFixture, overlayOfNetwork, seedCandidate, snapshotChecksumOf, validateSeeded } from '../../util/registry-fixture.js';
import { registryHarness } from '../../util/registry-harness.js';
import { recordValidationResults } from '../../util/registry-repository.js';
import { ADMIN_TOKEN } from '../../util/test-env.js';

/*
 * The registry HTTP API, served by the real worker in workerd over local D1.
 *
 * These tests go through the worker the way a client does, so they cover what
 * unit tests of the handlers cannot: the entrypoint handing registry paths to
 * the registry router rather than to the legacy four-segment matcher, the
 * CORS headers the router sets and the security headers the entrypoint adds,
 * authentication, and the error envelope.
 */
// three more tokens of the list, each recorded under its holder's name: two admins and an operator
const ALICE = 'registry-alice-token-for-tests';
const BOB   = 'registry-bob-token-for-tests';
const OLGA  = 'registry-olga-token-for-tests';

/*
 * The worker lists the tokens of test-admin, which most cases send, and of
 * test-approver (registryHarness), and these three beside them.
 */
const { server, freshDatabase } = await registryHarness({ admin: true, tokens: [
  { name: 'alice', token: ALICE, role: 'admin' },
  { name: 'bob',   token: BOB,   role: 'admin' },
  { name: 'olga',  token: OLGA,  role: 'operator' },
] });

const snapshot = loadRegistrySnapshotFixture();

type AdminRequest = { method: string, headers: Record<string, string>, body: string };

function admin(path: string, body: unknown = {}, token: string = ADMIN_TOKEN): [ string, AdminRequest ] {
  return [ path, {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  } ];
}

/*
 * Switches a validated version on as the registry has it done: bob approves
 * it against the version it replaces, `replacing`, and alice, another admin,
 * activates it.
 */
async function switchOn(versionId: string, reason: string, replacing: string | null = null): ReturnType<typeof server.fetch> {
  const expectedSnapshotChecksum = await snapshotChecksumOf((await server.getWorker<Env>().getEnv()).APP_DB, versionId);
  await server.fetch(...admin(
    `/registry/v1/admin/versions/${versionId}/approve`,
    { reason: `approved: ${reason}`, expectedActiveVersionId: replacing, expectedSnapshotChecksum }, BOB,
  ));
  return server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/activate`, { reason }, ALICE));
}

t.test('the bootstrap read serves the active snapshot, or says there is none', async t => {
  const db = await freshDatabase();

  const missing = await server.fetch('/registry/v1/active');
  t.equal(missing.status, 503, 'without an active version the registry says so');
  const error = await missing.json() as { error: { code: string, requestId: string } };
  t.equal(error.error.code, 'REGISTRY_NOT_ACTIVE', 'with the versionless error code');
  t.match(error.error.requestId, /^[0-9a-f-]{36}$/, 'and a request id to correlate with the logs');
  t.equal(missing.headers.get('x-registry-version'), null, 'and no version headers: there is no version');

  const versionId = await seedValidated(db);
  await switchOn(versionId, 'first activation');

  const response = await server.fetch('/registry/v1/active');
  t.equal(response.status, 200);
  t.equal(response.headers.get('x-registry-version'), versionId, 'the response names the version that answered');
  t.equal(response.headers.get('x-registry-checksum'), snapshot.registryVersion.checksum);
  t.equal(response.headers.get('access-control-allow-origin'), '*', 'public reads stay readable cross-origin');
  t.equal(response.headers.get('x-content-type-options'), 'nosniff', 'and keep the security headers');

  const body = await response.json() as ActiveSnapshotV1;
  t.equal(body.schemaVersion, 1);
  t.equal(body.registryVersion.id, versionId);
  // every collateral also says whether its Comet has it deprecated or hidden (deprecated- and hidden-collateral-reads.test.ts)
  const collaterals = body.networks.flatMap(network => network.markets.flatMap(market => market.collateralAssets));
  t.ok(collaterals.every(asset => asset.isDeprecated === false && asset.isHidden === false),
    'none of them deprecated or hidden, since nobody has decided about one');
  t.same(
    body.networks.map(network => ({
      ...network,
      markets: network.markets.map(market => ({
        ...market,
        collateralAssets: market.collateralAssets.map(({ isDeprecated: _isDeprecated, isHidden: _isHidden, ...asset }) => asset),
      })),
    })),
    snapshot.networks,
    'the payload is the snapshot that was stored',
  );

  const slashed = await server.fetch('/registry/v1/active/');
  t.equal(slashed.status, 200, 'a trailing slash names the same resource');
  t.equal(slashed.headers.get('x-registry-version'), versionId);
});

t.test('a snapshot is cacheable by version and checksum', async t => {
  const db        = await freshDatabase();
  const versionId = await seedValidated(db);
  await switchOn(versionId, 'activate');

  const first = await server.fetch('/registry/v1/active');
  const etag  = first.headers.get('etag');
  t.match(etag, new RegExp(`^"v1-r5-snapshot\\+deprecated-[0-9a-f]{16}\\+hidden-[0-9a-f]{16}-${versionId}-${snapshot.registryVersion.checksum}"$`),
    'the ETag identifies schema, revision, representation with the deprecated and hidden flags it carries, version, and checksum');
  t.match(first.headers.get('cache-control'), /max-age=300/, 'with the configured cache lifetime');

  /*
   * These routes serve different bodies from one version, so an ETag that
   * named the version alone would let a conditional request for one be
   * answered 304 while the client holds another's body.
   */
  const otherRoutes = await Promise.all([
    server.fetch('/registry/v1/networks'),
    server.fetch('/registry/v1/networks/1/markets'),
  ]);
  const etags = otherRoutes.map(response => response.headers.get('etag'));
  t.equal(new Set([ etag, ...etags ]).size, 3, 'each representation has its own ETag');

  for (const [ index, path ] of [ '/registry/v1/networks', '/registry/v1/networks/1/markets' ].entries()) {
    const crossed = await server.fetch(path, { headers: { 'If-None-Match': etag! } });
    t.equal(crossed.status, 200, `${path} does not accept the snapshot ETag`);
    const own = await server.fetch(path, { headers: { 'If-None-Match': etags[index]! } });
    t.equal(own.status, 304, `${path} accepts its own`);
  }

  const repeat = await server.fetch('/registry/v1/active', { headers: { 'If-None-Match': etag! } });
  t.equal(repeat.status, 304, 'an unchanged version answers 304');
  t.equal(repeat.headers.get('x-registry-version'), versionId, 'and still names the version');

  /*
   * The version read by id is the version as it was imported, without the
   * flags of the active reads: another representation of the
   * same version, under a tag of its own, decided from the version's row
   * alone.
   */
  const pinnedTag = `"v1-r5-snapshot-${versionId}-${snapshot.registryVersion.checksum}"`;
  const crossed   = await server.fetch(`/registry/v1/versions/${versionId}`, { headers: { 'If-None-Match': etag! } });
  t.equal(crossed.status, 200, 'the version read by id does not accept the bootstrap tag, which names other bytes');
  t.equal(crossed.headers.get('etag'), pinnedTag, 'and names its own');
  const pinned = await server.fetch(`/registry/v1/versions/${versionId}`, { headers: { 'If-None-Match': pinnedTag } });
  t.equal(pinned.status, 304, 'which it accepts');

  const stale = await server.fetch('/registry/v1/active', { headers: { 'If-None-Match': '"v1-other-version"' } });
  t.equal(stale.status, 200, 'a different ETag gets the body');
});

/*
 * If-None-Match is compared as RFC 9110 has it: weakly, so the tag a browser
 * sends back for a response Cloudflare compressed — the same tag, marked
 * weak — names the version as the tag itself does; `*` names any; and a list
 * names what any tag in it names. What is none of those names nothing.
 */
t.test('a conditional read is answered 304 by the weak tag, by a star, and by a list that holds the tag', async t => {
  const db        = await freshDatabase();
  const versionId = await seedValidated(db);
  await switchOn(versionId, 'activate');

  const etag     = (await server.fetch('/registry/v1/active')).headers.get('etag')!;
  const answered = async (header: string) => (await server.fetch('/registry/v1/active', { headers: { 'If-None-Match': header } })).status;

  for (const [ header, what ] of [
    [ `W/${etag}`, 'the tag marked weak' ],
    [ '*', 'a star' ],
    [ `"v1-other-version", ${etag}`, 'a list that holds the tag' ],
    [ `W/"v1-other-version", W/${etag}`, 'and one that holds it marked weak' ],
  ] as const) {
    t.equal(await answered(header), 304, `${what} is answered 304`);
  }
  for (const [ header, what ] of [
    [ '"v1-other-version", W/"v1-yet-another-version"', 'a list without the tag' ],
    [ etag.slice(1, -1), 'the tag without its quotes' ],
    [ `w/${etag}`, 'a weak mark in the wrong case' ],
  ] as const) {
    t.equal(await answered(header), 200, `${what} gets the body`);
  }
});

/*
 * A chain id has one spelling in a path: decimal, without a leading zero, and
 * no larger than a number holds exactly. Anything else is refused rather than
 * read as the chain it resembles, which would give one resource many URLs,
 * each cached on its own — on the public routes and the administrative ones.
 */
t.test('a chain id in a path is read in its one spelling only', async t => {
  const db        = await freshDatabase();
  const versionId = await seedValidated(db);
  await switchOn(versionId, 'activate');
  const { versionId: draft } = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 2 });

  const comet = snapshot.networks.find(network => network.chainId === 1)!.markets[0]!.contracts.comet!;
  const auth  = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };
  const paths = (chainId: string): Array<[ string, { headers?: Record<string, string> } ]> => [
    [ `/registry/v1/networks/${chainId}/markets`, {} ],
    [ `/registry/v1/networks/${chainId}/markets/${comet}`, {} ],
    [ `/registry/v1/admin/versions/${draft}/markets/${chainId}/usdc/overlay`, auth ],
    [ `/registry/v1/admin/versions/${draft}/networks/${chainId}/overlay`, auth ],
  ];

  for (const [ path, init ] of paths('1')) {
    t.equal((await server.fetch(path, init)).status, 200, `${path} reads chain 1`);
  }
  for (const spelling of [ '01', '0x1', '1e0', '1.0', '+1', '0x0a', '9007199254740993' ]) {
    for (const [ path, init ] of paths(spelling)) {
      const refused = await server.fetch(path, init);
      t.equal(refused.status, 400, `${path} is refused`);
      t.equal((await refused.json() as { error: { message: string } }).error.message, `${spelling} is not a chain id`);
    }
  }
  t.equal((await server.fetch('/registry/v1/networks/9007199254740991/markets')).status, 404,
    'while the largest chain id a number holds exactly is one, of no network here');
});

t.test('the convenience reads serve the same objects as the snapshot', async t => {
  const db        = await freshDatabase();
  const versionId = await seedValidated(db);
  await switchOn(versionId, 'activate');

  const networks = await (await server.fetch('/registry/v1/networks')).json() as {
    registryVersion: { id: string, checksum: string },
    networks: Array<{ chainId: number, markets?: unknown }>,
  };
  t.same(networks.registryVersion, { id: versionId, checksum: snapshot.registryVersion.checksum });
  t.same(networks.networks.map(network => network.chainId), snapshot.networks.map(network => network.chainId), 'in chain id order');
  t.equal(networks.networks[0]!.markets, undefined, 'the summary leaves markets to the market routes');

  const markets = await (await server.fetch('/registry/v1/networks/1/markets')).json() as {
    chainId: number, markets: Array<{ deploymentKey: string }>,
  };
  const mainnet = snapshot.networks.find(network => network.chainId === 1)!;
  t.equal(markets.chainId, 1);
  t.same(
    markets.markets.map(market => market.deploymentKey),
    mainnet.markets.map(market => market.deploymentKey),
    'markets keep the snapshot order',
  );

  const comet  = mainnet.markets[0]!.contracts.comet!;
  const market = await (await server.fetch(`/registry/v1/networks/1/markets/${comet}`)).json() as {
    market: { deploymentKey: string },
  };
  t.equal(market.market.deploymentKey, mainnet.markets[0]!.deploymentKey, 'a market is addressed by its Comet');

  const mixedCase = await server.fetch(`/registry/v1/networks/1/markets/${comet.toUpperCase().replace('0X', '0x')}`);
  t.equal(mixedCase.status, 200, 'and the address is matched case-insensitively');

  t.equal((await server.fetch('/registry/v1/networks/999/markets')).status, 404, 'an unknown chain is a 404');
  t.equal((await server.fetch('/registry/v1/networks/1/markets/0x1234')).status, 400, 'a malformed address is a 400');
  t.equal((await server.fetch(`/registry/v1/networks/1/markets/${'0x' + '9'.repeat(40)}`)).status, 404, 'an unknown market is a 404');
  t.equal((await server.fetch('/registry/v1/unknown')).status, 404, 'an unknown registry route is a 404');
  const wrongMethod = await server.fetch('/registry/v1/active', { method: 'POST' });
  t.equal(wrongMethod.status, 405, 'a public read refuses other methods');
  t.equal(wrongMethod.headers.get('allow'), 'GET, HEAD, OPTIONS', 'and says which ones it takes');
  t.equal(
    ((await wrongMethod.json()) as { error: { code: string } }).error.code,
    'METHOD_NOT_ALLOWED',
    'with a code that distinguishes it from a malformed request',
  );
});

/*
 * Whether chain 999 or a market is known depends on the version that
 * answered, so a public read that fails after the version was read names it,
 * as a legacy route's failure does. An answer given before any version was
 * read names none.
 */
t.test('a public read that fails after the version was read names the version', async t => {
  const db        = await freshDatabase();
  const versionId = await seedValidated(db);
  await switchOn(versionId, 'activate');

  for (const [ path, status ] of [
    [ '/registry/v1/networks/999/markets', 404 ],
    [ `/registry/v1/networks/1/markets/0x${'9'.repeat(40)}`, 404 ],
    [ '/registry/v1/networks/01/markets', 400 ],
    [ '/registry/v1/networks/1/markets/0x1234', 400 ],
  ] as const) {
    const refused = await server.fetch(path);
    t.equal(refused.status, status, `${path} is refused`);
    t.equal(refused.headers.get('x-registry-version'), versionId, 'naming the version that refused it');
    t.equal(refused.headers.get('x-registry-checksum'), snapshot.registryVersion.checksum);
    t.match(refused.headers.get('access-control-expose-headers'), /X-Registry-Version, X-Registry-Checksum/,
      'where a browser can read it');
    t.equal(refused.headers.get('x-registry-stale'), null, 'as the version that is on');
  }

  const auth = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };
  for (const [ path, init, status, what ] of [
    [ `/registry/v1/versions/${randomUUID()}`, {}, 404, 'a version nobody validated' ],
    [ '/registry/v1/unknown', {}, 404, 'an unknown path' ],
    [ '/registry/v1/active', { method: 'POST' }, 405, 'a method the route does not take' ],
    [ `/registry/v1/admin/versions/${randomUUID()}`, auth, 404, 'an administrative read' ],
  ] as const) {
    const refused = await server.fetch(path, init);
    t.equal(refused.status, status, `${what} is refused`);
    t.equal(refused.headers.get('x-registry-version'), null, 'naming no version');
    t.equal(refused.headers.get('x-registry-checksum'), null);
  }
});

/*
 * A disabled market is part of the stored version and visible to an operator,
 * but no public read may offer one: the market route refuses it and the
 * request catalog does not materialize it, so listing it would advertise
 * something unusable.
 */
t.test('a disabled market is not served by any public read', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  await db.prepare(
    `UPDATE markets SET status = 'disabled'
     WHERE registry_version_id = ?1 AND deployment_key = 'weth'`
  ).bind(versionId).run();
  await validateSeeded(db, versionId);
  await switchOn(versionId, 'activate');

  const weth = '0xa17581a9e3356d9a858b789d68b4d866e593ae94';
  const active = await (await server.fetch('/registry/v1/active')).json() as typeof snapshot;
  const mainnet = active.networks.find(network => network.chainId === 1)!;
  t.notOk(mainnet.markets.some(market => market.deploymentKey === 'weth'), 'the snapshot read leaves it out');

  const markets = await (await server.fetch('/registry/v1/networks/1/markets')).json() as {
    markets: Array<{ deploymentKey: string }>,
  };
  t.notOk(markets.markets.some(market => market.deploymentKey === 'weth'), 'and so does the market list');
  t.equal((await server.fetch(`/registry/v1/networks/1/markets/${weth}`)).status, 404,
    'while the market route already refused it');
});

/*
 * A network whose every market is disabled serves nothing. A chain the source
 * has just added arrives that way — under its canonical name, with nothing
 * about it reviewed — and the version validates without a decision about it,
 * but no public read lists it: it would offer a network nobody decided to
 * offer, with no market to open.
 */
t.test('a network that serves no market is not listed by any public read', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  await db.batch([
    db.prepare(
      `UPDATE markets SET status = 'disabled', is_default = 0, reviewed = 0, rewards_enabled = 0,
              account_rewards_enabled = 0, transaction_history_enabled = 0
       WHERE registry_version_id = ?1
         AND network_id = (SELECT id FROM registry_networks WHERE registry_version_id = ?1 AND chain_id = 534352)`
    ).bind(versionId),
    db.prepare(`UPDATE registry_networks SET reviewed = 0, display_name = 'scroll-mainnet' WHERE registry_version_id = ?1 AND chain_id = 534352`)
      .bind(versionId),
  ]);

  const validated = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  t.equal((await validated.json() as { version: { status: string } }).version.status, 'validated',
    'a network nobody reviewed that serves nothing does not hold the version back');
  await switchOn(versionId, 'activate');

  const listed = async (path: string) => ((await (await server.fetch(path)).json()) as { networks: Array<{ chainId: number }> })
    .networks.map(network => network.chainId);
  t.same(await listed('/registry/v1/networks'), [ 1, 8453 ], 'the network list leaves it out');
  t.same(await listed('/registry/v1/active'), [ 1, 8453 ], 'and so does the snapshot read');
  t.same(await listed(`/registry/v1/versions/${versionId}`), [ 1, 8453 ], 'and the version read by id');
  t.equal((await server.fetch('/registry/v1/networks/534352/markets')).status, 404, 'its market list is not found');

  /*
   * A release before this one listed the network for the same version and
   * checksum, under a tag without the revision. A client holding that copy
   * is sent the body again rather than told it is still current.
   */
  const checksum = (await server.fetch('/registry/v1/active')).headers.get('x-registry-checksum');
  for (const [ path, representation ] of [
    [ '/registry/v1/active', 'snapshot' ],
    [ '/registry/v1/networks', 'networks' ],
    [ `/registry/v1/versions/${versionId}`, 'snapshot' ],
  ] as const) {
    const earlier = await server.fetch(path, { headers: { 'If-None-Match': `"v1-${representation}-${versionId}-${checksum}"` } });
    t.equal(earlier.status, 200, `${path} does not confirm the copy an earlier release sent`);
    t.same(
      ((await earlier.json()) as { networks: Array<{ chainId: number }> }).networks.map(network => network.chainId),
      [ 1, 8453 ],
      'and sends the body without the network',
    );
  }
});

/*
 * A network that serves a market is offered under its name and presentation,
 * so someone has to have decided them. One nobody reviewed would be offered
 * under the provisional overlay: its canonical name, with nothing presented.
 */
t.test('a network nobody reviewed may not serve a market', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  await db.prepare(`UPDATE registry_networks SET reviewed = 0 WHERE registry_version_id = ?1 AND chain_id = 534352`)
    .bind(versionId).run();

  const response = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  const result = await response.json() as {
    version: { status: string },
    summary: { checks: Array<{ name: string, scope: string, passed: boolean }> },
  };
  t.equal(result.version.status, 'invalid', 'the version does not validate');
  t.same(
    result.summary.checks.filter(check => !check.passed).map(check => [ check.name, check.scope ]),
    [ [ 'served-network-reviewed', 'network:534352' ] ],
    'and the check that decided it names the network',
  );
});

t.test('a retained version can be refetched by id', async t => {
  const db      = await freshDatabase();
  const first   = await seedValidated(db);
  await switchOn(first, 'activate');
  const second  = await seedValidated(db, { versionId: randomUUID() });
  await switchOn(second, 'activate the second', first);

  const pinned = await server.fetch(`/registry/v1/versions/${first}`);
  t.equal(pinned.status, 200, 'the version a session pinned is still served');
  const body = await pinned.json() as typeof snapshot;
  t.equal(body.registryVersion.id, first, 'even though another version is active');

  t.equal((await server.fetch(`/registry/v1/versions/${randomUUID()}`)).status, 404, 'an unknown version is a 404');
});

t.test('administrative routes are authenticated and closed to browsers', async t => {
  const db        = await freshDatabase();
  const versionId = await seedValidated(db);

  const anonymous = await server.fetch(`/registry/v1/admin/versions/${versionId}`);
  t.equal(anonymous.status, 401, 'an unauthenticated read is refused');
  t.equal(anonymous.headers.get('www-authenticate'), 'Bearer', 'naming the scheme it takes');
  t.equal(anonymous.headers.get('access-control-allow-origin'), null, 'and carries no CORS header');
  t.equal(anonymous.headers.get('x-content-type-options'), 'nosniff', 'but keeps the security headers');

  const wrongToken = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/activate`, { reason: 'x' }, 'not-the-token'));
  t.equal(wrongToken.status, 401, 'a wrong token is refused');
  t.equal(wrongToken.headers.get('www-authenticate'), 'Bearer error="invalid_token"', 'saying that the token is the problem');

  // the administrative paths are published, so one that is none of them is unknown to anybody
  t.equal((await server.fetch('/registry/v1/admin/nonsense')).status, 404, 'an unknown administrative path is a 404');

  const wrongMethod = await server.fetch(`/registry/v1/admin/versions/${versionId}`, {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body:    '{}',
  });
  t.equal(wrongMethod.status, 405, 'an administrative path refuses another verb');
  t.equal(wrongMethod.headers.get('allow'), 'GET, OPTIONS', 'and says which one it takes');

  /*
   * Which administrative paths exist, and which verbs they take, is behind the
   * token as well: an anonymous caller is told the same thing everywhere.
   */
  const anonymousMethod = await server.fetch(`/registry/v1/admin/versions/${versionId}`, { method: 'POST', body: '{}' });
  t.equal(anonymousMethod.status, 401, 'without a token a wrong verb is refused as anything else is');
  t.equal(anonymousMethod.headers.get('allow'), null, 'and nothing says which verbs the path takes');

  const preflight = await server.fetch(`/registry/v1/admin/versions/${versionId}/activate`, { method: 'OPTIONS' });
  t.equal(preflight.status, 204);
  t.equal(preflight.headers.get('access-control-allow-origin'), null, 'an admin preflight advertises nothing');

  const publicPreflight = await server.fetch('/registry/v1/active', { method: 'OPTIONS' });
  t.equal(publicPreflight.headers.get('access-control-allow-methods'), 'GET, OPTIONS', 'a public preflight does');

  const detail = await server.fetch(`/registry/v1/admin/versions/${versionId}`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  });
  t.equal(detail.status, 200, 'an authenticated read is served');
  const body = await detail.json() as { version: { id: string, status: string }, validation: { attempt: number } };
  t.equal(body.version.id, versionId);
  t.equal(body.version.status, 'validated');
  t.equal(body.validation.attempt, 1, 'with the validation attempt that decided it');
});

t.test('activation and rollback are idempotent and audited', async t => {
  const db     = await freshDatabase();
  const first  = await seedValidated(db);
  const second = await seedValidated(db, { versionId: randomUUID() });

  const activated = await switchOn(first, 'first');
  t.equal(activated.status, 200);
  const result = await activated.json() as {
    action: string, changed: boolean, activationId: string | null,
    previousVersionId: string | null, targetVersionId: string, approvalId: string | null,
  };
  t.equal(result.changed, true);
  t.equal(result.action, 'activate');
  t.equal(result.previousVersionId, null, 'the first activation has no predecessor');
  t.ok(result.activationId, 'and writes an audit row');
  t.ok(result.approvalId, 'naming the approval it used');

  const again = await server.fetch(...admin(`/registry/v1/admin/versions/${first}/activate`, { reason: 'again' }));
  const repeat = await again.json() as { changed: boolean, activationId: string | null, approvalId: string | null };
  t.equal(repeat.changed, false, 'activating the active version changes nothing, and needs no approval');
  t.equal(repeat.activationId, null, 'and writes no audit row');
  t.equal(repeat.approvalId, null, 'nor uses an approval');

  await switchOn(second, 'second', first);
  // test-admin rolls back alone, which needs nobody's approval
  const rolledBack = await server.fetch(...admin(`/registry/v1/admin/versions/${first}/rollback`, { reason: 'restore' }));
  const rollback = await rolledBack.json() as { action: string, previousVersionId: string | null, changed: boolean, approvalId: string | null };
  t.equal(rollback.action, 'rollback');
  t.equal(rollback.approvalId, null, 'a rollback uses no approval');
  t.equal(rollback.previousVersionId, second, 'rollback records what it replaced');
  t.equal(rollback.changed, true);

  const active = await (await server.fetch('/registry/v1/active')).json() as typeof snapshot;
  t.equal(active.registryVersion.id, first, 'and the registry serves the restored version');

  const history = await db.prepare(
    `SELECT action FROM registry_activations ORDER BY rowid`
  ).all<{ action: string }>();
  t.same((history.results ?? []).map(row => row.action), [ 'activate', 'activate', 'rollback' ], 'every change is audited once');

  const movesOf = async (versionId: string) => {
    const detail = await server.fetch(`/registry/v1/admin/versions/${versionId}`, {
      headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
    });
    const { activations } = await detail.json() as {
      activations: Array<{ action: string, previousVersionId: string | null, targetVersionId: string }>,
    };
    return activations.map(({ action, previousVersionId, targetVersionId }) => ({ action, previousVersionId, targetVersionId }));
  };
  t.same(await movesOf(second), [
    { action: 'rollback', previousVersionId: second, targetVersionId: first },
    { action: 'activate', previousVersionId: first,  targetVersionId: second },
  ], 'the move that switched a version off names the version it switched on');
  t.same(await movesOf(first), [
    { action: 'rollback', previousVersionId: second, targetVersionId: first },
    { action: 'activate', previousVersionId: first,  targetVersionId: second },
    { action: 'activate', previousVersionId: null,   targetVersionId: first },
  ], 'and the history of the version that is on, newest first, names what each move switched on');
});

/*
 * An activation or a rollback may name the version it is decided against. Of
 * two such moves made against the same version — a rollback and an
 * activation of something newer, by two people — the later one is refused
 * rather than silently undoing the other.
 */
t.test('a move decided against a version someone has since replaced is refused', async t => {
  const db    = await freshDatabase();
  const first = await seedValidated(db);
  const second = await seedValidated(db, { versionId: randomUUID() });
  const third  = await seedValidated(db, { versionId: randomUUID() });
  // an activation is approved first, by another admin than the one who switches it on
  const move = async (action: string, versionId: string, expected: string | null) => {
    if (action === 'activate') {
      await server.fetch(...admin(
        `/registry/v1/admin/versions/${versionId}/approve`,
        { reason: `approved against ${expected}`, expectedActiveVersionId: expected, expectedSnapshotChecksum: await snapshotChecksumOf(db, versionId) },
        BOB,
      ));
    }
    return server.fetch(...admin(
      `/registry/v1/admin/versions/${versionId}/${action}`,
      { reason: `${action} against ${expected}`, expectedActiveVersionId: expected },
    ));
  };

  t.equal((await move('activate', first, null)).status, 200, 'the first activation expects nothing to be on');
  t.equal((await move('activate', second, first)).status, 200, 'and the next one the version it replaces');

  // two operators act on the second version being on: one switches the third on, the other rolls back
  t.equal((await move('activate', third, second)).status, 200);
  const rollback = await move('rollback', first, second);
  t.equal(rollback.status, 409, 'the rollback decided against the second version is refused');
  t.match(
    (await rollback.json() as { error: unknown }).error,
    { message: new RegExp(`active version is ${third}`), details: { code: 'CANDIDATE_STATE_CONFLICT' } },
    'and says what is on now',
  );

  const active = await (await server.fetch('/registry/v1/active')).json() as typeof snapshot;
  t.equal(active.registryVersion.id, third, 'so the activation it raced is what the registry serves');
  t.same(
    ((await db.prepare(`SELECT action FROM registry_activations ORDER BY rowid`).all<{ action: string }>()).results ?? [])
      .map(row => row.action),
    [ 'activate', 'activate', 'activate' ],
    'and only the moves that happened are audited',
  );

  const repeated = await move('activate', third, second);
  t.equal(repeated.status, 200, 'a move whose target is already on is the idempotent no-op, whatever it expected');
  t.equal((await repeated.json() as { changed: boolean }).changed, false);

  const malformed = await server.fetch(...admin(`/registry/v1/admin/versions/${first}/rollback`, {
    reason: 'x', expectedActiveVersionId: 42,
  }));
  t.equal(malformed.status, 400, 'an expectation that names no version is refused, not ignored');
});

t.test('administrative commands validate their bodies', async t => {
  const db        = await freshDatabase();
  const versionId = await seedValidated(db);

  const noReason = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/activate`, {}));
  t.equal(noReason.status, 400, 'a change without a reason is refused');

  const extra = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/activate`, { reason: 'x', actor: 'someone' }));
  t.equal(extra.status, 400, 'an actor cannot be supplied by the caller');
  const body = await extra.json() as { error: { message: string } };
  t.match(body.error.message, /unexpected properties: actor/);

  const malformed = await server.fetch(`/registry/v1/admin/versions/${versionId}/activate`, {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body:    '{',
  });
  t.equal(malformed.status, 400, 'a malformed body is refused');

  const unknown = randomUUID();
  const activating = await server.fetch(...admin(`/registry/v1/admin/versions/${unknown}/activate`, { reason: 'x' }));
  t.equal(activating.status, 404, 'activating an unknown version is not found, as reading it is');
  const restoring = await server.fetch(...admin(`/registry/v1/admin/versions/${unknown}/rollback`, { reason: 'x' }));
  t.equal(restoring.status, 404, 'and so is restoring one');

  const { versionId: importing } = await seedCandidate(await freshDatabase(), snapshot);
  const conflict = await server.fetch(...admin(`/registry/v1/admin/versions/${importing}/activate`, { reason: 'x' }));
  t.equal(conflict.status, 409, 'while one that exists but is not validated is a conflict');
  t.match(
    (await conflict.json() as { error: unknown }).error,
    { message: /only a validated version can be activated/, details: { code: 'CANDIDATE_STATE_CONFLICT' } },
    'named as the state of the version',
  );
  const unrestorable = await server.fetch(...admin(`/registry/v1/admin/versions/${importing}/rollback`, { reason: 'x' }));
  t.equal(unrestorable.status, 409, 'and restoring it is the same conflict');
  t.match(
    (await unrestorable.json() as { error: unknown }).error,
    { message: /only a validated version can be restored/, details: { code: 'CANDIDATE_STATE_CONFLICT' } },
    'under the same code',
  );

  /*
   * A held import leaves the commit unimported until somebody acts on the
   * candidate, so it is a decision like pinning a commit, and the audit has
   * to say whose decision it was. The body is refused before anything is
   * asked of the source.
   */
  const held = await server.fetch(...admin('/registry/v1/admin/sync', { holdForReview: true }));
  t.equal(held.status, 400, 'holding a candidate open for review needs a reason');
  t.match((await held.json() as { error: { message: string } }).error.message, /reason/);
  const notBoolean = await server.fetch(...admin('/registry/v1/admin/sync', { holdForReview: 'yes', reason: 'x' }));
  t.equal(notBoolean.status, 400, 'and it is a boolean');

  /*
   * A routine sync has no decision to keep a reason with, and one that
   * continues a run nowhere to keep it, so a reason without a decision is
   * refused rather than dropped from the audit.
   */
  const bare = await server.fetch(...admin('/registry/v1/admin/sync', { reason: 'x' }));
  t.equal(bare.status, 400, 'a reason without a decision is refused');
  t.match((await bare.json() as { error: { message: string } }).error.message, /reason/);
  const declined = await server.fetch(...admin('/registry/v1/admin/sync', { forceNewAttempt: false, reason: 'x' }));
  t.equal(declined.status, 400, 'and so is one beside a decision not taken');
  const long = await server.fetch(...admin('/registry/v1/admin/sync', { forceNewAttempt: true, reason: 'x'.repeat(1001) }));
  t.equal(long.status, 400, 'a reason is at most 1,000 characters here too');
});

// every row of every table, to show that a refused command wrote nothing; sorted as text, as a table WITHOUT ROWID has no rowid to order by
async function everyRow(db: D1Database): Promise<Record<string, string[]>> {
  const { results: tables } = await db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name`
  ).all<{ name: string }>();
  return Object.fromEntries(await Promise.all((tables ?? []).map(async ({ name }) =>
    [ name, ((await db.prepare(`SELECT * FROM ${name}`).all()).results ?? []).map(row => JSON.stringify(row)).sort() ])));
}

/*
 * SQLite's text functions stop at a NUL, so the audit tables' checks would
 * read a reason that starts with one as empty and fail with a database error,
 * and would measure any other only up to its NUL. Every command that takes a
 * reason refuses one with a NUL as a bad request, before it writes anything:
 * an explicit sync too, which takes a reason only beside a decision. Here an
 * explicit sync and a rollback are refused whatever the reason, as a run is
 * running and nothing is on to step back from, so for those two it is the
 * 400 and its message that show the reason was refused first.
 */
t.test('a reason with a NUL character is refused by every command that takes one, and nothing is written', async t => {
  const db = await freshDatabase();

  // a validated version bob approved to be switched on, a candidate still importing, and a run nobody holds any more
  const validated = await seedValidated(db);
  const expectedSnapshotChecksum = await snapshotChecksumOf(db, validated);
  const approved = await server.fetch(...admin(
    `/registry/v1/admin/versions/${validated}/approve`,
    { reason: 'approved to be switched on', expectedActiveVersionId: null, expectedSnapshotChecksum }, BOB,
  ));
  t.equal(approved.status, 200, 'the version is approved');
  const { versionId: importing } = await seedCandidate(db, snapshot, { versionId: randomUUID() });
  const runId = randomUUID();
  await db.prepare(
    `INSERT INTO sync_runs (
       id, source_commit_sha, tracked_ref, trigger_kind, requested_by, status,
       lease_owner, lease_expires_at, expected_count, started_at
     ) VALUES (?1, ?2, 'main', 'scheduled', 'registry-cron', 'running', 'stopped-invocation', ?3, 1, ?3)`
  ).bind(runId, 'a'.repeat(40), new Date(Date.now() - 60_000).toISOString()).run();

  const mainnet = snapshot.networks.find(network => network.chainId === 1)!;
  const network = { ...overlayOfNetwork(mainnet), displayName: 'Ethereum Mainnet' };
  const market  = { ...overlayOfMarket(mainnet.markets.find(entry => entry.deploymentKey === 'usdc')!), displayName: 'USDC market' };
  const versions = '/registry/v1/admin/versions';
  const commands: Array<[ string, (reason: string) => [ string, AdminRequest ] ]> = [
    [ 'an explicit sync',     reason => admin('/registry/v1/admin/sync', { forceNewAttempt: true, reason }) ],
    [ 'a cancel',             reason => admin(`/registry/v1/admin/sync-runs/${runId}/cancel`, { reason }) ],
    [ 'an approval',          reason => admin(`${versions}/${validated}/approve`, { reason, expectedActiveVersionId: null, expectedSnapshotChecksum }) ],
    [ 'an activation',        reason => admin(`${versions}/${validated}/activate`, { reason, expectedActiveVersionId: null }) ],
    [ 'a rollback',           reason => admin(`${versions}/${validated}/rollback`, { reason, expectedActiveVersionId: null }) ],
    [ 'a network overlay',    reason => put(`${versions}/${importing}/networks/1/overlay`, { reason, overlay: network }) ],
    [ 'a market overlay',     reason => put(`${versions}/${importing}/markets/1/usdc/overlay`, { reason, overlay: market }) ],
    [ 'a reviewed directory', reason => put(`${versions}/${importing}/overlays`, { reason, networks: { 1: network }, markets: { '1/usdc': market } }) ],
  ];

  for (const [ command, request ] of commands) {
    for (const [ where, reason ] of [ [ 'starts with', '\u0000 approved' ], [ 'contains', 'approved \u0000 as asked' ] ]) {
      const before   = await everyRow(db);
      const response = await server.fetch(...request(reason!));
      t.equal(response.status, 400, `${command} refuses a reason that ${where} a NUL`);
      t.has(await response.json(), { error: { message: 'a reason cannot contain a NUL character' } }, 'saying why');
      t.strictSame(await everyRow(db), before, 'and writes nothing');
    }
  }
});

function put(path: string, body: unknown, token: string = ADMIN_TOKEN): [ string, AdminRequest ] {
  return [ path, {
    method:  'PUT',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  } ];
}

t.test('an overlay is replaced completely, and only while importing', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);

  const current = overlayOfNetwork(snapshot.networks.find(network => network.chainId === 1)!);

  // what the network's rows hold, but for the id an exception row is given each time it is written
  const rows = async () => ({
    network: await db.prepare(
      `SELECT display_name, metadata, reviewed FROM registry_networks WHERE registry_version_id = ?1 AND chain_id = 1`
    ).bind(versionId).first(),
    exceptions: (await db.prepare(
      `SELECT exception.network_id, exception.price_feed_address, exception.kind, exception.fixed_price_value,
              exception.fixed_price_decimals, exception.replacement_price_feed_address,
              exception.replacement_price_feed_decimals, exception.provenance, exception.expires_at
       FROM network_price_exceptions AS exception
       JOIN registry_networks AS network ON network.id = exception.network_id
       WHERE exception.registry_version_id = ?1 AND network.chain_id = 1
       ORDER BY exception.price_feed_address`
    ).bind(versionId).all()).results,
  });
  const imported = await rows();

  const unchanged = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/networks/1/overlay`,
    { reason: 'no change', overlay: current },
  ));
  t.equal(unchanged.status, 200);
  const idempotent = await unchanged.json() as { changed: boolean, overlayEventId: string | null };
  t.equal(idempotent.changed, false, 'an identical replacement changes nothing');
  t.equal(idempotent.overlayEventId, null, 'and writes no audit event');

  const renamed = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/networks/1/overlay`,
    { reason: 'rename the network', overlay: { ...current, displayName: 'Ethereum Mainnet' } },
  ));
  const applied = await renamed.json() as { changed: boolean, overlayEventId: string, snapshotChecksum: string | null };
  t.equal(applied.changed, true, 'a reviewed change is applied');
  t.ok(applied.overlayEventId, 'with an audit event');
  t.equal(applied.snapshotChecksum, null, 'and the draft has no snapshot checksum until validation writes one');

  const stored = await db.prepare(
    `SELECT display_name FROM registry_networks WHERE registry_version_id = ?1 AND chain_id = 1`
  ).bind(versionId).first<string>('display_name');
  t.equal(stored, 'Ethereum Mainnet', 'the stored network carries the reviewed name');

  const event = await db.prepare(
    `SELECT scope_type, scope_key, actor, reason, previous_digest, new_digest
     FROM registry_overlay_events WHERE registry_version_id = ?1`
  ).bind(versionId).first<{ scope_type: string, scope_key: string, actor: string, reason: string, previous_digest: string, new_digest: string }>();
  t.equal(event?.scope_type, 'network');
  t.equal(event?.scope_key, '1');
  t.equal(event?.reason, 'rename the network', 'the event records why');
  t.not(event?.previous_digest, event?.new_digest, 'and which overlay replaced which');

  const restored = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/networks/1/overlay`,
    { reason: 'name the network as it was', overlay: current },
  ));
  t.equal((await restored.json() as { changed: boolean }).changed, true);
  t.same(await rows(), imported, 'a network written back with the decisions it was imported with holds the rows the import wrote');

  const dropped = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/networks/1/overlay`,
    { reason: 'drop the exceptions', overlay: { ...current, priceExceptions: [] } },
  ));
  t.equal(dropped.status, 200);
  t.equal(
    await db.prepare(`SELECT COUNT(*) AS n FROM network_price_exceptions WHERE registry_version_id = ?1`)
      .bind(versionId).first<number>('n'),
    0,
    'a replacement states the whole overlay, so an omitted exception is removed',
  );

  const invalid = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/networks/1/overlay`,
    { reason: 'bad', overlay: { ...current, sortOrder: 2 } },
  ));
  t.equal(invalid.status, 400, 'an unknown overlay key is refused');

  /*
   * An import writes every network it reaches, reviewed or not, so a chain
   * missing here is one this candidate has not reached: the answer is to let
   * the import continue, and the route says so.
   */
  const unimportedChain = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/networks/999/overlay`,
    { reason: 'x', overlay: current },
  ));
  t.equal(unimportedChain.status, 404, 'a chain the version has not imported is a 404');
  t.match(
    ((await unimportedChain.json()) as { error: { message: string } }).error.message,
    /not been imported into this registry version yet/,
  );
});

/*
 * The overlay of a stored market reads back in the form its PUT takes, so a
 * market can be changed from what it carries, and a similar market is a
 * template for describing a new one.
 */
t.test('a market overlay reads back in the form it is written in', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  const auth = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };
  const path = `/registry/v1/admin/versions/${versionId}/markets/1/usdc/overlay`;

  const response = await server.fetch(path, auth);
  t.equal(response.status, 200);
  const read = await response.json() as { versionId: string, scope: string, reviewed: boolean, overlay: Record<string, unknown> };
  t.same({ versionId: read.versionId, scope: read.scope, reviewed: read.reviewed }, { versionId, scope: '1/usdc', reviewed: true });
  t.equal(read.overlay.contractName, 'cUSDCv3');

  const written = await server.fetch(...put(path, { reason: 'write back what was read', overlay: read.overlay }));
  t.equal(written.status, 200, 'the document it answers is one the PUT accepts');
  t.equal((await written.json() as { changed: boolean }).changed, false, 'and it changes nothing');

  await db.prepare(
    `UPDATE markets SET status = 'disabled', is_default = 0, reviewed = 0 WHERE registry_version_id = ?1 AND deployment_key = 'weth'`
  ).bind(versionId).run();
  const unreviewed = await (await server.fetch(`/registry/v1/admin/versions/${versionId}/markets/1/weth/overlay`, auth))
    .json() as { reviewed: boolean, overlay: { status: string } };
  t.same([ unreviewed.reviewed, unreviewed.overlay.status ], [ false, 'disabled' ],
    'a market nobody has reviewed answers with what its import wrote, and says so');

  t.equal((await server.fetch(`/registry/v1/admin/versions/${versionId}/markets/1/nope/overlay`, auth)).status, 404);
  t.equal((await server.fetch(path)).status, 401, 'and the route is authenticated');
  const wrongMethod = await server.fetch(path, { method: 'POST', headers: auth.headers });
  t.equal(wrongMethod.status, 405);
  t.equal(wrongMethod.headers.get('allow'), 'PUT, GET, OPTIONS', 'the path takes both verbs');
});

/*
 * The overlay a market carries can be read, changed and sent back saying
 * which overlay the change was decided against. A change someone else made
 * in between is not undone by it: the second write is refused.
 */
t.test('a market overlay read and sent back says what it was decided against', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  const auth = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };
  const path = `/registry/v1/admin/versions/${versionId}/markets/1/usdc/overlay`;

  const read = await (await server.fetch(path, auth)).json() as { digest: string, overlay: Record<string, unknown> };
  t.match(read.digest, /^[0-9a-f]{64}$/, 'a reviewed market answers the digest of its overlay');

  const renamed = await server.fetch(...put(path, {
    reason: 'rename it', overlay: { ...read.overlay, displayName: 'USD Coin market' }, expectedDigest: read.digest,
  }));
  t.equal(renamed.status, 200, 'a change decided against what is stored is written');
  const written = await renamed.json() as { changed: boolean, digest: string };
  t.equal(written.changed, true);
  t.equal((await (await server.fetch(path, auth)).json() as { digest: string }).digest, written.digest,
    'and the digest it answers is the one the market is read with next');

  const stale = await server.fetch(...put(path, {
    reason: 'rename it differently', overlay: { ...read.overlay, displayName: 'USDC market' }, expectedDigest: read.digest,
  }));
  t.equal(stale.status, 409, 'a change decided against the overlay it replaced is refused');
  t.same(
    (await stale.json() as { error: { details: unknown } }).error.details,
    { code: 'OVERLAY_CHANGED', current: { 'market 1/usdc': written.digest } },
    'naming the overlay the market holds now',
  );

  t.equal((await server.fetch(...put(path, { reason: 'x', overlay: read.overlay, expectedDigest: 'abc' }))).status, 400,
    'and a digest that is not one is refused rather than ignored');

  await db.prepare(
    `UPDATE markets SET status = 'disabled', is_default = 0, reviewed = 0 WHERE registry_version_id = ?1 AND deployment_key = 'weth'`
  ).bind(versionId).run();
  const unreviewed = await (await server.fetch(`/registry/v1/admin/versions/${versionId}/markets/1/weth/overlay`, auth))
    .json() as { digest: string | null };
  t.equal(unreviewed.digest, null, 'a market nobody has reviewed has no reviewed overlay to name');
});

/*
 * A network overlay is replaced whole, so a change to it starts from what the
 * draft holds: one built from what the version on serves would drop whatever
 * the draft has that it lacks. Read here, it is the document the PUT takes,
 * with the digest the PUT decides an expectation against.
 */
t.test('a network overlay reads back as the draft holds it, and says what a change is decided against', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  const auth = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };
  const path = `/registry/v1/admin/versions/${versionId}/networks/1/overlay`;
  type Read = {
    versionId: string, scope: string, reviewed: boolean, digest: string | null,
    overlay: { displayName: string, priceExceptions: Array<{ kind: string, priceFeedAddress: string, expiresAt: string | null }> },
  };
  const read = async (at: string = path) => await (await server.fetch(at, auth)).json() as Read;

  // the draft remaps a feed to one it knows on the chain, and holds an exception that has expired since it was written
  const mainnet = snapshot.networks.find(network => network.chainId === 1)!;
  const remap   = {
    kind:                        'deprecated_price_remap',
    priceFeedAddress:            '0x00000000000000000000000000000000000000f2',
    replacementPriceFeedAddress: mainnet.markets[0]!.collateralAssets[0]!.priceFeed.address,
    provenance:                  'the feed was replaced',
    expiresAt:                   null,
  };
  const before = await read();
  t.equal((await server.fetch(...put(path, {
    reason: 'remap a feed', overlay: { ...before.overlay, priceExceptions: [ ...before.overlay.priceExceptions, remap ] },
  }))).status, 200);
  t.equal(await db.prepare(
    `SELECT replacement_price_feed_decimals FROM network_price_exceptions WHERE registry_version_id = ?1 AND kind = 'deprecated_price_remap'`
  ).bind(versionId).first<number>('replacement_price_feed_decimals'), mainnet.markets[0]!.collateralAssets[0]!.priceFeed.decimals,
    'the remap is stored with the decimals the version holds for that feed on the chain');
  const [ expired ] = mainnet.priceExceptions;
  await db.prepare(
    `UPDATE network_price_exceptions SET expires_at = '2020-01-01T00:00:00.000Z'
     WHERE registry_version_id = ?1 AND price_feed_address = ?2`
  ).bind(versionId, expired!.priceFeedAddress).run();

  const held = await read();
  t.same({ versionId: held.versionId, scope: held.scope, reviewed: held.reviewed }, { versionId, scope: '1', reviewed: true });
  t.match(held.digest, /^[0-9a-f]{64}$/, 'a reviewed network answers the digest of its overlay');
  t.same(held.overlay.priceExceptions.find(exception => exception.kind === 'deprecated_price_remap'), remap,
    'a remap names the feed it reads instead, as the PUT takes it');
  t.equal(held.overlay.priceExceptions.find(exception => exception.priceFeedAddress === expired!.priceFeedAddress)?.expiresAt,
    '2020-01-01T00:00:00.000Z', 'and an exception that has expired since is answered as it is held');

  const same = await server.fetch(...put(path, { reason: 'write back what was read', overlay: held.overlay, expectedDigest: held.digest }));
  t.equal(same.status, 200, 'the document it answers is one the PUT accepts, decided against what it answered');
  t.equal((await same.json() as { changed: boolean }).changed, false, 'and it changes nothing');

  const renamed = await server.fetch(...put(path, {
    reason: 'rename it', overlay: { ...held.overlay, displayName: 'Ethereum Mainnet' }, expectedDigest: held.digest,
  }));
  t.equal(renamed.status, 200, 'a change decided against what is stored is written');
  const written = await renamed.json() as { changed: boolean, digest: string };
  t.equal(written.changed, true);
  t.equal((await read()).digest, written.digest, 'and the digest it answers is the one the network is read with next');

  const stale = await server.fetch(...put(path, {
    reason: 'rename it differently', overlay: { ...held.overlay, displayName: 'Mainnet' }, expectedDigest: held.digest,
  }));
  t.equal(stale.status, 409, 'a change decided against the overlay it replaced is refused');
  t.same(
    (await stale.json() as { error: { details: unknown } }).error.details,
    { code: 'OVERLAY_CHANGED', current: { 'network 1': written.digest } },
    'naming the overlay the network holds now',
  );

  await db.prepare(`UPDATE registry_networks SET reviewed = 0, display_name = 'scroll-mainnet' WHERE registry_version_id = ?1 AND chain_id = 534352`)
    .bind(versionId).run();
  const unreviewed = await read(`/registry/v1/admin/versions/${versionId}/networks/534352/overlay`);
  t.same([ unreviewed.reviewed, unreviewed.digest, unreviewed.overlay.displayName ], [ false, null, 'scroll-mainnet' ],
    'a network nobody has reviewed answers with what its import wrote, and has no reviewed overlay to name');

  t.equal((await server.fetch(`/registry/v1/admin/versions/${versionId}/networks/999/overlay`, auth)).status, 404,
    'a chain the version has not imported is not found');
  t.equal((await server.fetch(`/registry/v1/admin/versions/${randomUUID()}/networks/1/overlay`, auth)).status, 404,
    'and neither is a version that does not exist');
  t.equal((await server.fetch(path)).status, 401, 'and the route is authenticated');
  const wrongMethod = await server.fetch(path, { method: 'POST', headers: auth.headers });
  t.equal(wrongMethod.status, 405);
  t.equal(wrongMethod.headers.get('allow'), 'PUT, GET, OPTIONS', 'the path takes both verbs');
});

/*
 * An expiry decides when a live feed is read again. It is an instant with its
 * offset, stored as the moment it names; one already past is refused when it
 * is written, because it would be stored, carried into every later version,
 * and never once price the feed it names.
 */
t.test('a price exception expires at an instant that is still to come', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  const overlay  = overlayOfNetwork(snapshot.networks.find(network => network.chainId === 1)!);
  const path     = `/registry/v1/admin/versions/${versionId}/networks/1/overlay`;
  const expiring = (expiresAt: string) => ({
    ...overlay,
    priceExceptions: overlay.priceExceptions.map(exception => ({ ...exception, expiresAt })),
  });

  const loose = await server.fetch(...put(path, { reason: 'x', overlay: expiring('Sep 21 2099') }));
  t.equal(loose.status, 400, 'a date Date.parse would guess at is refused');

  const past = await server.fetch(...put(path, { reason: 'x', overlay: expiring('2020-01-01T00:00:00Z') }));
  t.equal(past.status, 400, 'and so is one already past');
  t.match((await past.json() as { error: { message: string } }).error.message, /already expired/);

  const later = await server.fetch(...put(path, { reason: 'until governance replaces it', overlay: expiring('2099-01-01T02:00:00+02:00') }));
  t.equal(later.status, 200, 'one still to come is written');
  const stored = await db.prepare(
    `SELECT DISTINCT expires_at FROM network_price_exceptions WHERE registry_version_id = ?1`
  ).bind(versionId).all<{ expires_at: string }>();
  t.same((stored.results ?? []).map(row => row.expires_at), [ '2099-01-01T00:00:00.000Z' ], 'as the UTC instant it names');
});

/*
 * A network overlay is replaced whole, so every change to a network sends its
 * exceptions again, one that has expired since among them. One the network
 * holds exactly as it is was decided before and is kept; only an expiry the
 * document writes has to be still to come.
 */
t.test('an exception that has expired since it was written is kept as it is', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  const mainnet = snapshot.networks.find(network => network.chainId === 1)!;
  const [ expired ] = mainnet.priceExceptions;
  const expiryOf = () => db.prepare(
    `SELECT expires_at FROM network_price_exceptions WHERE registry_version_id = ?1 AND price_feed_address = ?2`
  ).bind(versionId, expired!.priceFeedAddress).first<string>('expires_at');
  await db.prepare(
    `UPDATE network_price_exceptions SET expires_at = '2020-01-01T00:00:00.000Z'
     WHERE registry_version_id = ?1 AND price_feed_address = ?2`
  ).bind(versionId, expired!.priceFeedAddress).run();

  const path    = `/registry/v1/admin/versions/${versionId}/networks/1/overlay`;
  const overlay = overlayOfNetwork(mainnet);
  const withExpiry = (expiresAt: string) => ({
    ...overlay,
    priceExceptions: [
      ...overlay.priceExceptions.map(exception => (
        exception.priceFeedAddress === expired!.priceFeedAddress ? { ...exception, expiresAt } : exception
      )),
      { kind: 'zero_price', priceFeedAddress: '0x00000000000000000000000000000000000000f1', provenance: 'reverts', expiresAt: null },
    ],
  });

  const added = await server.fetch(...put(path, { reason: 'price the feed that reverts', overlay: withExpiry('2020-01-01T00:00:00Z') }));
  t.equal(added.status, 200, 'a new exception is written, with the expired one sent again as it is');
  t.equal(await expiryOf(), '2020-01-01T00:00:00.000Z', 'which is kept');

  const moved = await server.fetch(...put(path, { reason: 'move the expiry', overlay: withExpiry('2021-01-01T00:00:00Z') }));
  t.equal(moved.status, 400, 'while an expiry the document changes has to be still to come');
  t.match((await moved.json() as { error: { message: string } }).error.message,
    `already expired: ${expired!.priceFeedAddress} at 2021-01-01T00:00:00.000Z`);
  t.equal(await expiryOf(), '2020-01-01T00:00:00.000Z', 'and nothing is written');
});

t.test('a market overlay carries the reviewed decisions', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);

  const overlay = overlayOfMarket(snapshot.networks.find(network => network.chainId === 1)!.markets
    .find(entry => entry.deploymentKey === 'usdc')!);

  const unchanged = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/markets/1/usdc/overlay`,
    { reason: 'no change', overlay },
  ));
  t.equal((await unchanged.json() as { changed: boolean }).changed, false, 'the stored overlay round trips');

  const deprecated = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/markets/1/usdc/overlay`,
    { reason: 'deprecate the market', overlay: { ...overlay, status: 'deprecated', isDefault: false } },
  ));
  t.equal(deprecated.status, 200);
  const stored = await db.prepare(
    `SELECT status, is_default, display_name FROM markets WHERE registry_version_id = ?1 AND deployment_key = 'usdc' AND network_id = (
       SELECT id FROM registry_networks WHERE registry_version_id = ?1 AND chain_id = 1
     )`
  ).bind(versionId).first<{ status: string, is_default: number }>();
  t.equal(stored?.status, 'deprecated', 'the market is stored as reviewed');
  t.equal(stored?.is_default, 0);

  const missingKey = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/markets/1/usdc/overlay`,
    { reason: 'incomplete', overlay: { ...overlay, capabilities: { rewards: true } } },
  ));
  t.equal(missingKey.status, 400, 'a partial overlay is refused');

  const unimported = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/markets/1/nope/overlay`,
    { reason: 'x', overlay },
  ));
  t.equal(unimported.status, 404, 'a market the version has not imported is a 404');

  /*
   * A market written without a review is disabled and marked so. The version
   * says which ones are left, which is what an operator works through before
   * a version of a new environment can be offered.
   */
  await db.prepare(
    `UPDATE markets SET status = 'disabled', is_default = 0, reviewed = 0
     WHERE registry_version_id = ?1 AND deployment_key = 'weth'`
  ).bind(versionId).run();
  const detail = await (await server.fetch(`/registry/v1/admin/versions/${versionId}`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  })).json() as { unreviewed: { networks: number[], markets: string[] } };
  t.same(detail.unreviewed, { networks: [], markets: [ '1/weth' ] }, 'the version lists what nobody has reviewed');

  const weth = snapshot.networks.find(network => network.chainId === 1)!.markets
    .find(entry => entry.deploymentKey === 'weth')!;
  const reviewedWeth = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/markets/1/weth/overlay`,
    { reason: 'review the market the import could not decide about', overlay: { ...overlayOfMarket(weth), isDefault: false, status: 'enabled' } },
  ));
  t.equal(reviewedWeth.status, 200, 'reviewing it edits the rows the import wrote');
  const after = await (await server.fetch(`/registry/v1/admin/versions/${versionId}`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  })).json() as { unreviewed: { networks: number[], markets: string[] } };
  t.same(after.unreviewed.markets, [], 'and takes it off the list');

  /*
   * A feed the version already knows needs no chain read — but only on its
   * own network. The AERO feed below is stored for chain 8453; naming the
   * same address on chain 1 is a different contract, so its scale has to come
   * from chain 1, and with no node provider in this harness that read fails
   * rather than silently reusing the other chain's decimals.
   */
  const crossChain = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/markets/1/usdc/overlay`,
    { reason: 'a feed address that exists on another chain', overlay: {
      ...overlay,
      status:    'enabled',
      isDefault: true,
      baseAsset: { ...overlay.baseAsset, usdPriceFeedAddress: '0xdb7edfa090061d9367cbeaf6be16ecbde596676c' },
    } },
  ));
  t.equal(crossChain.status, 503, 'the decimals are read from the market\'s own chain, not from another version row');

  // a terminal version is not writable
  await validateSeeded(db, versionId);
  const terminal = await server.fetch(...put(
    `/registry/v1/admin/versions/${versionId}/markets/1/usdc/overlay`,
    { reason: 'too late', overlay },
  ));
  t.equal(terminal.status, 409, 'a validated version can no longer be changed');
  t.equal((await terminal.json() as { error: { details: { code: string } } }).error.details.code, 'VERSION_NOT_IMPORTING');
});

/*
 * Everything else about a version is read by its id, so an operator who has
 * run a few imports needs something that says which ids exist.
 */
t.test('the versions there are can be listed, newest first', async t => {
  const db = await freshDatabase();

  const empty = await (await server.fetch('/registry/v1/admin/versions', { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } })).json() as {
    activeVersionId: string | null, versions: unknown[],
  };
  t.same(empty, { activeVersionId: null, next: null, versions: [] }, 'an environment with no versions lists none');

  const active = await seedValidated(db);
  await switchOn(active, 'bringing it up');

  const candidate = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 2 });

  const listed = await (await server.fetch('/registry/v1/admin/versions', { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } })).json() as {
    activeVersionId: string,
    versions: Array<{
      id: string, status: string, attempt: number, isActive: boolean, snapshotChecksum: string | null,
      createdAt: string, validatedAt: string | null,
    }>,
  };
  t.equal(listed.activeVersionId, active, 'the listing names the version that is on');
  t.same(listed.versions.map(version => version.id).sort(), [ active, candidate.versionId ].sort(),
    'and every version there is');
  t.same(
    listed.versions.find(version => version.id === active),
    {
      id:               active,
      number:           1,
      status:           'validated',
      stage:            'active',
      attempt:          1,
      isActive:         true,
      sourceRepository: snapshot.registryVersion.sourceRepository.toLowerCase(),
      sourceCommitSha:  snapshot.registryVersion.sourceCommitSha,
      snapshotChecksum: snapshot.registryVersion.checksum,
      createdAt:        listed.versions.find(version => version.id === active)!.createdAt,
      validatedAt:      listed.versions.find(version => version.id === active)!.validatedAt,
      createdBy:        'test-seed',
    } as never,
    'with what each version was built from and what became of it',
  );

  const importing = await (await server.fetch('/registry/v1/admin/versions?status=importing', {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  })).json() as { versions: Array<{ id: string }> };
  t.same(importing.versions.map(version => version.id), [ candidate.versionId ], 'the listing filters by status');

  const one = await (await server.fetch('/registry/v1/admin/versions?limit=1', {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  })).json() as { versions: Array<{ id: string }>, next: string | null };
  t.equal(one.versions.length, 1, 'and is bounded');
  t.equal(one.next, one.versions[0]!.id, 'naming where the next page starts');

  /*
   * A listing longer than a page is read page by page: each page names the
   * version the next one starts after, and the last names none.
   */
  const rest = await (await server.fetch(`/registry/v1/admin/versions?limit=1&before=${one.next}`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  })).json() as { versions: Array<{ id: string }>, next: string | null };
  t.same([ ...one.versions, ...rest.versions ].map(version => version.id), listed.versions.map(version => version.id),
    'the pages are the listing, in its order');
  t.equal(rest.next, null, 'and the last page names no next one');
  t.equal(
    (await server.fetch(`/registry/v1/admin/versions?before=${randomUUID()}`, { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } })).status,
    404,
    'a page cannot start after a version that does not exist',
  );

  for (const query of [ '?status=nonsense', '?limit=0', '?limit=1000', '?limit=half' ]) {
    t.equal(
      (await server.fetch(`/registry/v1/admin/versions${query}`, { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } })).status,
      400,
      `${query} is refused`,
    );
  }
  t.equal((await server.fetch('/registry/v1/admin/versions')).status, 401, 'the listing is behind the token');
});

/*
 * A version carries its number, which the console names it by, and its stage,
 * which says what can be done with it next. The stage moves with the import,
 * the validation, the approvals and the pointer, none of which writes it.
 */
t.test('a version says where it stands, by its number and its stage', async t => {
  const db   = await freshDatabase();
  const auth = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };
  const listed = async () => {
    const { versions } = await (await server.fetch('/registry/v1/admin/versions', auth)).json() as {
      versions: Array<{ id: string, number: number, stage: string }>,
    };
    return Object.fromEntries(versions.map(version => [ version.id, [ version.number, version.stage ] ]));
  };
  const detail = async (versionId: string) => {
    const { version } = await (await server.fetch(`/registry/v1/admin/versions/${versionId}`, auth)).json() as {
      version: { number: number, stage: string },
    };
    return [ version.number, version.stage ];
  };

  const first = await seedValidated(db);
  t.same(await listed(), { [first]: [ 1, 'validated' ] }, 'a validated version waits for an approval');
  const expectedSnapshotChecksum = await snapshotChecksumOf(db, first);
  await server.fetch(...admin(
    `/registry/v1/admin/versions/${first}/approve`, { reason: 'read it', expectedActiveVersionId: null, expectedSnapshotChecksum }, BOB,
  ));
  t.same(await detail(first), [ 1, 'approved' ], 'and is approved once an activation by another admin could use an approval');
  t.same(await listed(), { [first]: [ 1, 'approved' ] }, 'as the listing says too');
  await server.fetch(...admin(`/registry/v1/admin/versions/${first}/activate`, { reason: 'bring it up' }, ALICE));
  t.same(await detail(first), [ 1, 'active' ], 'and active once it is on');

  // a draft whose import is running, as a run holds it, and then once that run has ended
  const { versionId: draft } = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 2 });
  const run = randomUUID();
  await db.prepare(
    `INSERT INTO sync_runs (id, source_commit_sha, tracked_ref, registry_version_id, trigger_kind, status, started_at)
     VALUES (?1, ?2, 'main', ?3, 'scheduled', 'running', ?4)`
  ).bind(run, snapshot.registryVersion.sourceCommitSha, draft, new Date().toISOString()).run();
  t.same(await detail(draft), [ 2, 'importing' ], 'a version a run imports is importing');
  await db.prepare(
    `UPDATE sync_runs SET status = 'failed', last_error = 'stopped', completed_at = ?2 WHERE id = ?1`
  ).bind(run, new Date().toISOString()).run();
  t.same(await detail(draft), [ 2, 'draft' ], 'and a draft once no run does');

  const { versionId: failed } = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 3 });
  await db.prepare(`UPDATE markets SET is_default = 0 WHERE registry_version_id = ?1`).bind(failed).run();
  await server.fetch(...admin(`/registry/v1/admin/versions/${failed}/validate`, {}));

  const second = await seedValidated(db, { versionId: randomUUID() });
  await switchOn(second, 'the next one', first);
  t.same(await listed(), {
    [first]:  [ 1, 'validated' ],
    [draft]:  [ 2, 'draft' ],
    [failed]: [ 3, 'invalid' ],
    [second]: [ 4, 'active' ],
  }, 'every version has a number of its own, in the order they were created, and the one switched off is validated again');
});

/*
 * The history of the registry: every move, whichever versions it named, and
 * the version a rollback would restore now, which the moves alone leave to
 * the rule of POST …/rollback.
 */
t.test('every move is listed, newest first, with the version a rollback would restore', async t => {
  const db   = await freshDatabase();
  const auth = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };
  type Move = {
    id: string, action: string, previousVersionId: string | null, previousVersionNumber: number | null,
    targetVersionId: string, targetVersionNumber: number, actor: string, reason: string, createdAt: string, approvalId: string | null,
  };
  type History = { rollbackTo: { versionId: string, number: number } | null, next: string | null, activations: Move[] };
  const history = async (query: string = '') => await (await server.fetch(`/registry/v1/admin/activations${query}`, auth)).json() as History;
  const moves = (read: History) => read.activations.map(move => [
    move.action, move.previousVersionId, move.previousVersionNumber, move.targetVersionId, move.targetVersionNumber, move.actor,
  ]);

  t.same(await history(), { rollbackTo: null, next: null, activations: [] }, 'an environment where nothing moved lists nothing');

  const first  = await seedValidated(db);
  const second = await seedValidated(db, { versionId: randomUUID() });
  await switchOn(first, 'first');
  await switchOn(second, 'second', first);

  const switched = await history();
  t.same(moves(switched), [
    [ 'activate', first, 1,    second, 2, 'alice' ],
    [ 'activate', null,  null, first,  1, 'alice' ],
  ], 'every move, newest first, names both versions by id and number');
  t.same(switched.rollbackTo, { versionId: first, number: 1 }, 'and a rollback would restore the version the one on replaced');
  const [ latest ] = switched.activations;
  t.same(
    { reason: latest!.reason, approved: latest!.approvalId !== null, dated: !Number.isNaN(Date.parse(latest!.createdAt)) },
    { reason: 'second', approved: true, dated: true },
    'with why, the approval it used, and when',
  );

  const { activations } = await (await server.fetch(`/registry/v1/admin/versions/${second}`, auth)).json() as { activations: Move[] };
  t.same(activations, switched.activations.slice(0, 1), 'a version\'s own history lists its moves the same way');

  await server.fetch(...admin(`/registry/v1/admin/versions/${first}/rollback`, { reason: 'restore' }));
  const restored = await history();
  t.same(moves(restored)[0], [ 'rollback', second, 2, first, 1, 'test-admin' ], 'a rollback is a move like any other');
  t.equal(restored.rollbackTo, null, 'and from the version it restored, which replaced nothing, there is no step back');

  const one  = await history('?limit=1');
  const rest = await history(`?limit=2&before=${one.next}`);
  t.equal(one.next, one.activations[0]!.id, 'a page names where the next one starts');
  t.same([ ...one.activations, ...rest.activations ], restored.activations, 'and the pages are the listing, in its order');
  t.equal(rest.next, null, 'the last page names no next one');
  t.equal((await server.fetch(`/registry/v1/admin/activations?before=${randomUUID()}`, auth)).status, 404,
    'a page cannot start after a move that does not exist');
  for (const query of [ '?limit=0', '?limit=101', '?limit=half' ]) {
    t.equal((await server.fetch(`/registry/v1/admin/activations${query}`, auth)).status, 400, `${query} is refused`);
  }
  t.equal((await server.fetch('/registry/v1/admin/activations')).status, 401, 'and the history is behind the token');
});

t.test('a sync run reports its checkpoints without its lease owner', async t => {
  const db    = await freshDatabase();
  const runId = randomUUID();
  const now   = new Date().toISOString();

  await db.prepare(
    `INSERT INTO sync_runs (
       id, source_commit_sha, tracked_ref, trigger_kind, requested_by, status,
       lease_owner, lease_expires_at, expected_count, started_at
     ) VALUES (?1, ?2, 'main', 'scheduled', 'registry-cron', 'running', 'secret-owner-token', ?3, 1, ?3)`
  ).bind(runId, 'a'.repeat(40), now).run();
  await db.prepare(
    `INSERT INTO sync_run_items (
       id, sync_run_id, root_path, source_blob_sha,
       upstream_network_key, deployment_key, status, attempts, claim_owner, last_error, created_at, updated_at
     ) VALUES (?1, ?2, 'deployments/mainnet/usdc/roots.json', ?3, 'mainnet', 'usdc', 'failed', 1, 'secret-owner-token', 'CHAIN_REQUEST_FAILED: a node provider request failed', ?4, ?4)`
  ).bind(randomUUID(), runId, 'b'.repeat(40), now).run();

  const response = await server.fetch(`/registry/v1/admin/sync-runs/${runId}`, {
    headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
  });
  t.equal(response.status, 200);
  const body = await response.json() as { syncRun: Record<string, unknown>, items: Array<Record<string, unknown>> };
  t.equal(body.syncRun.status, 'running');
  t.equal(body.syncRun.expectedCount, 1);
  t.equal(body.items.length, 1);
  t.equal(body.items[0]!.status, 'failed');
  t.equal(body.items[0]!.lastError, 'CHAIN_REQUEST_FAILED: a node provider request failed', 'a checkpoint reports its diagnostic');

  const serialized = JSON.stringify(body);
  t.notMatch(serialized, /secret-owner-token/, 'but the lease and claim owners never leave the worker');
  t.ok(body.syncRun.leaseExpiresAt, 'while the expiry, which says when the run is resumable, does');

  t.equal(
    (await server.fetch(`/registry/v1/admin/sync-runs/${randomUUID()}`, {
      headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` },
    })).status,
    404,
  );
});

/*
 * A run no invocation can finish is ended by an operator, with why. Only a
 * run nobody holds is: one under a live lease is left to the invocation that
 * holds it, which may be importing into it, and one that has ended is
 * history.
 */
t.test('a sync run nobody holds can be cancelled, with a reason', async t => {
  const db    = await freshDatabase();
  const runId = randomUUID();
  const now   = new Date().toISOString();
  const past  = new Date(Date.now() - 60_000).toISOString();

  // a run whose invocation was stopped in the middle of usdc's last attempt, and whose lease has run out; weth was never reached
  await db.prepare(
    `INSERT INTO sync_runs (
       id, source_commit_sha, tracked_ref, trigger_kind, requested_by, status,
       lease_owner, lease_expires_at, expected_count, started_at
     ) VALUES (?1, ?2, 'main', 'scheduled', 'registry-cron', 'running', 'stopped-invocation', ?3, 2, ?4)`
  ).bind(runId, 'a'.repeat(40), past, now).run();
  for (const [ key, status, attempts, owner ] of [
    [ 'usdc', 'processing', 5, 'stopped-invocation' ],
    [ 'weth', 'pending',    0, null ],
  ] as const) {
    await db.prepare(
      `INSERT INTO sync_run_items (
         id, sync_run_id, root_path, source_blob_sha, upstream_network_key, deployment_key,
         status, attempts, claim_owner, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, 'mainnet', ?5, ?6, ?7, ?8, ?9, ?9)`
    ).bind(randomUUID(), runId, `deployments/mainnet/${key}/roots.json`, 'b'.repeat(40), key, status, attempts, owner, now).run();
  }
  const cancel = (id: string, body: unknown) => server.fetch(...admin(`/registry/v1/admin/sync-runs/${id}/cancel`, body));
  const messageOf = async (response: { json(): Promise<unknown> }) => (await response.json() as { error: { message: string } }).error.message;

  const bare = await cancel(runId, {});
  t.equal(bare.status, 400, 'a cancel needs a reason');
  t.match(await messageOf(bare), /reason/);
  t.equal((await cancel(runId, { reason: 'x', force: true })).status, 400, 'and takes nothing else');
  t.equal((await cancel(randomUUID(), { reason: 'x' })).status, 404, 'a run that does not exist is not found');

  await db.prepare(`UPDATE sync_runs SET lease_expires_at = ?1 WHERE id = ?2`)
    .bind(new Date(Date.now() + 900_000).toISOString(), runId).run();
  const held = await cancel(runId, { reason: 'x' });
  t.equal(held.status, 409, 'a run an invocation holds is left to it');
  t.match(await held.json(), { error: { message: /holds the sync run until/, details: { code: 'SYNC_RUN_HELD' } } },
    'until its lease runs out');
  t.equal(
    await db.prepare(`SELECT status FROM sync_run_items WHERE sync_run_id = ?1 AND deployment_key = 'usdc'`)
      .bind(runId).first<string>('status'),
    'processing',
    'and nothing of it changes',
  );
  await db.prepare(`UPDATE sync_runs SET lease_expires_at = ?1 WHERE id = ?2`).bind(past, runId).run();

  const cancelled = await cancel(runId, { reason: 'a stored overlay no longer parses' });
  t.equal(cancelled.status, 200, 'one whose lease has run out is cancelled');
  const { syncRun, items } = await cancelled.json() as {
    syncRun: Record<string, unknown>,
    items:   Array<{ deploymentKey: string, status: string, lastError: string | null }>,
  };
  t.same(
    [ syncRun.status, syncRun.outcome, syncRun.lastError, syncRun.leaseExpiresAt ],
    [ 'failed', null, 'cancelled by test-admin: a stored overlay no longer parses', null ],
    'answered with the run, failed, saying who cancelled it and why',
  );
  t.ok(syncRun.completedAt, 'and when');
  t.equal(syncRun.failedCount, 1, 'a root that had spent its last attempt counts among the roots the run gave up');
  t.same(items.map(item => [ item.deploymentKey, item.status, item.lastError ]), [
    [ 'usdc', 'failed', 'the invocation importing this root did not finish' ],
    [ 'weth', 'pending', null ],
  ], 'the root left in progress fails as an invocation taking the run over would fail it');
  t.notMatch(JSON.stringify({ syncRun, items }), /stopped-invocation/, 'and neither the lease nor the claim owner leaves the worker');

  const ended = await cancel(runId, { reason: 'x' });
  t.equal(ended.status, 409, 'a run that has ended is not cancelled again');
  t.match(await ended.json(), { error: { message: /already ended/, details: { code: 'SYNC_RUN_ENDED' } } });
});

/*
 * Who made a change is the name of the token it was sent with, wherever the
 * audit keeps one: the move that switched a version on, and the status that
 * reports it; a cancelled run; an overlay event.
 */
t.test('a command records the name of the token it was sent with', async t => {
  const db = await freshDatabase();

  const versionId = await seedValidated(db);
  const activated = await switchOn(versionId, 'first');
  t.equal(activated.status, 200, 'an admin switches a version on, once another has approved it');
  t.equal(
    await db.prepare(`SELECT actor FROM registry_activations WHERE registry_version_id = ?1`).bind(versionId).first<string>('actor'),
    'alice',
    'and the move is recorded under the token\'s name',
  );
  const status = await server.fetch('/registry/v1/admin/status', { headers: { 'Authorization': `Bearer ${OLGA}` } });
  const { active } = await status.json() as { active: { activatedBy: string, approvedBy: string } };
  t.same([ active.activatedBy, active.approvedBy ], [ 'alice', 'bob' ], 'which the status reports, with who approved it');

  // a run whose lease has run out, which nobody can finish
  const runId = randomUUID();
  const past  = new Date(Date.now() - 60_000).toISOString();
  await db.prepare(
    `INSERT INTO sync_runs (
       id, source_commit_sha, tracked_ref, trigger_kind, requested_by, status,
       lease_owner, lease_expires_at, expected_count, started_at
     ) VALUES (?1, ?2, 'main', 'scheduled', 'registry-cron', 'running', 'stopped-invocation', ?3, 1, ?3)`
  ).bind(runId, 'a'.repeat(40), past).run();
  const cancelled = await server.fetch(...admin(`/registry/v1/admin/sync-runs/${runId}/cancel`, { reason: 'it is stuck' }, OLGA));
  t.equal(cancelled.status, 200, 'an operator cancels a run');
  t.equal((await cancelled.json() as { syncRun: { lastError: string } }).syncRun.lastError, 'cancelled by olga: it is stuck',
    'which says who did');

  const { versionId: draft } = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 2 });
  const network = overlayOfNetwork(snapshot.networks.find(candidate => candidate.chainId === 1)!);
  const written = await server.fetch(...put(
    `/registry/v1/admin/versions/${draft}/networks/1/overlay`,
    { reason: 'rename the network', overlay: { ...network, displayName: 'Ethereum Mainnet' } },
    OLGA,
  ));
  t.equal(written.status, 200, 'an operator reviews a draft');
  t.equal(
    await db.prepare(`SELECT actor FROM registry_overlay_events WHERE registry_version_id = ?1`).bind(draft).first<string>('actor'),
    'olga',
    'and the overlay event is recorded under the token\'s name',
  );
});

/*
 * Validation decides over the stored rows. An earlier attempt is history: a
 * check it failed is decided again, and nothing it recorded is carried into
 * the next one — what the chain says about a market is not a check, because a
 * market the chain cannot confirm fails its import before it is written.
 */
t.test('validating a candidate again decides it over its rows alone', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  await recordValidationResults(db, versionId, 1, [
    { check_name: 'single-default-market',     scope: 'global',        passed: 0, details: { defaults: [] } },
    { check_name: 'market-contracts-deployed', scope: 'market:1/usdc', passed: 1 },
  ]);

  const response = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  t.equal(response.status, 200, 'the rows hold one default market, so the candidate validates');
  const result = await response.json() as {
    version: { status: string },
    summary: { attempt: number, checks: Array<{ name: string, scope: string, passed: boolean }> },
  };
  t.equal(result.version.status, 'validated');
  t.equal(result.summary.attempt, 2, 'in an attempt of its own');
  t.notOk(
    result.summary.checks.some(check => check.name === 'market-contracts-deployed'),
    'which carries nothing over from the attempt before it',
  );
});

/*
 * A candidate whose import is still running is missing markets it will have
 * in a minute: validated now, it would be frozen as invalid. The answer is to
 * wait, and nothing is recorded.
 */
t.test('a candidate whose import is still running is not validated yet', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  await db.prepare(
    `INSERT INTO sync_runs (
       id, source_commit_sha, tracked_ref, registry_version_id, trigger_kind, requested_by, status,
       lease_owner, lease_expires_at, expected_count, started_at
     ) VALUES (?1, ?2, 'main', ?3, 'scheduled', 'registry-cron', 'running', ?4, ?5, 1, ?6)`
  ).bind(randomUUID(), 'a'.repeat(40), versionId, randomUUID(), new Date(Date.now() + 900_000).toISOString(), new Date().toISOString()).run();

  const response = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  t.equal(response.status, 409, 'it is refused while the import runs');
  t.equal((await response.json() as { error: { details: { code: string } } }).error.details.code, 'IMPORT_STILL_RUNNING');
  t.equal(await db.prepare(`SELECT status FROM registry_versions WHERE id = ?1`).bind(versionId).first<string>('status'), 'importing',
    'and the candidate is left as it is');
  t.equal(
    await db.prepare(`SELECT COUNT(*) AS n FROM validation_results WHERE registry_version_id = ?1`).bind(versionId).first<number>('n'),
    0,
    'with no checks recorded',
  );
});

t.test('validation can be re-run through the API', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);

  const withReason = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, { reason: 'review' }));
  t.equal(withReason.status, 400, 'validation takes no reason: it decides nothing, and would only discard one');

  const validated = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  t.equal(validated.status, 200, 'a complete candidate validates');
  const result = await validated.json() as {
    version: { status: string, checksum: string }, changed: boolean, summary: { failed: number, passed: number },
  };
  t.equal(result.version.status, 'validated');
  t.equal(result.version.checksum, snapshot.registryVersion.checksum, 'and reports the snapshot checksum');
  t.equal(result.changed, true);
  t.equal(result.summary.failed, 0);
  t.ok(result.summary.passed > 0, 'with the checks that decided it');

  const again = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  const repeat = await again.json() as { changed: boolean, version: { status: string } };
  t.equal(again.status, 200);
  t.equal(repeat.changed, false, 'revalidating a validated version changes nothing');
  t.equal(repeat.version.status, 'validated');
});

/*
 * A validation that ran answers what it decided, invalid as well as valid:
 * an invalid version is the outcome of the command, not a failure of it, and
 * validating it again gives the same answer rather than an error.
 */
t.test('a candidate that fails its checks is answered as invalid, not as an error', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  await db.prepare(`UPDATE markets SET is_default = 0 WHERE registry_version_id = ?1`).bind(versionId).run();

  const first = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  t.equal(first.status, 200, 'the validation ran, so it answers 200');
  const decided = await first.json() as {
    version: { status: string }, changed: boolean, summary: { failed: number, checks: Array<{ name: string, passed: boolean }> },
  };
  t.equal(decided.version.status, 'invalid', 'with the version it decided invalid');
  t.equal(decided.changed, true);
  t.ok(decided.summary.checks.some(check => check.name === 'single-default-market' && !check.passed),
    'and the check that decided it');

  const again = await server.fetch(...admin(`/registry/v1/admin/versions/${versionId}/validate`, {}));
  t.equal(again.status, 200, 'validating it again is the same answer');
  const repeat = await again.json() as { version: { status: string }, changed: boolean, summary: { failed: number } };
  t.same([ repeat.version.status, repeat.changed ], [ 'invalid', false ], 'which changes nothing');
  t.equal(repeat.summary.failed, decided.summary.failed, 'and reports the checks it was decided by');
});

/*
 * An administrative sync answers 202 while the import has work left for a
 * later request, and 200 when this request is the whole answer. A request
 * sent while another invocation imports is refused before the source is
 * asked anything: the one running slot would refuse it anyway.
 */
t.test('an administrative sync says whether it is the whole answer', async t => {
  const db = await freshDatabase();
  await db.prepare(`UPDATE registry_state SET last_upstream_checked_at = ?1`).bind(new Date().toISOString()).run();

  const idle = await server.fetch(...admin('/registry/v1/admin/sync', {}));
  t.equal(idle.status, 200, 'a request with nothing to do is answered, not accepted for later');
  t.equal((await idle.json() as { status: string }).status, 'idle');

  // another invocation, importing right now under a live lease
  await db.prepare(
    `INSERT INTO sync_runs (
       id, source_commit_sha, tracked_ref, trigger_kind, requested_by, status,
       lease_owner, lease_expires_at, expected_count, started_at
     ) VALUES (?1, ?2, 'main', 'scheduled', 'registry-cron', 'running', ?3, ?4, 1, ?5)`
  ).bind(randomUUID(), 'a'.repeat(40), randomUUID(), new Date(Date.now() + 900_000).toISOString(), new Date().toISOString()).run();

  const busy = await server.fetch(...admin('/registry/v1/admin/sync', {}));
  t.equal(busy.status, 409, 'a request while another invocation imports is refused');
  const { error } = await busy.json() as { error: { code: string, details: { code: string } } };
  t.same([ error.code, error.details.code ], [ 'CONFLICT', 'SYNC_ALREADY_RUNNING' ],
    'as a conflict, whose details name the registry\'s own reason');
});

/*
 * Before a newer version is switched on, the question is what switching
 * changes. The candidate is readable while it still imports, because that is
 * when a market the source added is described, from the facts its import read.
 */
t.test('what a candidate changes against the active version is served while it imports', async t => {
  const db = await freshDatabase();
  const auth = { headers: { 'Authorization': `Bearer ${ADMIN_TOKEN}` } };

  const activeId = await seedValidated(db);
  await switchOn(activeId, 'activate');

  const next    = structuredClone(snapshot);
  const mainnet = next.networks.find(network => network.chainId === 1)!;
  mainnet.markets = mainnet.markets.filter(market => market.deploymentKey !== 'wbtc');
  const weth = mainnet.markets.find(market => market.deploymentKey === 'weth')!;
  weth.creationBlock = weth.creationBlock + 1;
  // two markets the source added: one already described, one nobody has looked at
  const usdt  = mainnet.markets.find(market => market.deploymentKey === 'usdt')!;
  const added = (deploymentKey: string, comet: string, offset: number) => ({
    ...structuredClone(usdt),
    deploymentKey,
    displayName:   deploymentKey.toUpperCase(),
    isDefault:     false,
    creationBlock: usdt.creationBlock + offset,
    contracts:     { ...usdt.contracts, comet: comet as `0x${string}` },
  });
  mainnet.markets.push(
    added('described', '0x6666666666666666666666666666666666666666', 1),
    added('undescribed', '0x7777777777777777777777777777777777777777', 2),
  );
  const { versionId } = await seedCandidate(db, next, { versionId: randomUUID(), attempt: 2 });
  await db.prepare(
    `UPDATE markets SET status = 'disabled', reviewed = 0 WHERE registry_version_id = ?1 AND deployment_key IN ('usdt', 'undescribed')`
  ).bind(versionId).run();

  const response = await server.fetch(`/registry/v1/admin/versions/${versionId}/changes`, auth);
  t.equal(response.status, 200);
  const changes = await response.json() as {
    status: string, snapshotChecksum: string | null, comparedWith: string,
    markets: {
      added:    Array<{ scope: string, reviewed: boolean }>,
      removed:  string[],
      changed:  Array<{ scope: string, field: string, before: unknown, after: unknown }>,
      unserved: Array<{ scope: string, comet: string, now: { scope: string, status: string } | null }>,
    },
  };
  t.equal(changes.status, 'importing', 'a candidate that still imports is comparable');
  t.equal(changes.snapshotChecksum, null, 'with no snapshot yet for an approval to name');
  t.equal(changes.comparedWith, activeId, 'against the version that is on');
  t.same(
    changes.markets.added.map(({ scope, reviewed }) => ({ scope, reviewed })),
    [ { scope: '1/described', reviewed: true }, { scope: '1/undescribed', reviewed: false } ],
    'the markets it adds, each named as the version names it, and whether someone has described it',
  );
  t.same(changes.markets.removed, [ '1/wbtc' ], 'the market it drops');
  t.same(
    changes.markets.changed.filter(change => change.scope === '1/weth'),
    [ { scope: '1/weth', field: 'creationBlock', before: weth.creationBlock - 1, after: weth.creationBlock } ],
    'and what it changes on a market that stays',
  );
  t.ok(changes.markets.changed.some(change => change.scope === '1/usdt' && change.field === 'status'),
    'including a market written unreviewed, which the version no longer offers');
  t.same(
    changes.markets.unserved.map(({ scope, now }) => ({ scope, now })),
    [ { scope: '1/usdt', now: { scope: '1/usdt', status: 'disabled' } }, { scope: '1/wbtc', now: null } ],
    'so the markets users of the version on would lose are named, with where the candidate holds each',
  );

  t.equal((await server.fetch(`/registry/v1/admin/versions/${randomUUID()}/changes`, auth)).status, 404,
    'a version that does not exist has nothing to compare');
  t.equal((await server.fetch(`/registry/v1/admin/versions/${versionId}/changes`)).status, 401,
    'and the route is authenticated');
});
