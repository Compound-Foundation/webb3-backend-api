import { ECDH, createPublicKey, randomUUID, verify } from 'node:crypto';

import { SigningKey } from '@ethersproject/signing-key';

import type { Address, RegistryActivationMessageV1 } from '../../lib/model/comet-registry.js';
import { messageDigest, normalizeSignature, typedDataOf } from '../../src/registry/approval-message.js';
import type { ServeCheck } from '../../src/registry/serve-check.js';

/*
 * The administrators the tests sign with: Hardhat's first two accounts, whose
 * keys are public, and which the registry takes in the `local` and `test`
 * environments alone (config.ts). Each has a sub-organization of its own, as
 * in Turnkey.
 */
type TestSigner = { address: Address, privateKey: string, subOrganizationId: string };

const TEST_SIGNERS: readonly TestSigner[] = [
  {
    address:           '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
    privateKey:        '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    subOrganizationId: 'test-sub-org-0',
  },
  {
    address:           '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
    privateKey:        '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
    subOrganizationId: 'test-sub-org-1',
  },
];

/*
 * Hardhat's next two accounts, whom no test list names until a test says so:
 * signers who are not the administrators, or the administrators of a list a
 * test changes to or from.
 */
const OTHER_SIGNERS: readonly TestSigner[] = [
  {
    address:           '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc',
    privateKey:        '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
    subOrganizationId: 'test-sub-org-2',
  },
  {
    address:           '0x90f79bf6eb2c4f870365e785982e1f101e93b906',
    privateKey:        '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
    subOrganizationId: 'test-sub-org-3',
  },
];

// a signer list as an environment sets it, COMET_REGISTRY_APPROVAL_SIGNERS or its _PREVIOUS
function signerListOf(signers: readonly TestSigner[]): string {
  return JSON.stringify({ signers: signers.map(({ address, subOrganizationId }) => ({ address, subOrganizationId })) });
}

// COMET_REGISTRY_APPROVAL_SIGNERS for the test administrators
const TEST_SIGNER_LIST = signerListOf(TEST_SIGNERS);

// the serve check of the tests' workers: the `test` environment, its two administrators, enforced
const TEST_SERVE_CHECK: ServeCheck = {
  environment: 'test',
  mode:        'enforce',
  lists:       [ TEST_SIGNERS.map(({ address, subOrganizationId }) => ({ address, subOrganizationId })) ],
};

/*
 * The worker's Turnkey key in the tests, COMET_REGISTRY_TURNKEY_API_KEY: a
 * P-256 pair derived from a fixed phrase, which stamps the requests the fake
 * below checks. It reads nothing anywhere else.
 */
const TEST_TURNKEY_KEY = {
  publicKey:  '029fb8cd6dbea7b58250e767f4097904a84c282487fb475e46683f7ef1788c1dc4',
  privateKey: 'd5782d4b1364465d08c8af398aee734cc09cf1869ff0e27c37a4cc305e906333',
};

const TEST_TURNKEY_KEY_JSON = JSON.stringify(TEST_TURNKEY_KEY);

const TURNKEY_ORIGIN  = 'https://api.turnkey.com';
const LIST_ACTIVITIES = `${TURNKEY_ORIGIN}/public/v1/query/list_activities`;

/*
 * A signature of a message, as a test administrator makes it: over its
 * digest, with their key, in the one form the registry stores (65 bytes, low
 * s, v 27 or 28), and as Turnkey's result gives it: r and s as 64 hex digits
 * without 0x, and v as the recovery bit.
 */
function signatureOf(signer: TestSigner, message: RegistryActivationMessageV1): { signature: string, r: string, s: string, v: string } {
  const signed    = new SigningKey(signer.privateKey).signDigest(messageDigest(message));
  const signature = normalizeSignature({ r: signed.r, s: signed.s, v: signed.recoveryParam });
  if (signature === null) {
    throw new Error(`a test signature did not normalize`);
  }
  return {
    signature,
    r:         signed.r.slice(2),
    s:         signed.s.slice(2),
    v:         `0${signed.recoveryParam}`,
  };
}

/*
 * A completed signing activity of a sub-organization, in the shape
 * list_activities answers it (2026-12-16, a test organization): the intent
 * holds the typed data serialized, the result the signature.
 */
type Activity = {
  id:             string,
  organizationId: string,
  type:           string,
  status:         string,
  createdAt:      { seconds: string, nanos: string },
  intent:         Record<string, unknown>,
  result:         Record<string, unknown>,
};

type FakeTurnkeyOptions = {
  // the public key a request's stamp must name; the tests' worker key unless a test configures another
  publicKey?: string,
};

/*
 * Turnkey as the worker reads it: list_activities, which answers the signing
 * activities of a sub-organization newest first, a page at a time before an
 * activity, once the request's stamp verifies with the worker's key. A test
 * signs messages into it, or answers every request with a status, and reads
 * which requests came.
 *
 * It is installed over the host's fetch, and other URLs go on to the fetch it
 * replaced. A worker the harness runs in workerd sends its requests out
 * through the host's fetch too, so the same fake answers it.
 */
type FakeTurnkey = {
  // every activity, newest first
  activities: Activity[],
  // each request it answered: the sub-organization, the page, and whether its stamp verified
  requests:   Array<{ organizationId: string, before: string | null, stamped: boolean }>,
  // a status every request is answered with while set, as Turnkey answers one it refuses
  status:     number | null,
  // how many requests are answered 429 before the others
  rateLimited: number,
  sign(signer: TestSigner, message: RegistryActivationMessageV1, options?: { createdAt?: number, payload?: string }): Activity,
  signAll(message: RegistryActivationMessageV1, options?: { createdAt?: number }): void,
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>,
  install(t: { teardown(fn: () => void): void }): void,
};

function stampVerifies(publicKey: string, stamp: string | null, body: string): boolean {
  if (stamp === null) {
    return false;
  }
  try {
    const decoded = JSON.parse(Buffer.from(stamp.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>;
    if (decoded.publicKey !== publicKey || decoded.scheme !== 'SIGNATURE_SCHEME_TK_API_P256' || typeof(decoded.signature) !== 'string') {
      return false;
    }
    const point = ECDH.convertKey(publicKey, 'prime256v1', 'hex', 'hex', 'uncompressed') as string;
    const key   = createPublicKey({
      key:    Buffer.from(`3059301306072a8648ce3d020106082a8648ce3d030107034200${point}`, 'hex'),
      format: 'der',
      type:   'spki',
    });
    return verify('sha256', Buffer.from(body, 'utf8'), key, Buffer.from(decoded.signature, 'hex'));
  } catch {
    return false;
  }
}

function fakeTurnkey({ publicKey = TEST_TURNKEY_KEY.publicKey }: FakeTurnkeyOptions = {}): FakeTurnkey {
  const fake: FakeTurnkey = {
    activities:  [],
    requests:    [],
    status:      null,
    rateLimited: 0,

    sign(signer, message, { createdAt = Date.now(), payload = JSON.stringify(typedDataOf(message)) } = {}) {
      const { r, s, v } = signatureOf(signer, message);
      const activity: Activity = {
        id:             randomUUID(),
        organizationId: signer.subOrganizationId,
        type:           'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2',
        status:         'ACTIVITY_STATUS_COMPLETED',
        createdAt:      { seconds: String(Math.floor(createdAt / 1000)), nanos: String((createdAt % 1000) * 1_000_000) },
        intent:         {
          signRawPayloadIntentV2: {
            // Turnkey echoes the address in its checksum case
            signWith:     signer.address,
            payload,
            encoding:     'PAYLOAD_ENCODING_EIP712',
            hashFunction: 'HASH_FUNCTION_NO_OP',
          },
        },
        result:         { signRawPayloadResult: { r, s, v } },
      };
      fake.activities.unshift(activity);
      fake.activities.sort((left, right) => Number(right.createdAt.seconds) - Number(left.createdAt.seconds));
      return activity;
    },

    signAll(message, options = {}) {
      for (const signer of TEST_SIGNERS) {
        fake.sign(signer, message, options);
      }
    },

    async fetch(input, init) {
      // the harness hands a workerd worker's request over as the init of its URL
      const request = input instanceof Request ? input : init instanceof Request ? init : new Request(String(input), init);
      if (request.url !== LIST_ACTIVITIES || request.method !== 'POST') {
        return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
      }
      const body    = await request.text();
      const stamped = stampVerifies(publicKey, request.headers.get('X-Stamp'), body);
      const asked   = JSON.parse(body) as {
        organizationId:    string,
        filterByType?:     string[],
        filterByStatus?:   string[],
        paginationOptions?: { limit?: string, before?: string },
      };
      fake.requests.push({ organizationId: asked.organizationId, before: asked.paginationOptions?.before ?? null, stamped });
      if (fake.rateLimited > 0) {
        fake.rateLimited -= 1;
        return new Response(JSON.stringify({ message: 'rate limited' }), { status: 429 });
      }
      if (fake.status !== null) {
        return new Response(JSON.stringify({ message: 'refused' }), { status: fake.status });
      }
      if (!stamped) {
        return new Response(JSON.stringify({ message: 'could not verify the stamp' }), { status: 401 });
      }
      const limit = Number(asked.paginationOptions?.limit ?? '10');
      const ofOrganization = fake.activities.filter(activity =>
        activity.organizationId === asked.organizationId
        && (asked.filterByType === undefined || asked.filterByType.includes(activity.type))
        && (asked.filterByStatus === undefined || asked.filterByStatus.includes(activity.status)));
      const before = asked.paginationOptions?.before;
      const start  = before === undefined ? 0 : ofOrganization.findIndex(activity => activity.id === before) + 1;
      return new Response(JSON.stringify({ activities: start === 0 && before !== undefined ? [] : ofOrganization.slice(start, start + limit) }), {
        status:  200,
        headers: { 'Content-Type': 'application/json' },
      });
    },

    install(t) {
      const previous = globalThis.fetch;
      globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        return url.startsWith(TURNKEY_ORIGIN) ? fake.fetch(input, init) : previous(input as Request, init);
      }) as typeof globalThis.fetch;
      t.teardown(() => { globalThis.fetch = previous; });
    },
  };
  return fake;
}

export type { Activity, FakeTurnkey, TestSigner };
export {
  OTHER_SIGNERS,
  TEST_SERVE_CHECK,
  TEST_SIGNERS,
  TEST_SIGNER_LIST,
  TEST_TURNKEY_KEY,
  TEST_TURNKEY_KEY_JSON,
  fakeTurnkey,
  signatureOf,
  signerListOf,
};
