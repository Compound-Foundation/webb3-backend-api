import t from 'tap';

import { JcsError, jcs } from '../../lib/jcs.js';

/*
 * RFC 8785's own examples: what a client in another language reproduces when
 * it checks a served checksum (served-form.ts, API.md).
 */
t.test('the examples of RFC 8785 are written as the RFC writes them', async t => {
  // section 3.2.2: numbers, a string with escapes, and literals; the string by its code units: € $ U+000F LF A ' B " \ \ " /
  const parsed = {
    numbers:  [ 333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001 ],
    string:   String.fromCharCode(0x20ac, 0x24, 0x0f, 0x0a, 0x41, 0x27, 0x42, 0x22, 0x5c, 0x5c, 0x22, 0x2f),
    literals: [ null, true, false ],
  };
  t.equal(jcs(parsed),
    String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`,
    'its members sorted, its numbers shortest, its string escaped only where JSON must');

  // section 3.2.3: names sorted by their UTF-16 code units, an emoji's high surrogate before U+FB33
  const names = JSON.parse(String.raw`{
    "€": "Euro Sign",
    "\r": "Carriage Return",
    "דּ": "Hebrew Letter Dalet With Dagesh",
    "1": "One",
    "😀": "Emoji: Grinning Face",
    "\u0080": "Control",
    "ö": "Latin Small Letter O With Diaeresis"
  }`);
  t.equal(jcs(names), '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis",'
    + '"€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}', 'and written as it writes them');

  // appendix B: numbers by their IEEE 754 bits
  const numbers: Array<[ string, string ]> = [
    [ '0000000000000000', '0' ],
    [ '8000000000000000', '0' ],
    [ '0000000000000001', '5e-324' ],
    [ '8000000000000001', '-5e-324' ],
    [ '7fefffffffffffff', '1.7976931348623157e+308' ],
    [ 'ffefffffffffffff', '-1.7976931348623157e+308' ],
    [ '4340000000000000', '9007199254740992' ],
    [ 'c340000000000000', '-9007199254740992' ],
    [ '4430000000000000', '295147905179352830000' ],
    [ '44b52d02c7e14af5', '9.999999999999997e+22' ],
    [ '44b52d02c7e14af6', '1e+23' ],
    [ '44b52d02c7e14af7', '1.0000000000000001e+23' ],
    [ '444b1ae4d6e2ef4e', '999999999999999700000' ],
    [ '444b1ae4d6e2ef4f', '999999999999999900000' ],
    [ '444b1ae4d6e2ef50', '1e+21' ],
    [ '3eb0c6f7a0b5ed8c', '9.999999999999997e-7' ],
    [ '3eb0c6f7a0b5ed8d', '0.000001' ],
    [ '41b3de4355555553', '333333333.3333332' ],
    [ '41b3de4355555554', '333333333.33333325' ],
    [ '41b3de4355555555', '333333333.3333333' ],
    [ '41b3de4355555556', '333333333.3333334' ],
    [ '41b3de4355555557', '333333333.33333343' ],
    [ 'becbf647612f3696', '-0.0000033333333333333333' ],
    [ '43143ff3c1cb0959', '1424953923781206.2' ],
  ];
  for (const [ bits, written ] of numbers) {
    const number = Buffer.from(bits, 'hex').readDoubleBE(0);
    t.equal(jcs(number), written, `${bits} is ${written}`);
  }
});

t.test('only JSON data has a form: anything else is refused, not written as something else', async t => {
  const refused: Array<[ string, unknown ]> = [
    [ 'NaN',                    NaN ],
    [ 'Infinity',               Infinity ],
    [ 'undefined',              undefined ],
    [ 'a bigint',               1n ],
    [ 'a function',             () => 1 ],
    [ 'a symbol',               Symbol('s') ],
    [ 'a Date',                 new Date(0) ],
    [ 'a Map',                  new Map() ],
    [ 'a lone high surrogate',  'a\ud83db' ],
    [ 'a lone low surrogate',   '\ude00' ],
    [ 'a name with one',        { '\ud83d': 1 } ],
    [ 'an undefined member',    { a: undefined } ],
    [ 'an undefined element',   [ 1, undefined ] ],
    [ 'an array with a hole',   [ 1, , 2 ] ],
  ];
  for (const [ name, value ] of refused) {
    t.throws(() => jcs(value), JcsError, `${name} is refused`);
  }
  t.equal(jcs(Object.assign(Object.create(null), { b: 1, a: [ {} ] })), '{"a":[{}],"b":1}', 'an object without a prototype is a JSON object');
});
