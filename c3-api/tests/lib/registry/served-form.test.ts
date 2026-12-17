import t from 'tap';
import { readFileSync } from 'node:fs';

import type { NetworkV1 } from '../../../lib/model/comet-registry.js';
import { servedChecksum } from '../../../src/registry/served-form.js';

/*
 * The checksum a signed message names, of the frozen fixture's networks
 * (registry-snapshot-v1.json): the vector API.md gives a client that checks
 * what it is served. A change of it is a change of what every version's
 * signatures cover, which takes a new projection under a new number.
 */
const FIXTURE  = JSON.parse(readFileSync('./tests/fixtures/registry/registry-snapshot-v1.json', 'utf8')) as { networks: NetworkV1[] };
const CHECKSUM = '748b4d56e58efd6f44f94587c0d0ea9e63355b06faebb386a42f5eee7b3c2ba9';

function networks(): NetworkV1[] {
  return structuredClone(FIXTURE.networks);
}

t.test('the served form of the fixture has the checksum of its vector', async t => {
  t.equal(await servedChecksum(networks()), CHECKSUM);
});

t.test('what the projection does not list is not signed', async t => {
  const grown = networks() as unknown as Array<Record<string, unknown> & { markets: Array<Record<string, unknown>> }>;
  grown[0]!.addedLater = 'a field the responses gain later';
  grown[0]!.markets[0]!.addedLater = { nested: true };
  t.equal(await servedChecksum(grown as unknown as NetworkV1[]), CHECKSUM, 'a field the responses gain later');

  const renumbered = networks();
  renumbered[0]!.markets[0]!.id = '00000000-0000-4000-8000-000000000000';
  t.equal(await servedChecksum(renumbered), CHECKSUM, 'the id of a market, which every import makes anew');

  const reordered = networks().map(network => Object.fromEntries(Object.entries(network).reverse()) as unknown as NetworkV1);
  t.equal(await servedChecksum(reordered), CHECKSUM, 'the order of an object\'s members');
});

t.test('what is not served is not signed, and what is served is', async t => {
  const disabled = networks();
  const [ first, ...rest ] = disabled[0]!.markets;
  first!.status = 'disabled';
  const removed = networks();
  removed[0]!.markets = removed[0]!.markets.slice(1);
  t.equal(await servedChecksum(disabled), await servedChecksum(removed), 'a disabled market counts as none');
  t.not(await servedChecksum(disabled), CHECKSUM, 'which changes the checksum');
  t.ok(rest.length > 0, 'the network serving other markets still');

  const dark = networks();
  for (const market of dark[1]!.markets) {
    market.status = 'disabled';
  }
  t.equal(await servedChecksum(dark), await servedChecksum(networks().filter((_, index) => index !== 1)),
    'a network that serves no market counts as none');

  const changes: Array<[ string, (networks: NetworkV1[]) => void ]> = [
    [ 'a network\'s name',          networks => { networks[0]!.displayName = 'Another'; } ],
    [ 'a market\'s status',         networks => { networks[0]!.markets[0]!.status = 'deprecated'; } ],
    [ 'a collateral\'s price feed', networks => { networks[0]!.markets[0]!.collateralAssets[0]!.priceFeed.address = `0x${'11'.repeat(20)}`; } ],
    [ 'a capability',               networks => {
      const capabilities = networks[0]!.markets[0]!.capabilities;
      capabilities.rewards = !capabilities.rewards;
    } ],
    [ 'the order of the markets',   networks => { networks[0]!.markets.reverse(); } ],
  ];
  for (const [ name, change ] of changes) {
    const changed = networks();
    change(changed);
    t.not(await servedChecksum(changed), CHECKSUM, `${name} is signed`);
  }
});
