import test from 'node:test';
import { strict as assert } from 'node:assert';

import * as Sentry from '@sentry/cloudflare';

import { makeRedactor, rewriteBundleFrame, sentryOptions } from '../src/sentry.js';

/*
 * This file runs in its own process, so the SDK client it creates (and the
 * fetch and console patches that come with it) does not reach test/main.ts.
 */

const APP_KEY = 'app-key-1234567890';
const ALCHEMY_KEY = 'alchemy-key-1234567890';
const BODY_MARKER = 'rpc-body-marker';
// Client details on the incoming request that must not reach Sentry.
const CLIENT_IP = '203.0.113.77';
const REFERER_MARKER = 'referer-marker';
const COOKIE_MARKER = 'cookie-marker';
const USER_AGENT = 'user-agent-marker';

test('rewriteBundleFrame names bundle frames after the uploaded map', () => {
  assert.deepEqual(
    rewriteBundleFrame({ filename: 'index.js' }),
    { filename: 'app:///index.js', abs_path: 'app:///index.js' },
  );
  assert.deepEqual(
    rewriteBundleFrame({ filename: 'node:internal/x.js' }),
    { filename: 'node:internal/x.js' },
  );
});

test('makeRedactor keeps the 8-character minimum for env bindings only', () => {
  const { redactText } = makeRedactor([ 'short', ALCHEMY_KEY ], [ 'abc123' ]);
  assert.equal(
    redactText(`short key abc123 near ${ALCHEMY_KEY}`),
    'short key [Filtered] near [Filtered]',
  );
  // empty request values match nothing
  assert.equal(makeRedactor([], [ '' ]).redactText('text'), 'text');
});

test('makeRedactor neither corrupts [Filtered] nor splits a longer secret', () => {
  // a short request secret that occurs in "[Filtered]" and in an env secret
  const { redactText } = makeRedactor([ ALCHEMY_KEY ], [ 'e', 'y-1' ]);
  assert.equal(
    redactText(`KV failed near ${ALCHEMY_KEY} for e`),
    'KV fail[Filtered]d n[Filtered]ar [Filtered] for [Filtered]',
  );
  // regular-expression characters in a secret are matched literally
  assert.equal(makeRedactor([], [ 'a.b' ]).redactText('a.b axb'), '[Filtered] axb');
});

test('makeRedactor hides secrets whose matches overlap at different positions', () => {
  // a request secret that starts earlier and runs into an env secret's prefix
  const redacted = makeRedactor([ 'alchemy-secret-123' ], [ 'xalchemy' ])
    .redactText('prefix xalchemy-secret-123 suffix');
  assert.equal(redacted, 'prefix [Filtered] suffix');
  for (const fragment of [ 'xalchemy', 'alchemy-secret-123', '-secret-123' ]) {
    assert.ok(!redacted.includes(fragment), fragment);
  }
  // a secret overlapping itself
  assert.equal(makeRedactor([], [ 'aa' ]).redactText('aaa b'), '[Filtered] b');
  // adjacent, non-overlapping occurrences stay separate
  assert.equal(makeRedactor([], [ 'ab', 'cd' ]).redactText('abcd'), '[Filtered][Filtered]');
});

test('a wrapped worker sends no secrets and no trace headers upstream', async () => {
  const envelopes: string[] = [];
  const outgoing: Array<{ url: string, headers: Record<string, string> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    outgoing.push({ url: request.url, headers: Object.fromEntries(request.headers) });
    return new Response('{}');
  };
  const transport = (options: any) => Sentry.createTransport(options, async request => {
    envelopes.push(typeof request.body === 'string'
      ? request.body
      : new TextDecoder().decode(request.body));
    return { statusCode: 200 };
  });
  const env = {
    SENTRY_DSN: 'https://public@o1.ingest.sentry.io/1',
    SENTRY_ENVIRONMENT: 'production-v3-api',
    allowedAppKey: APP_KEY,
    alchemyEthMainnet: ALCHEMY_KEY,
  };

  const logged = { url: `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}` };
  const handler = {
    async fetch(_request: Request, _env: typeof env, _ctx: unknown): Promise<Response> {
      await fetch(logged.url, { method: 'POST', body: '{}' });
      console.warn('calling', logged);
      // As handler.ts logRpcError does.
      console.warn('json-rpc error:', { rpc: JSON.stringify({ method: 'eth_call', params: [BODY_MARKER] }) });
      throw new Error(`upstream failed: ${logged.url}`);
    },
  };
  const worker = Sentry.withSentry(
    (env: Parameters<typeof sentryOptions>[0]) => ({ ...sentryOptions(env), transport, tracesSampleRate: 1.0 }),
    handler,
  );
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} };
  try {
    await assert.rejects(worker.fetch!(
      new Request(`https://node-provider-v3-api.example/ethereum-mainnet/${APP_KEY}`, {
        method: 'POST',
        body: '{}',
        headers: {
          'cf-connecting-ip': CLIENT_IP,
          'x-forwarded-for': CLIENT_IP,
          'x-real-ip': CLIENT_IP,
          'referer': `https://app.example/markets?${REFERER_MARKER}=1`,
          'cookie': `a=${COOKIE_MARKER}; session=${COOKIE_MARKER}`,
          'user-agent': USER_AGENT,
        },
      }) as any,
      env,
      ctx as any,
    ));
    await Promise.allSettled(pending);
    await Sentry.flush(2000);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.ok(envelopes.some(body => body.includes('"type":"event"')), 'error event sent');
  assert.ok(envelopes.some(body => body.includes('upstream failed')), 'error message sent');
  assert.ok(envelopes.some(body => body.includes('[Filtered]')), 'keys replaced, not dropped');
  assert.ok(envelopes.some(body => body.includes(USER_AGENT)), 'allowed request headers still sent');
  for (const body of envelopes) {
    assert.ok(!body.includes(APP_KEY), 'no app key in envelope');
    assert.ok(!body.includes(ALCHEMY_KEY), 'no Alchemy key in envelope');
    assert.ok(!body.includes(BODY_MARKER), 'no logged RPC body in envelope');
    assert.ok(!body.includes(CLIENT_IP), 'no client IP in envelope');
    assert.ok(!body.includes(REFERER_MARKER), 'no referer in envelope');
    assert.ok(!body.includes(COOKIE_MARKER), 'no cookie in envelope');
  }
  const upstream = outgoing.find(request => request.url.includes('alchemy'));
  assert.equal(upstream?.headers['sentry-trace'], undefined, 'no trace header upstream');
  assert.equal(upstream?.headers['baggage'], undefined, 'no baggage header upstream');
  assert.equal(logged.url, `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`, 'logged object unchanged');
});
