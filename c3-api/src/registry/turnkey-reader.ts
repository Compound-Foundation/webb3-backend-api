import type { Address } from '../../lib/model/comet-registry.js';

import { messageDigest, normalizeSignature, parseTypedData, recoverSigner } from './approval-message.js';
import type { RegistryActivationMessageV1 } from './approval-message.js';
import type { ApprovalSigner, TurnkeyKey } from './config.js';

/*
 * Where the worker finds the administrators' signatures: each signs in their
 * own Turnkey sub-organization, and the activity Turnkey records for it holds
 * the whole message beside the signature. The worker reads those activities
 * with an API key of the parent organization, which only reads: Turnkey
 * answers a query of any authenticated user of the organization, and the
 * key's user has no policy that lets it submit anything.
 *
 * Turnkey's answer only carries signatures. The worker recovers each one
 * itself, and the signer's address and sub-organization come from its own
 * configuration, so a wrong answer can leave a signature out, which delays an
 * activation, but cannot make one count.
 */
const TURNKEY_API = 'https://api.turnkey.com';
const LIST_ACTIVITIES = '/public/v1/query/list_activities';

const SIGN_RAW_PAYLOAD = 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2';
const COMPLETED        = 'ACTIVITY_STATUS_COMPLETED';

// a page of activities, the most Turnkey answers at once, and the most pages read back for one administrator
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

// how long one read of every administrator may take, pages and the wait after a refusal for the rate included
const READ_TIMEOUT_MS = 10_000;

/*
 * Turnkey's rate is one request a second on its lower plans, shared by the
 * parent organization and its sub-organizations, the administrators' own
 * signing included. The worker reads one administrator after the other, and
 * after a 429 waits a second and asks once more.
 */
const RATE_RETRY_MS = 1_000;

// how far the clocks of the worker that built a message and of Turnkey may be apart
const CLOCK_SKEW_SECONDS = 300;

// how long the version listing reuses a read
const CACHE_MS = 30_000;

/*
 * A signature that counts: an administrator of the list signed this message
 * in their own sub-organization, and it recovers to their address over `D`.
 */
type Signing = {
  signer:     Address,
  digest:     string,
  message:    RegistryActivationMessageV1,
  // 65 bytes, low s, v 27 or 28 (normalizeSignature)
  signature:  string,
  activityId: string,
  // when Turnkey recorded it, in Unix seconds
  createdAt:  number,
};

// one message and the signatures of it that count, at most one per administrator, ordered by their addresses
type SignedMessage = {
  digest:     string,
  message:    RegistryActivationMessageV1,
  signatures: Array<{ signer: Address, signature: string, turnkeyActivityId: string }>,
};

/*
 * Turnkey could not be read: it did not answer within the time, or answered
 * with anything but an answer. The router answers it with 503, as it answers
 * every service the registry depends on that did not; the reason says which,
 * for the log, and never holds an answer's body.
 */
class TurnkeyUnavailable extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options);
    this.name = 'TurnkeyUnavailable';
  }
}

function isTurnkeyUnavailable(error: unknown): error is TurnkeyUnavailable {
  return error instanceof TurnkeyUnavailable;
}

type TurnkeyFetch = (request: Request) => Promise<Response>;

type ReaderDeps = {
  key:        TurnkeyKey,
  signers:    ApprovalSigner[],
  ttlSeconds: number,
  debug:      { warn: (...parameters: unknown[]) => unknown },
  now?:       () => number,
  // the runtime's own fetch unless a test brings one
  fetch?:     TurnkeyFetch,
};

/*
 * P-256, for the key the worker stamps its requests with: the field prime
 * and the curve's b, to recover the point's y from its compressed form.
 */
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let power  = base % modulus;
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) {
      result = result * power % modulus;
    }
    power = power * power % modulus;
  }
  return result;
}

function bytesOf(value: bigint): Uint8Array {
  return Uint8Array.from(Buffer.from(value.toString(16).padStart(64, '0'), 'hex'));
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/*
 * The private key as WebCrypto takes it, a JWK with the public point beside
 * the private scalar, its y recovered from the compressed form. It is
 * imported once per isolate, and cannot be exported again.
 */
const imported = new Map<string, Promise<CryptoKey>>();

function signingKeyOf(key: TurnkeyKey): Promise<CryptoKey> {
  const known = imported.get(key.publicKey);
  if (known !== undefined) {
    return known;
  }
  const x   = BigInt(`0x${key.publicKey.slice(2)}`);
  const rhs = ((x * x * x - 3n * x + P256_B) % P256_P + P256_P) % P256_P;
  let   y   = modPow(rhs, (P256_P + 1n) / 4n, P256_P);
  const odd = key.publicKey.startsWith('03');
  if (y * y % P256_P !== rhs) {
    return Promise.reject(new TurnkeyUnavailable(`the worker's Turnkey public key is not a point of P-256`));
  }
  if ((y & 1n) === 1n !== odd) {
    y = P256_P - y;
  }
  const pending = crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x:   base64url(bytesOf(x)),
      y:   base64url(bytesOf(y)),
      d:   base64url(Uint8Array.from(Buffer.from(key.privateKey, 'hex'))),
      ext: false,
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    [ 'sign' ],
  ) as Promise<CryptoKey>;
  // a key WebCrypto refused is not kept, so a corrected secret is taken without a new isolate
  pending.catch(() => imported.delete(key.publicKey));
  imported.set(key.publicKey, pending);
  return pending;
}

// an ASN.1 INTEGER of a big-endian unsigned value, as DER writes one: no leading zero byte but before a high bit
function derInteger(bytes: Uint8Array): number[] {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start++;
  }
  const value = Array.from(bytes.subarray(start));
  const body  = (value[0]! & 0x80) === 0 ? value : [ 0, ...value ];
  return [ 0x02, body.length, ...body ];
}

/*
 * The X-Stamp of a request body, as Turnkey documents it for API keys: the
 * ECDSA signature with SHA-256 of the exact body, in DER and hex, with the
 * compressed public key and the scheme, as base64url JSON.
 */
async function stampOf(key: TurnkeyKey, body: string): Promise<string> {
  const signed   = new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    await signingKeyOf(key),
    new TextEncoder().encode(body),
  ));
  const integers = [ ...derInteger(signed.subarray(0, 32)), ...derInteger(signed.subarray(32, 64)) ];
  const der      = Uint8Array.from([ 0x30, integers.length, ...integers ]);
  const stamp    = {
    publicKey: key.publicKey,
    scheme:    'SIGNATURE_SCHEME_TK_API_P256',
    signature: Buffer.from(der).toString('hex'),
  };
  return base64url(new TextEncoder().encode(JSON.stringify(stamp)));
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

type ActivityPage = { activities: unknown[] };

/*
 * One page of an administrator's completed signing activities, newest first:
 * those before `before`, an activity's id, when it is given.
 */
async function pageOf(
  deps: ReaderDeps,
  signer: ApprovalSigner,
  before: string | undefined,
  deadline: AbortSignal,
): Promise<ActivityPage> {
  const body = JSON.stringify({
    organizationId:    signer.subOrganizationId,
    filterByType:      [ SIGN_RAW_PAYLOAD ],
    filterByStatus:    [ COMPLETED ],
    paginationOptions: { limit: String(PAGE_SIZE), ...(before === undefined ? {} : { before }) },
  });
  /*
   * The runtime's fetch, looked up when it is needed, so a test that stands
   * in for it is the one asked, and given a Request, as the notifier's is.
   */
  const send = deps.fetch ?? ((request: Request) => fetch(request) as Promise<Response>);
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await send(new Request(`${TURNKEY_API}${LIST_ACTIVITIES}`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'X-Stamp': await stampOf(deps.key, body) },
        body,
        signal:  deadline,
      }));
    } catch (error) {
      throw new TurnkeyUnavailable(
        deadline.aborted ? `Turnkey did not answer within ${READ_TIMEOUT_MS / 1000} seconds` : `the request to Turnkey failed`,
        { cause: error },
      );
    }
    if (response.status === 429 && attempt === 1) {
      await response.body?.cancel().catch(() => undefined);
      try {
        await wait(RATE_RETRY_MS, deadline);
      } catch (error) {
        throw new TurnkeyUnavailable(`Turnkey did not answer within ${READ_TIMEOUT_MS / 1000} seconds`, { cause: error });
      }
      continue;
    }
    if (!response.ok) {
      // the status alone: an error's body is Turnkey's to word, and the log is ours
      await response.body?.cancel().catch(() => undefined);
      throw new TurnkeyUnavailable(`Turnkey answered ${response.status} to the activities of ${signer.subOrganizationId}`);
    }
    let page: unknown;
    try {
      page = await response.json();
    } catch (error) {
      throw new TurnkeyUnavailable(`Turnkey answered the activities of ${signer.subOrganizationId} with something that is not JSON`, { cause: error });
    }
    const activities = typeof(page) === 'object' && page !== null ? (page as { activities?: unknown }).activities : undefined;
    if (!Array.isArray(activities)) {
      throw new TurnkeyUnavailable(`Turnkey answered the activities of ${signer.subOrganizationId} without a list of them`);
    }
    return { activities };
  }
}

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields | null {
  return typeof(value) === 'object' && value !== null && !Array.isArray(value) ? value as Fields : null;
}

// Turnkey writes an instant as { seconds, nanos }, each a string of digits
function secondsOf(value: unknown): number | null {
  const seconds = fieldsOf(value)?.seconds;
  return typeof(seconds) === 'string' && /^[0-9]{1,15}$/.test(seconds) ? Number(seconds) : null;
}

/*
 * The signature an activity holds, if it counts: a completed signing in the
 * administrator's own sub-organization, with their address, of typed data of
 * the approval type, whose signature recovers to that address over the
 * message's `D`. Anything else is the reason it does not count.
 */
function signingOf(activity: Fields, signer: ApprovalSigner): Signing | string {
  if (activity.type !== SIGN_RAW_PAYLOAD || activity.status !== COMPLETED) {
    return `not a completed signing`;
  }
  if (activity.organizationId !== signer.subOrganizationId) {
    return `not of the administrator's sub-organization`;
  }
  const intent = fieldsOf(fieldsOf(activity.intent)?.signRawPayloadIntentV2);
  const result = fieldsOf(fieldsOf(activity.result)?.signRawPayloadResult);
  if (intent === null || result === null) {
    return `no intent or result of a signing`;
  }
  if (typeof(intent.signWith) !== 'string' || intent.signWith.toLowerCase() !== signer.address) {
    return `signed with another key than the administrator's`;
  }
  if (intent.encoding !== 'PAYLOAD_ENCODING_EIP712' || intent.hashFunction !== 'HASH_FUNCTION_NO_OP') {
    return `not EIP-712 typed data`;
  }
  const message = typeof(intent.payload) === 'string' ? parseTypedData(intent.payload) : null;
  if (message === null) {
    return `not a registry activation message`;
  }
  const signature = normalizeSignature({ r: result.r, s: result.s, v: result.v });
  if (signature === null) {
    return `its result is not a signature`;
  }
  const digest = messageDigest(message);
  if (recoverSigner(digest, signature) !== signer.address) {
    return `its signature does not recover to the administrator's address`;
  }
  const createdAt = secondsOf(activity.createdAt);
  if (typeof(activity.id) !== 'string' || createdAt === null) {
    return `no id or instant`;
  }
  return { signer: signer.address, digest, message, signature, activityId: activity.id, createdAt };
}

/*
 * The activities whose skip this isolate has logged, a bounded number of
 * them: the listing reads the same ones every half minute.
 */
const reportedSkips = new Set<string>();
const SKIPS_KEPT    = 256;

function reportSkip(deps: ReaderDeps, signer: ApprovalSigner, activityId: string, reason: string): void {
  if (reportedSkips.has(activityId)) {
    return;
  }
  if (reportedSkips.size >= SKIPS_KEPT) {
    reportedSkips.delete(reportedSkips.values().next().value!);
  }
  reportedSkips.add(activityId);
  // an administrator signs nothing else with this key, so a signing that does not count is worth a look
  deps.debug.warn(`registry approval signature skipped`, { subOrganizationId: signer.subOrganizationId, activityId, reason });
}

/*
 * The signatures of one administrator that can still count: those made since
 * a message in force could have been issued. A message is in force for at
 * most the TTL after it was issued, and Turnkey's clock may be a few minutes
 * from the worker's, so anything older cannot count, and the pages stop
 * there. Pages also stop at one that is not full, at one that repeats an
 * activity, which would be paging that went another way than it should, and
 * after MAX_PAGES, with a warning: a signature left out delays an activation,
 * it never lets one through.
 */
async function signingsOf(deps: ReaderDeps, signer: ApprovalSigner, deadline: AbortSignal): Promise<Signing[]> {
  const since    = Math.floor((deps.now?.() ?? Date.now()) / 1000) - deps.ttlSeconds - CLOCK_SKEW_SECONDS;
  const signings: Signing[] = [];
  const seen     = new Set<string>();
  let before: string | undefined;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const { activities } = await pageOf(deps, signer, before, deadline);
    let older = false;
    for (const activity of activities) {
      const fields = fieldsOf(activity);
      const id     = fields?.id;
      if (fields === null || typeof(id) !== 'string' || seen.has(id)) {
        deps.debug.warn(`registry approval signatures: Turnkey paged unexpectedly`, { subOrganizationId: signer.subOrganizationId });
        return signings;
      }
      seen.add(id);
      before = id;
      const createdAt = secondsOf(fields.createdAt);
      if (createdAt !== null && createdAt < since) {
        older = true;
        continue;
      }
      const signing = signingOf(fields, signer);
      if (typeof(signing) === 'string') {
        reportSkip(deps, signer, id, signing);
        continue;
      }
      signings.push(signing);
    }
    if (older || activities.length < PAGE_SIZE) {
      return signings;
    }
  }
  deps.debug.warn(`registry approval signatures: read ${MAX_PAGES} pages without reaching the oldest that can count`, {
    subOrganizationId: signer.subOrganizationId,
  });
  return signings;
}

/*
 * Every message an administrator of the list signed that can still count,
 * with the signatures of it: one per administrator, whichever of their
 * activities holds it, ordered by their addresses.
 */
function messagesOf(signings: Signing[]): SignedMessage[] {
  const messages = new Map<string, SignedMessage>();
  for (const signing of signings) {
    const message = messages.get(signing.digest) ?? { digest: signing.digest, message: signing.message, signatures: [] };
    if (!message.signatures.some(signature => signature.signer === signing.signer)) {
      message.signatures.push({ signer: signing.signer, signature: signing.signature, turnkeyActivityId: signing.activityId });
    }
    messages.set(signing.digest, message);
  }
  return [ ...messages.values() ].map(message => ({
    ...message,
    signatures: message.signatures.sort((left, right) => left.signer < right.signer ? -1 : 1),
  }));
}

/*
 * The signed messages of the administrators of the list, read fresh: one
 * administrator after the other, within one deadline, any failure of either
 * read making the whole read unavailable.
 */
async function readSignedMessages(deps: ReaderDeps): Promise<SignedMessage[]> {
  const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
  const signings: Signing[] = [];
  for (const signer of deps.signers) {
    signings.push(...await signingsOf(deps, signer, deadline));
  }
  return messagesOf(signings);
}

/*
 * The same, as the version listing reads it: a read of the same list, with
 * the same key, made within CACHE_MS is reused, in this isolate, so a console
 * that polls the listing spends little of the rate the administrators' own
 * signing shares. A read that failed is not kept.
 */
type CachedRead = { key: string, at: number, messages: Promise<SignedMessage[]> };

// per registry, by its database binding, as the snapshot cache keeps its versions
const lastReads = new WeakMap<object, CachedRead>();

function cachedSignedMessages(deps: ReaderDeps, registry: object): Promise<SignedMessage[]> {
  const now  = deps.now?.() ?? Date.now();
  const key  = JSON.stringify([ deps.key.publicKey, deps.signers, deps.ttlSeconds ]);
  const last = lastReads.get(registry);
  if (last !== undefined && last.key === key && now - last.at < CACHE_MS) {
    return last.messages;
  }
  const read: CachedRead = { key, at: now, messages: readSignedMessages(deps) };
  read.messages.catch(() => {
    if (lastReads.get(registry) === read) {
      lastReads.delete(registry);
    }
  });
  lastReads.set(registry, read);
  return read.messages;
}

export type { ReaderDeps, SignedMessage, TurnkeyFetch };

export {
  CLOCK_SKEW_SECONDS,
  TurnkeyUnavailable,
  cachedSignedMessages,
  isTurnkeyUnavailable,
  readSignedMessages,
  stampOf,
};
