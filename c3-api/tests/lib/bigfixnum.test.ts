import t from 'tap';

import { BigNumber, formatFixed } from '../../lib/bignumber.js';
import { BigFixnum } from '../../lib/bigfixnum.js';

/*
 * A BigFixnum is written as ethers writes a fixed-point number (formatFixed),
 * which takes at most 256 decimals. A product of scales can pass them, as a
 * price the registry states at up to 255 decimals does once converted to USD
 * (market-latest-summary.test.ts), and is written the same way.
 */
t.test('a value at more than 256 decimals is written as ethers writes the same number at 256', async t => {
  t.throws(() => formatFixed(1, 257), 'ethers refuses 257 decimals');
  for (const value of [ '0', '7', '-7', '51223692', '-120', `1${'0'.repeat(300)}` ]) {
    const written = formatFixed(value, 256);
    t.equal(BigFixnum.from({ decimals: 257, value: BigNumber.from(value).mul(10) }).toString(), written, `${value} at 257`);
    t.equal(BigFixnum.from({ decimals: 300, value: BigNumber.from(value).mul(BigNumber.from(10).pow(44)) }).toString(), written, `${value} at 300`);
  }
  t.equal(BigFixnum.from({ decimals: 257, value: 1 }).toString(), `0.${'0'.repeat(256)}1`, 'a digit past 256 is written too');
  t.equal(BigFixnum.from({ decimals: 257, value: -15 }).toString(), `-0.${'0'.repeat(255)}15`, 'with its sign');
});
