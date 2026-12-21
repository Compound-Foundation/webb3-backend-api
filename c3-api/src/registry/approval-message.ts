import { _TypedDataEncoder } from '@ethersproject/hash';
import { recoverPublicKey } from '@ethersproject/signing-key';
import sha3 from 'js-sha3';

import type { Address, RegistryActivationMessageV1, RegistryActivationV1 } from '../../lib/model/comet-registry.js';

/*
 * The message both administrators of an environment sign before a version
 * is switched on, and what the worker checks of a signature: EIP-712 typed
 * data of one fixed type, signed in Turnkey, each administrator with the key
 * of their own sub-organization (turnkey-reader.ts).
 *
 * The worker hashes with its own constants and never takes the domain or the
 * types from Turnkey or from a request, and it recovers every signature
 * itself: a signature counts when it recovers over the message's digest `D`
 * to an administrator's signer address. `D` is also the approval's id.
 *
 * verifyingContract is the last 20 bytes of keccak256("Compound Comet
 * Registry"); no contract lives there. Every party pins this type: the
 * worker, the admin panel, the monitor and the clients that verify what is
 * served (API.md). A field added later is a new type.
 */
const REGISTRY_ACTIVATION_DOMAIN = {
  name:              'Compound Comet Registry',
  version:           '1',
  chainId:           1,
  verifyingContract: '0x4d0557b3196b8953e5e65b3a627d9effc7160793',
} as const;

const REGISTRY_ACTIVATION_TYPES = {
  RegistryActivation: [
    { name: 'environment',       type: 'string'  },
    { name: 'versionId',         type: 'string'  },
    { name: 'schemaVersion',     type: 'uint32'  },
    { name: 'servedChecksum',    type: 'bytes32' },
    { name: 'previousVersionId', type: 'string'  },
    { name: 'issuedAt',          type: 'uint64'  },
    { name: 'notAfter',          type: 'uint64'  },
  ],
} as const;

// the domain's own type, which a payload for Turnkey lists beside the message's
const EIP712_DOMAIN_TYPE = [
  { name: 'name',              type: 'string'  },
  { name: 'version',           type: 'string'  },
  { name: 'chainId',           type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
] as const;

const PRIMARY_TYPE = 'RegistryActivation';

const MESSAGE_FIELDS = REGISTRY_ACTIVATION_TYPES.RegistryActivation.map(field => field.name);

// a version id as every admin route takes one
const VERSION_ID     = /^[0-9A-Za-z-]{1,64}$/;
const CHECKSUM       = /^0x[0-9a-f]{64}$/;
// an environment's name as wrangler.toml sets it: printable, no spaces
const ENVIRONMENT    = /^[\x21-\x7e]{1,64}$/;
const UINT32_MAX     = 0xffff_ffff;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof(value) === 'object' && value !== null && !Array.isArray(value);
}

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

/*
 * A whole number of the message, as JSON carries it: a number, or the
 * decimal digits of one, as a client that holds it as a bigint writes it.
 * Both hash alike, so both are taken, as the number they are.
 */
function wholeNumber(value: unknown, maximum: number): number | null {
  const number = typeof(value) === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  return typeof(number) === 'number' && Number.isSafeInteger(number) && number >= 0 && number <= maximum ? number : null;
}

/*
 * A message as JSON holds it, or null for anything else: exactly the seven
 * fields, each of its type and form.
 */
function parseMessage(value: unknown): RegistryActivationMessageV1 | null {
  if (!isPlainObject(value) || !hasExactly(value, MESSAGE_FIELDS)) {
    return null;
  }
  const { environment, versionId, servedChecksum, previousVersionId } = value;
  const schemaVersion = wholeNumber(value.schemaVersion, UINT32_MAX);
  const issuedAt      = wholeNumber(value.issuedAt, Number.MAX_SAFE_INTEGER);
  const notAfter      = wholeNumber(value.notAfter, Number.MAX_SAFE_INTEGER);
  if (
    typeof(environment) !== 'string' || !ENVIRONMENT.test(environment)
    || typeof(versionId) !== 'string' || !VERSION_ID.test(versionId)
    || typeof(servedChecksum) !== 'string' || !CHECKSUM.test(servedChecksum)
    || typeof(previousVersionId) !== 'string' || (previousVersionId !== '' && !VERSION_ID.test(previousVersionId))
    || schemaVersion === null || schemaVersion < 1 || issuedAt === null || notAfter === null
  ) {
    return null;
  }
  return { environment, versionId, schemaVersion, servedChecksum, previousVersionId, issuedAt, notAfter };
}

function sameFields(value: unknown, expected: ReadonlyArray<{ name: string, type: string }>): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((field, index) =>
    isPlainObject(field) && hasExactly(field, [ 'name', 'type' ])
      && field.name === expected[index]!.name && field.type === expected[index]!.type);
}

/*
 * The message of a payload Turnkey signed, or null when the payload is not
 * typed data of this type and domain: what an administrator signs is the
 * typed data serialized, with the domain's type listed beside the message's,
 * as viem writes it. The chain id is taken as a number or as its digits,
 * the contract's address in either case: each hashes alike.
 */
function parseTypedData(payload: string): RegistryActivationMessageV1 | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isPlainObject(value) || !hasExactly(value, [ 'types', 'primaryType', 'domain', 'message' ])) {
    return null;
  }
  const { types, primaryType, domain } = value;
  if (
    primaryType !== PRIMARY_TYPE
    || !isPlainObject(types) || !hasExactly(types, [ 'EIP712Domain', PRIMARY_TYPE ])
    || !sameFields(types.EIP712Domain, EIP712_DOMAIN_TYPE)
    || !sameFields(types[PRIMARY_TYPE], REGISTRY_ACTIVATION_TYPES.RegistryActivation)
    || !isPlainObject(domain) || !hasExactly(domain, [ 'name', 'version', 'chainId', 'verifyingContract' ])
    || domain.name !== REGISTRY_ACTIVATION_DOMAIN.name
    || domain.version !== REGISTRY_ACTIVATION_DOMAIN.version
    || wholeNumber(domain.chainId, Number.MAX_SAFE_INTEGER) !== REGISTRY_ACTIVATION_DOMAIN.chainId
    || typeof(domain.verifyingContract) !== 'string'
    || domain.verifyingContract.toLowerCase() !== REGISTRY_ACTIVATION_DOMAIN.verifyingContract
  ) {
    return null;
  }
  return parseMessage(value.message);
}

/*
 * The message as an administrator signs it in Turnkey: the typed data,
 * serialized, with the domain's type beside the message's. The hash route
 * answers the message, and a signing script or the admin panel builds this
 * from it.
 */
function typedDataOf(message: RegistryActivationMessageV1) {
  return {
    types:       { EIP712Domain: EIP712_DOMAIN_TYPE, ...REGISTRY_ACTIVATION_TYPES },
    primaryType: PRIMARY_TYPE,
    domain:      REGISTRY_ACTIVATION_DOMAIN,
    message,
  };
}

// `D`: the EIP-712 digest of a message, `0x` and 64 lowercase hex digits
function messageDigest(message: RegistryActivationMessageV1): string {
  return _TypedDataEncoder.hash(
    REGISTRY_ACTIVATION_DOMAIN,
    { RegistryActivation: [ ...REGISTRY_ACTIVATION_TYPES.RegistryActivation ] },
    message,
  ).toLowerCase();
}

/*
 * The order of secp256k1, and half of it: a signature's `s` above the half
 * has a twin below it, n - s, that recovers to the same address, so a
 * signature is kept in one form only, with the low one.
 */
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_ORDER  = CURVE_ORDER >> 1n;

const HEX_64 = /^[0-9a-f]{64}$/;

// a scalar of a signature, as hex without `0x`, or null outside 1 to n - 1
function scalarOf(hex: string): bigint | null {
  if (!HEX_64.test(hex)) {
    return null;
  }
  const value = BigInt(`0x${hex}`);
  return value > 0n && value < CURVE_ORDER ? value : null;
}

function hex64(value: bigint): string {
  return value.toString(16).padStart(64, '0');
}

/*
 * A signature Turnkey returned, as 65 bytes `r ‖ s ‖ v` with a low `s` and
 * `v` 27 or 28, or null for one that is not a signature. `r` and `s` come as
 * hex, `v` as the recovery id, `00` or `01` (OpenAPI `SignRawPayloadResult`);
 * a `0x` before either, and `v` as 27 or 28, are taken too. A high `s` is
 * made low, and the recovery id flipped with it.
 */
function normalizeSignature(result: { r: unknown, s: unknown, v: unknown }): string | null {
  const strip = (value: unknown): string | null =>
    typeof(value) === 'string' ? value.toLowerCase().replace(/^0x/, '').padStart(64, '0') : null;
  const rHex = strip(result.r);
  const sHex = strip(result.s);
  const r    = rHex === null ? null : scalarOf(rHex);
  let   s    = sHex === null ? null : scalarOf(sHex);
  const v    = typeof(result.v) === 'number' ? result.v
    : typeof(result.v) === 'string' && /^(0x)?[0-9a-f]{1,2}$/i.test(result.v) ? parseInt(result.v.replace(/^0x/i, ''), 16)
    : NaN;
  let recovery = v === 0 || v === 1 ? v : v === 27 || v === 28 ? v - 27 : null;
  if (r === null || s === null || recovery === null) {
    return null;
  }
  if (s > HALF_ORDER) {
    s = CURVE_ORDER - s;
    recovery ^= 1;
  }
  return `0x${hex64(r)}${hex64(s)}${(27 + recovery).toString(16)}`;
}

const SIGNATURE = /^0x[0-9a-f]{130}$/;

/*
 * Whether a stored signature is in the one form it is kept in: 65 bytes as
 * lowercase hex, `r` and `s` from 1 to n - 1, `s` low, and `v` 27 or 28.
 */
function isCanonicalSignature(signature: string): boolean {
  if (!SIGNATURE.test(signature)) {
    return false;
  }
  const r = scalarOf(signature.slice(2, 66));
  const s = scalarOf(signature.slice(66, 130));
  const v = signature.slice(130);
  return r !== null && s !== null && s <= HALF_ORDER && (v === '1b' || v === '1c');
}

/*
 * A signed approval as a record outside D1 holds it, the pointer record in
 * KV: the message and its signatures, each in its one canonical form, or
 * null for anything else. Whose signatures they are, the serve check
 * recovers.
 */
function parseActivation(value: unknown): RegistryActivationV1 | null {
  if (!isPlainObject(value) || !hasExactly(value, [ 'message', 'signatures' ])) {
    return null;
  }
  const message    = parseMessage(value.message);
  const signatures = value.signatures;
  if (
    message === null || !Array.isArray(signatures) || signatures.length === 0
    || !signatures.every(signature => typeof(signature) === 'string' && isCanonicalSignature(signature))
  ) {
    return null;
  }
  return { message, signatures: signatures as string[] };
}

// whether an environment's name can be a message's: printable, without spaces, as wrangler.toml sets them
function isEnvironmentName(name: string): boolean {
  return ENVIRONMENT.test(name);
}

/*
 * The address a canonical signature recovers to over a digest, or null when
 * it recovers to none. Recovery is the expensive part of every check, so the
 * answers are kept per isolate, a bounded number of them: the serve check
 * asks the same two on every new copy of a snapshot.
 */
const recovered = new Map<string, Address | null>();
const RECOVERIES_KEPT = 256;

function recoverSigner(digest: string, signature: string): Address | null {
  if (!isCanonicalSignature(signature) || !HEX_64.test(digest.replace(/^0x/, ''))) {
    return null;
  }
  const key = `${digest}:${signature}`;
  const known = recovered.get(key);
  if (known !== undefined) {
    return known;
  }
  let address: Address | null;
  try {
    // 0x04 ‖ X ‖ Y; the address is the last 20 bytes of the keccak of X ‖ Y
    const publicKey = recoverPublicKey(digest, signature);
    const point     = Uint8Array.from(Buffer.from(publicKey.slice(4), 'hex'));
    address = `0x${sha3.keccak256(point).slice(-40)}`;
  } catch {
    address = null;
  }
  if (recovered.size >= RECOVERIES_KEPT) {
    recovered.delete(recovered.keys().next().value!);
  }
  recovered.set(key, address);
  return address;
}

export type { RegistryActivationMessageV1 };

export {
  REGISTRY_ACTIVATION_DOMAIN,
  REGISTRY_ACTIVATION_TYPES,
  isCanonicalSignature,
  isEnvironmentName,
  messageDigest,
  normalizeSignature,
  parseActivation,
  parseMessage,
  parseTypedData,
  recoverSigner,
  typedDataOf,
};
