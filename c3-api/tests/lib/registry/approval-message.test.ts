import t from 'tap';

import sha3 from 'js-sha3';

import {
  REGISTRY_ACTIVATION_DOMAIN,
  isCanonicalSignature,
  isEnvironmentName,
  messageDigest,
  normalizeSignature,
  parseActivation,
  parseMessage,
  parseTypedData,
  recoverSigner,
  typedDataOf,
} from '../../../src/registry/approval-message.js';
import type { RegistryActivationMessageV1 } from '../../../src/registry/approval-message.js';
import { TEST_SIGNERS, signatureOf } from '../../util/fake-turnkey.js';

/*
 * The vector API.md gives clients: a message, its digest, and the signature
 * of the first test administrator (Hardhat's account #0, a public key),
 * which RFC 6979 makes the same on every run.
 */
const MESSAGE: RegistryActivationMessageV1 = {
  environment:       'production',
  versionId:         '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  schemaVersion:     1,
  servedChecksum:    `0x${'ab'.repeat(32)}`,
  previousVersionId: '',
  issuedAt:          1765843200,
  notAfter:          1765929600,
};
const DIGEST    = '0x38ef5e244cc2238c26e97ed69f8850a0dba935490bce4f98d7c4d828aaa80f7e';
const SIGNATURE = '0xaef8afa443a9dcea89d22da2b53041af1e7363d6f863486b9fa857f76b9e2c00'
  + '75302d52b3bd84f59ddd3a0aa95452feacfc57efc90e08f3c6319eda5fadc99a1b';
const SIGNER    = TEST_SIGNERS[0]!;

const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// EIP-712 by hand, with keccak alone: what a client without an EIP-712 library computes
function handDigest(message: RegistryActivationMessageV1): string {
  const keccak = (bytes: Uint8Array): Uint8Array => Uint8Array.from(sha3.keccak256.array(bytes));
  const text   = (value: string): Uint8Array => keccak(Buffer.from(value, 'utf8'));
  const word   = (value: bigint | number | string): Uint8Array => Buffer.from(BigInt(value).toString(16).padStart(64, '0'), 'hex');
  const domain = keccak(Buffer.concat([
    text('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
    text('Compound Comet Registry'),
    text('1'),
    word(1),
    word('0x4d0557b3196b8953e5e65b3a627d9effc7160793'),
  ]));
  const struct = keccak(Buffer.concat([
    text('RegistryActivation(string environment,string versionId,uint32 schemaVersion,bytes32 servedChecksum,'
      + 'string previousVersionId,uint64 issuedAt,uint64 notAfter)'),
    text(message.environment),
    text(message.versionId),
    word(message.schemaVersion),
    Buffer.from(message.servedChecksum.slice(2), 'hex'),
    text(message.previousVersionId),
    word(message.issuedAt),
    word(message.notAfter),
  ]));
  return `0x${Buffer.from(keccak(Buffer.concat([ Buffer.from([ 0x19, 0x01 ]), domain, struct ]))).toString('hex')}`;
}

t.test('a message hashes to the digest of its vector, as EIP-712 by hand computes it', async t => {
  t.equal(REGISTRY_ACTIVATION_DOMAIN.verifyingContract, `0x${sha3.keccak256('Compound Comet Registry').slice(-40)}`,
    'the verifying contract is the last 20 bytes of the keccak of the domain\'s name');
  t.equal(messageDigest(MESSAGE), DIGEST, 'the digest of the vector');
  t.equal(handDigest(MESSAGE), DIGEST, 'which EIP-712 by hand gives too');
  t.equal(signatureOf(SIGNER, MESSAGE).signature, SIGNATURE, 'the signature of the vector');
  t.equal(recoverSigner(DIGEST, SIGNATURE), SIGNER.address, 'which recovers to the administrator\'s address');

  // every field is signed: a message that differs in one has a digest of its own
  const changed: Array<Partial<RegistryActivationMessageV1>> = [
    { environment: 'local' },
    { versionId: '7c9e6679-7425-40de-944b-e07fc1f90ae8' },
    { schemaVersion: 2 },
    { servedChecksum: `0x${'ab'.repeat(31)}ac` },
    { previousVersionId: '0b8f2a4e-1c3d-4e5f-8a9b-0c1d2e3f4a5b' },
    { issuedAt: MESSAGE.issuedAt + 1 },
    { notAfter: MESSAGE.notAfter + 1 },
  ];
  for (const change of changed) {
    const other = { ...MESSAGE, ...change };
    t.not(messageDigest(other), DIGEST, `${Object.keys(change)[0]} is signed`);
    t.equal(messageDigest(other), handDigest(other), `and hashed as by hand`);
  }
  t.not(recoverSigner(messageDigest({ ...MESSAGE, environment: 'local' }), SIGNATURE), SIGNER.address,
    'so a signature for one environment recovers to nobody\'s address in another');
});

t.test('a signature is kept in one form: 65 bytes, a low s, and v 27 or 28', async t => {
  const r = SIGNATURE.slice(2, 66);
  const s = SIGNATURE.slice(66, 130);
  t.equal(SIGNATURE.slice(130), '1b', 'the vector\'s recovery id is 0');

  // as Turnkey returns one: r and s as hex without 0x, v as the recovery id
  t.equal(normalizeSignature({ r, s, v: '00' }), SIGNATURE, 'Turnkey\'s form');
  t.equal(normalizeSignature({ r: `0x${r.toUpperCase()}`, s: `0x${s}`, v: '0x00' }), SIGNATURE, 'with 0x, in either case');
  t.equal(normalizeSignature({ r, s, v: 27 }), SIGNATURE, 'with v as 27');
  t.equal(normalizeSignature({ r, s, v: 0 }), SIGNATURE, 'with v as a number');
  t.equal(normalizeSignature({ r, s, v: '1b' }), SIGNATURE, 'with v as 27 in hex');

  const high = (CURVE_ORDER - BigInt(`0x${s}`)).toString(16).padStart(64, '0');
  t.equal(normalizeSignature({ r, s: high, v: '01' }), SIGNATURE, 'a high s is made low, its recovery id flipped');
  t.equal(recoverSigner(DIGEST, `0x${r}${high}1c`), null, 'and the high twin is not taken as it is');
  t.notOk(isCanonicalSignature(`0x${r}${high}1c`), 'not being in the one form');

  const short = { r: r.replace(/^0+/, ''), s, v: '00' };
  t.equal(normalizeSignature(short), SIGNATURE, 'a scalar written without its leading zeros is padded');

  const refused: Array<[ string, { r: unknown, s: unknown, v: unknown } ]> = [
    [ 'r of 0',            { r: '0'.repeat(64), s, v: '00' } ],
    [ 's of 0',            { r, s: '0'.repeat(64), v: '00' } ],
    [ 's of the order',    { r, s: CURVE_ORDER.toString(16), v: '00' } ],
    [ 'v of 2',            { r, s, v: '02' } ],
    [ 'v of 29',           { r, s, v: 29 } ],
    [ 'v not hex',         { r, s, v: 'zz' } ],
    [ 'r not a string',    { r: 1, s, v: '00' } ],
    [ 'r longer than 32 bytes', { r: `1${r}`, s, v: '00' } ],
    [ 'r not hex',         { r: `g${r.slice(1)}`, s, v: '00' } ],
  ];
  for (const [ name, result ] of refused) {
    t.equal(normalizeSignature(result), null, `${name} is no signature`);
  }

  t.ok(isCanonicalSignature(SIGNATURE), 'the vector is in the one form');
  t.notOk(isCanonicalSignature(SIGNATURE.toUpperCase().replace(/^0X/, '0x')), 'uppercase hex is not');
  t.notOk(isCanonicalSignature(`${SIGNATURE.slice(0, 130)}1d`), 'nor a v of 29');
  t.notOk(isCanonicalSignature(`${SIGNATURE.slice(0, 130)}01`), 'nor a v of 1');
  t.notOk(isCanonicalSignature(SIGNATURE.slice(0, 128)), 'nor 64 bytes');
  t.equal(recoverSigner('0x1234', SIGNATURE), null, 'and nothing recovers over what is no digest');
});

t.test('a message is exactly its seven fields, each of its type and form', async t => {
  t.same(parseMessage(MESSAGE), MESSAGE, 'the vector');
  t.same(parseMessage({ ...MESSAGE, schemaVersion: '1', issuedAt: String(MESSAGE.issuedAt), notAfter: String(MESSAGE.notAfter) }), MESSAGE,
    'its numbers as their decimal digits too, as a client that holds them as bigints writes them');
  t.same(parseMessage({ ...MESSAGE, previousVersionId: 'v-1' }), { ...MESSAGE, previousVersionId: 'v-1' }, 'naming a version before it');

  const missing = Object.fromEntries(Object.entries(MESSAGE).filter(([ name ]) => name !== 'notAfter'));
  const refused: Array<[ string, unknown ]> = [
    [ 'a field more',               { ...MESSAGE, extra: 1 } ],
    [ 'a field less',               missing ],
    [ 'an array',                   [ MESSAGE ] ],
    [ 'schemaVersion 0',            { ...MESSAGE, schemaVersion: 0 } ],
    [ 'schemaVersion past uint32',  { ...MESSAGE, schemaVersion: 2 ** 32 } ],
    [ 'a fraction',                 { ...MESSAGE, issuedAt: 1.5 } ],
    [ 'a negative number',          { ...MESSAGE, notAfter: -1 } ],
    [ 'a number past 2^53',         { ...MESSAGE, notAfter: 2 ** 53 } ],
    [ 'digits with a leading zero', { ...MESSAGE, issuedAt: '01765843200' } ],
    [ 'a checksum in uppercase',    { ...MESSAGE, servedChecksum: MESSAGE.servedChecksum.toUpperCase().replace(/^0X/, '0x') } ],
    [ 'a checksum without 0x',      { ...MESSAGE, servedChecksum: 'ab'.repeat(32) } ],
    [ 'a version id with a slash',  { ...MESSAGE, versionId: 'a/b' } ],
    [ 'an empty version id',        { ...MESSAGE, versionId: '' } ],
    [ 'an environment with a space', { ...MESSAGE, environment: 'pro duction' } ],
    [ 'an empty environment',       { ...MESSAGE, environment: '' } ],
  ];
  for (const [ name, value ] of refused) {
    t.equal(parseMessage(value), null, `${name} is refused`);
  }
  t.ok(isEnvironmentName('production'), 'an environment named as wrangler.toml names one');
  t.notOk(isEnvironmentName('a b'), 'and not with a space');
});

t.test('what Turnkey signed counts only as typed data of this type and domain', async t => {
  const typed = typedDataOf(MESSAGE);
  t.same(parseTypedData(JSON.stringify(typed)), MESSAGE, 'the typed data the hash route answers, serialized');
  t.same(parseTypedData(JSON.stringify({ ...typed, domain: { ...typed.domain, chainId: '1',
    verifyingContract: '0x4D0557b3196B8953E5e65B3a627d9eFFc7160793' } })), MESSAGE,
  'with the chain id as its digits and the contract\'s address in either case, which hash alike');

  const domain = typed.domain;
  const refused: Array<[ string, string ]> = [
    [ 'no JSON',                 '{' ],
    [ 'another primary type',    JSON.stringify({ ...typed, primaryType: 'Mail' }) ],
    [ 'another domain name',     JSON.stringify({ ...typed, domain: { ...domain, name: 'Registry' } }) ],
    [ 'another domain version',  JSON.stringify({ ...typed, domain: { ...domain, version: '2' } }) ],
    [ 'another chain',           JSON.stringify({ ...typed, domain: { ...domain, chainId: 10 } }) ],
    [ 'another contract',        JSON.stringify({ ...typed, domain: { ...domain, verifyingContract: `0x${'00'.repeat(20)}` } }) ],
    [ 'a domain field more',     JSON.stringify({ ...typed, domain: { ...domain, salt: `0x${'00'.repeat(32)}` } }) ],
    [ 'a type field more',       JSON.stringify({ ...typed, types: { ...typed.types,
      RegistryActivation: [ ...typed.types.RegistryActivation, { name: 'extra', type: 'string' } ] } }) ],
    [ 'the fields reordered',    JSON.stringify({ ...typed, types: { ...typed.types,
      RegistryActivation: [ ...typed.types.RegistryActivation ].reverse() } }) ],
    [ 'a type more',             JSON.stringify({ ...typed, types: { ...typed.types, Other: [] } }) ],
    [ 'a member more',           JSON.stringify({ ...typed, extra: 1 }) ],
    [ 'a message it refuses',    JSON.stringify({ ...typed, message: { ...MESSAGE, schemaVersion: 0 } }) ],
  ];
  for (const [ name, payload ] of refused) {
    t.equal(parseTypedData(payload), null, `${name} does not count`);
  }
});

t.test('a signed approval outside D1 is its message and its signatures, each in its one form', async t => {
  t.same(parseActivation({ message: MESSAGE, signatures: [ SIGNATURE ] }), { message: MESSAGE, signatures: [ SIGNATURE ] }, 'as served');
  const refused: Array<[ string, unknown ]> = [
    [ 'no signatures',             { message: MESSAGE, signatures: [] } ],
    [ 'a signature not canonical', { message: MESSAGE, signatures: [ `${SIGNATURE.slice(0, 130)}01` ] } ],
    [ 'a signature not a string',  { message: MESSAGE, signatures: [ 1 ] } ],
    [ 'a message it refuses',      { message: { ...MESSAGE, versionId: '' }, signatures: [ SIGNATURE ] } ],
    [ 'a member more',             { message: MESSAGE, signatures: [ SIGNATURE ], signers: [] } ],
    [ 'null',                      null ],
  ];
  for (const [ name, value ] of refused) {
    t.equal(parseActivation(value), null, `${name} is refused`);
  }
});
