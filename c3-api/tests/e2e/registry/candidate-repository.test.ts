import t from 'tap';

import { randomUUID } from 'node:crypto';

import { foreignKeyViolations } from '../../util/d1.js';
import { count } from '../../util/registry-admin.js';
import {
  loadRegistrySnapshotFixture,
  seedCandidate,
} from '../../util/registry-fixture.js';
import { registryHarness } from '../../util/registry-harness.js';
import {
  createCandidate,
} from '../../util/registry-repository.js';
import { isRegistryError } from '../../../src/registry/errors.js';
import {
  findAttemptsByCommit,
  marketWrites,
  readSnapshot,
  snapshotChecksum,
} from '../../../src/registry/repository.js';

/*
 * The candidate write repository against real local D1: the RegistrySnapshotV1
 * fixture is written as an importing candidate, taken through its lifecycle,
 * and rejected once terminal. The database enforces the invariants, so these
 * tests assert that the repository writes rows the triggers accept and that
 * its checksum matches the frozen contract.
 */
const { freshDatabase } = await registryHarness();

const snapshot = loadRegistrySnapshotFixture();
const networks = snapshot.networks;

const SOURCE = {
  repository:     'Compound-Foundation/comet',
  commitSha:      snapshot.registryVersion.sourceCommitSha,
  sourceChecksum: 'a'.repeat(64),
};

async function candidate(db: D1Database, attempt: number = 1) {
  return createCandidate(db, { ...SOURCE, attempt, createdBy: 'test' });
}

async function rejects(operation: () => Promise<unknown>, message: RegExp): Promise<void> {
  try {
    await operation();
  } catch (error) {
    const text = isRegistryError(error) ? error.message : String(error);
    t.match(text, message, `rejected: ${message}`);
    return;
  }
  throw new Error(`expected a rejection matching ${message}`);
}

t.test('a candidate records its source identity once per attempt', async t => {
  const db = await freshDatabase();

  const first = await candidate(db);
  t.equal(first.status, 'importing', 'a candidate starts importing');
  t.equal(first.source_repository, 'compound-foundation/comet', 'the repository is stored lowercase');
  t.equal(first.snapshot_checksum, null, 'it has no snapshot checksum yet');

  // the same source in different casing is the same source, not a second one
  const attempts = await findAttemptsByCommit(db, 'COMPOUND-FOUNDATION/comet', SOURCE.commitSha);
  t.same(attempts.map(version => version.id), [ first.id ], 'the attempt is found case-insensitively');

  await rejects(() => candidate(db), /UNIQUE constraint failed/);

  const second = await candidate(db, 2);
  t.same(
    (await findAttemptsByCommit(db, SOURCE.repository, SOURCE.commitSha)).map(version => version.attempt),
    [ 2, 1 ],
    'attempts for one source are listed newest first',
  );
  t.not(second.id, first.id);
});

t.test('a market is written idempotently, with its network the first time', async t => {
  const db      = await freshDatabase();
  const version = await candidate(db);
  const network = networks.find(entry => entry.chainId === 1)!;
  const market  = network.markets.find(entry => entry.deploymentKey === 'usdc')!;
  const write   = async (written: typeof market) => db.batch((await marketWrites(db, version.id, {
    network:         { ...network, markets: [] },
    market:          written,
    networkReviewed: true,
    marketReviewed:  true,
  }))());

  await write(market);
  t.equal(await count(db, 'registry_networks'), 1, 'the first market of a network writes the network');
  t.equal(
    await count(db, 'network_price_exceptions'),
    network.priceExceptions.length,
    'with its price exceptions',
  );

  /*
   * A market replaces any row of its deployment, so writing it again leaves
   * one market rather than colliding with the deployment key it already wrote.
   */
  await t.resolves(() => write({ ...market, id: randomUUID() }), 'the same market can be written twice');
  t.equal(await count(db, 'registry_networks'), 1, 'and the network it already has is not written again');
  t.equal(await count(db, 'markets'), 1, 'and leaves one row');
  t.equal(
    await count(db, 'market_assets'),
    1 + (market.rewardAsset ? 1 : 0) + market.collateralAssets.length,
    'with one set of assets, the replaced ones having gone with it',
  );
  t.same(await foreignKeyViolations(db), [], 'no foreign key violations');
});

/*
 * A version has one default market, which the schema keeps with a unique
 * index. A market imported as the default beside another one is refused
 * before anything is written, naming both, rather than by that index in the
 * middle of the write, whose message names neither.
 */
t.test('a second default market is refused before it is written, naming both', async t => {
  const db      = await freshDatabase();
  const version = await candidate(db);
  const network = networks.find(entry => entry.chainId === 1)!;
  const usdc    = network.markets.find(entry => entry.deploymentKey === 'usdc')!;
  const weth    = network.markets.find(entry => entry.deploymentKey === 'weth')!;
  const writes  = async (market: typeof usdc) => marketWrites(db, version.id, {
    network:         { ...network, markets: [] },
    market,
    networkReviewed: true,
    marketReviewed:  true,
  });

  t.ok(usdc.isDefault, 'the fixture opens mainnet usdc by default');
  await db.batch((await writes(usdc))());

  const refused = await writes({ ...weth, isDefault: true }).then(() => null, (error: unknown) => error);
  t.ok(isRegistryError(refused) && refused.code === 'OVERLAY_INVALID', 'a second default is the overlay\'s mistake');
  t.match((refused as Error).message, /1\/weth.*1\/usdc/, 'and names both markets');
  t.equal(await count(db, 'markets'), 1, 'nothing of it is written');

  await t.resolves(async () => db.batch((await writes({ ...usdc, id: randomUUID() }))()),
    'while the default written again is still the one default');
});

t.test('the snapshot checksum reproduces the frozen contract value', async t => {
  t.equal(
    await snapshotChecksum(networks),
    snapshot.registryVersion.checksum,
    'the repository computes the checksum the fixture was frozen with',
  );
  t.equal(await snapshotChecksum(networks), await snapshotChecksum(networks), 'it is stable');

  const changed = structuredClone(networks);
  changed[0]!.markets[0]!.displayName = 'Renamed';
  t.not(await snapshotChecksum(changed), snapshot.registryVersion.checksum, 'a semantic change changes it');

  const reissued = structuredClone(networks);
  reissued[0]!.markets[0]!.id = randomUUID();
  t.equal(
    await snapshotChecksum(reissued),
    snapshot.registryVersion.checksum,
    'a new row id does not, so re-importing unchanged source is not reported as a change',
  );
});

t.test('two imports of the same source agree on the checksum', async t => {
  const db = await freshDatabase();

  const first  = await seedCandidate(db, snapshot);
  const second = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 2 });

  const [ firstSnapshot, secondSnapshot ] = await Promise.all([
    readSnapshot(db, first.versionId),
    readSnapshot(db, second.versionId),
  ]);
  t.not(
    firstSnapshot[0]!.markets[0]!.id,
    secondSnapshot[0]!.markets[0]!.id,
    'the two versions hold different market rows',
  );
  t.equal(
    await snapshotChecksum(firstSnapshot),
    await snapshotChecksum(secondSnapshot),
    'yet describe the same registry, so their checksums match',
  );
});
