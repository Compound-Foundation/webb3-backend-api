import t from 'tap';
import * as Sentry from '@sentry/cloudflare';

import '../../shim/node-self.js';
import { makeTestEnv } from '../util/test-env.js';
import C3Api, { Env } from '../../entrypoint.js';

/*
 * Errors the worker turns into a 500 itself still reach Sentry. The test
 * drives the worker's real default export, and the fetch mock below plays both
 * Blocknative (which fails) and Sentry's ingest endpoint (which records each
 * envelope). This file runs in its own process: the SDK caches its client and
 * its fetch patch for the life of the process.
 */

const UPSTREAM_FAILURE = 'blocknative-unreachable-marker';
const INGEST_HOST = 'o1.ingest.sentry.io';

const envelopes: string[] = [];

// Installed before the SDK patches fetch, and never replaced.
globalThis.fetch = (async (input: string | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  if (request.url.includes(INGEST_HOST)) {
    envelopes.push(await request.text());
    return new Response('{}');
  }
  if (request.url.includes('blocknative')) {
    // names the key it was sent, so only the redaction keeps it out of the event
    throw new TypeError(`${UPSTREAM_FAILURE}: ${request.url} with ${request.headers.get('Authorization')}`);
  }
  return new Response('{}');
}) as unknown as typeof globalThis.fetch;

const testEnv: Env = makeTestEnv({
  'SENTRY_DSN': `https://public@${INGEST_HOST}/1`,
  'BLOCK_NATIVE_API_KEY': 'blocknative-key-1234567890',
  'MEMORY_CACHE_SEED': 'sentry-reporting',
});

async function fetchWorker(path: string): Promise<Response> {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => { pending.push(p); },
    passThroughOnException() {},
  };
  const fetchWithContext = C3Api.fetch as unknown as
    (request: Request, env: Env, ctx: unknown) => Promise<Response>;
  const response = await fetchWithContext(new Request(`http://test.local/${path}`), testEnv, ctx);
  await response.text();
  await Promise.allSettled(pending);
  await Sentry.flush(2000);
  return response;
}

function upstreamEvents(): string[] {
  return envelopes.filter(body => body.includes('"type":"event"') && body.includes(UPSTREAM_FAILURE));
}

t.test('a failure the router did not anticipate is reported as unhandled', async t => {
  const before = upstreamEvents().length;
  const response = await fetchWorker('legacy/mainnet/gas-price');
  t.equal(response.status, 500);
  const events = upstreamEvents().slice(before);
  t.equal(events.length, 1, 'one error event sent');
  t.match(events[0], /"handled":false/);
  t.match(events[0], /"type":"c3-api.router"/);
  t.notOk(events[0]?.includes(testEnv.BLOCK_NATIVE_API_KEY!), 'no Blocknative key in the event');
});
