import t from 'tap';

import { randomUUID } from 'node:crypto';

import type { Env } from '../../../entrypoint.js';

import type { RegistrySnapshotV1 } from '../../../lib/model/comet-registry.js';

import { cacheDepsOf, snapshotKey } from '../../../src/registry/cache.js';
import { snapshotChecksum } from '../../../src/registry/repository.js';
import { requestCatalog } from '../../../src/registry/request-catalog.js';

import { quietLog } from '../../util/quiet-log.js';
import { activateSeeded, loadRegistrySnapshotFixture, seedCandidate } from '../../util/registry-fixture.js';
import { registryHarness } from '../../util/registry-harness.js';

/*
 * What a request pays for the registry, against real local D1.
 *
 * An activated version is frozen, so every request of an isolate can be
 * served from the catalog the first one built: only the pointer to the active
 * version can move, and that is the one read a request cannot skip.
 */
const { server, freshDatabase } = await registryHarness();

const snapshot = loadRegistrySnapshotFixture();

async function environmentOf(db: D1Database): Promise<Env> {
  return { ...await server.getWorker<Env>().getEnv(), APP_DB: db };
}

t.test('the active version is built once and reused, until another one is activated', async t => {
  const db  = await freshDatabase();
  const env = await environmentOf(db);

  await t.rejects(requestCatalog(cacheDepsOf(env, quietLog)).load(), { name: 'ApiError', code: 'REGISTRY_NOT_ACTIVE' },
    'with nothing active there is nothing to serve');

  const { versionId } = await seedCandidate(db, snapshot);
  await activateSeeded(db, versionId);

  const first  = await requestCatalog(cacheDepsOf(env, quietLog)).load();
  const second = await requestCatalog(cacheDepsOf(env, quietLog)).load();
  t.equal(second, first, 'a later request of the same isolate is served the catalog the first one built');
  t.equal(second.versionId, versionId);

  const next = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 2 });
  await activateSeeded(db, next.versionId);

  const activated = await requestCatalog(cacheDepsOf(env, quietLog)).load();
  t.not(activated, first, 'activating another version builds the catalog again');
  t.equal(activated.versionId, next.versionId, 'and the request is served the version that is on');
});

/*
 * A catalog applies the price exceptions that have not expired when it is
 * built, so an isolate keeps it only until the first of those expires: a
 * request after that is served a catalog built again, without it.
 */
t.test('a catalog is built again once an exception it applies has expired', async t => {
  const db  = await freshDatabase();
  const env = await environmentOf(db);

  // a version of the fixture whose first mainnet exception expires in an hour, which only the injected clock reaches
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const loadedAt  = (time: number) => requestCatalog({ ...cacheDepsOf(env, quietLog), now: () => new Date(time) }).load();
  const expiring: RegistrySnapshotV1 = {
    ...snapshot,
    networks: snapshot.networks.map(network => network.chainId !== 1 ? network : {
      ...network,
      priceExceptions: network.priceExceptions.map((exception, index) => index !== 0 ? exception : { ...exception, expiresAt }),
    }),
  };
  const { versionId } = await seedCandidate(db, expiring);
  await activateSeeded(db, versionId);

  const applied = await loadedAt(Date.now());
  t.equal(applied.validUntil, Date.parse(expiresAt), 'a catalog that applies the exception is kept until it expires');
  t.equal(await loadedAt(Date.parse(expiresAt) - 1), applied, 'and until then every request is served it');

  const rebuilt = await loadedAt(Date.parse(expiresAt));
  t.not(rebuilt, applied, 'a request after the expiry is served a catalog built again');
  t.equal(rebuilt.versionId, versionId, 'of the same version');
  t.equal(rebuilt.validUntil, null, 'which no longer applies the exception, and has nothing left to expire');
});

/*
 * An isolate keeps what it read per database binding, so what a request of a
 * hot isolate pays rests on the worker being handed the same binding with
 * every request. The tests above share one binding by construction; this one
 * asks the worker itself, twice.
 */
t.test('the worker serves the next request of an isolate from what the first one read', async t => {
  const db = await freshDatabase();
  const { versionId } = await seedCandidate(db, snapshot);
  await activateSeeded(db, versionId);
  const { kv_registry: kv } = await server.getWorker<Env>().getEnv();

  // a market of no version: refused once the request has read the version, before any chain is asked
  const route = `/market/ethereum-mainnet/0x1111111111111111111111111111111111111111/summary`;
  t.equal((await server.fetch(route)).status, 400, 'the first request reads the version to resolve the market');
  const key = snapshotKey({ id: versionId, checksum: await snapshotChecksum(snapshot.networks) });
  t.not(await kv.get(key), null, 'and caches its bytes for the isolates that have not read it');

  /*
   * The bytes are replaced with something no request may serve. A request
   * that read them would refuse them and write the version back over them.
   */
  await kv.put(key, 'not the version');
  t.equal((await server.fetch(route)).status, 400, 'the next request resolves the market all the same');
  t.equal(await kv.get(key), 'not the version', 'without reading the bytes: its isolate held the version');
});

t.test('one request resolves everything from the version it loaded', async t => {
  const db  = await freshDatabase();
  const env = await environmentOf(db);

  const { versionId } = await seedCandidate(db, snapshot);
  await activateSeeded(db, versionId);

  const request = requestCatalog(cacheDepsOf(env, quietLog));
  t.equal(request.loaded(), null, 'a route that needs no registry loads none');

  const [ loaded, again ] = await Promise.all([ request.load(), request.load() ]);
  t.equal(again, loaded, 'two computations of one response read one catalog');
  t.equal(request.loaded(), loaded, 'which the response headers then name');

  const next = await seedCandidate(db, snapshot, { versionId: randomUUID(), attempt: 2 });
  await activateSeeded(db, next.versionId);
  t.equal(await request.load(), loaded, 'a version activated mid-request does not change what it answers with');
});

/*
 * The consumer path has the same fallback the registry's own reads have: a
 * market route keeps answering from the version D1 last named, and the
 * response says how old that version is.
 */
t.test('a request that cannot reach D1 is served the last version it named', async t => {
  const db  = await freshDatabase();
  const env = await environmentOf(db);

  const { versionId } = await seedCandidate(db, snapshot);
  await activateSeeded(db, versionId);

  /*
   * One binding that stops answering, rather than a second one: an isolate
   * holds what it built per database binding, so replacing the binding would
   * measure a different isolate than the one the outage happens to.
   */
  let reachable = true;
  const flaky = new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if ((property === 'prepare' || property === 'batch') && typeof(value) === 'function') {
        return (...parameters: unknown[]) => {
          if (!reachable) {
            throw new Error(`D1_ERROR: network connection lost`);
          }
          return (value as (...parameters: unknown[]) => unknown).apply(target, parameters);
        };
      }
      return typeof(value) === 'function' ? (value as () => unknown).bind(target) : value;
    },
  }) as D1Database;

  const flakyEnv = { ...env, APP_DB: flaky } as Env;
  const loaded   = await requestCatalog(cacheDepsOf(flakyEnv, quietLog)).load();
  t.equal(loaded.versionId, versionId);

  reachable = false;
  const request = requestCatalog(cacheDepsOf(flakyEnv, quietLog));
  const catalog = await request.load();
  t.equal(catalog.versionId, versionId, 'the version the cache holds answers the request');
  t.type(request.staleFor(), 'number', 'and the request knows the answer is an older one');
  t.equal(catalog, loaded,
    'the catalog this isolate already holds is reused: an outage is when rebuilding it is least affordable');

  const closed = requestCatalog(cacheDepsOf({ ...flakyEnv, REGISTRY_STALE_FALLBACK_MAX_S: '0' } as Env, quietLog));
  await t.rejects(closed.load(), { name: 'RegistryUnavailable' },
    'with no window configured the route fails rather than answering from the cache');
});
