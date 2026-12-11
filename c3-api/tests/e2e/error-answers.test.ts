import t, { Test } from 'tap';

import C3Api, { Env } from '../../entrypoint.js';

import { makeTestEnv } from '../util/test-env.js';

import '../../shim/node-self.js';

/*
 * What the routes outside the registry answer when a request fails, through
 * the worker's own entry point and without a network.
 *
 * A failure is answered in the envelope every route answers with, under a
 * request id the log has: a path no route matches, and an upstream API that
 * fails, which is never echoed back. A malformed parameter is the exception,
 * answered as these routes always have, with a 400 and a line of plain text,
 * and so is a path the market routes take as theirs.
 */
const testEnv: Env = makeTestEnv({ MEMORY_CACHE_SEED: 'error-answers' });

const ADDRESS = '0xc3d688b66703497daa19211eedff47f25384cdc3';

type Envelope = { error: { code: string, message: string, requestId: string } };

async function get(path: string): Promise<Response> {
  return C3Api.fetch(new Request(`https://api.test.local${path}`), testEnv);
}

function captureLogs(t: Test): string[] {
  const lines: string[] = [];
  const { error, warn } = console;
  console.error = (...parameters: unknown[]) => { lines.push(parameters.map(String).join(' ')); };
  console.warn  = (...parameters: unknown[]) => { lines.push(parameters.map(String).join(' ')); };
  t.teardown(() => {
    console.error = error;
    console.warn  = warn;
  });
  return lines;
}

t.test('a path no route matches is a 404 in the envelope', async t => {
  const response = await get('/nothing/here');
  t.equal(response.status, 404);
  t.match(response.headers.get('content-type'), /^application\/json/, 'answered as JSON');
  const { error } = await response.json() as Envelope;
  t.equal(error.code, 'NOT_FOUND');
  t.match(error.requestId, /^[0-9a-f-]{36}$/, 'with a request id');
});

/*
 * A path of four segments or more is taken by the pattern of the market
 * routes, /{resource}/{network}/{contract}/{endpoint}, whatever its first
 * segment, and one they do not serve is answered as a malformed parameter of
 * theirs is, as it always has been (API.md, "Errors"). A market endpoint that
 * does not exist is that before it is a testnet.
 */
t.test('a path of four segments no route matches is a 400 in plain text', async t => {
  for (const [ path, message ] of [
    [ '/nothing/here/at/all', 'Error: Bad network here' ],
    [ '/nothing/mainnet/all/summary', 'Error: Not a valid resource API' ],
    [ '/market/mainnet/all/nothing', 'Error: Not a valid market API endpoint' ],
    [ '/market/sepolia/all/nothing', 'Error: Not a valid market API endpoint' ],
    [ '/market/all-networks/all-contracts/nothing?testnets=include', 'Error: Not a valid market API endpoint' ],
    [ '/market/mainnet/comp/summary', 'Error: Bad contract address: comp' ],
    [ '/nothing/mainnet/not-an-address/summary', 'Error: Not a valid resource API' ],
    [ `/account/${ADDRESS}/rewards/more`, `Error: Bad network ${ADDRESS}` ],
  ] as const) {
    const response = await get(path);
    t.equal(response.status, 400, `${path} is refused`);
    t.equal(await response.text(), message, 'with a line of plain text');
  }
  t.equal((await get('/nothing/here/at')).status, 404, 'while a path of three segments is not found');
  t.equal((await get(`/account/${ADDRESS}/nothing`)).status, 404, 'and neither is an account path no route takes');
});

/*
 * The API serves no governance: a path that used to be a governance route is
 * a resource it does not know, refused before anything upstream is asked.
 */
t.test('a former governance route is a 400 that reaches nothing upstream', async t => {
  const fetchBefore = globalThis.fetch;
  const upstream: string[] = [];
  globalThis.fetch = (async (input: string | Request) => {
    upstream.push(input instanceof Request ? input.url : String(input));
    throw new TypeError('no upstream is reachable from this test');
  }) as unknown as typeof globalThis.fetch;
  t.teardown(() => { globalThis.fetch = fetchBefore; });

  for (const path of [
    '/governance/mainnet/all/proposals',
    '/governance/mainnet/all/proposal_vote_receipts?proposal_id=147',
    '/governance/mainnet/comp/accounts',
    `/governance/mainnet/comp/accounts?addresses=${ADDRESS}`,
    '/governance/mainnet/comp/history',
    '/governance/mainnet/comp/distribution',
    '/governance/ethereum-mainnet/all/proposals',
  ]) {
    const response = await get(path);
    t.equal(response.status, 400, `${path} is refused`);
    t.equal(await response.text(), 'Error: Not a valid resource API', 'as a resource the API does not know');
  }
  t.same(upstream, [], 'and nothing upstream is asked');
});

/*
 * An upstream API that fails may say anything about it. The client is told
 * the request id and nothing else; the log has what the upstream said.
 */
t.test('an upstream API that fails is a 500 that says nothing of what it answered', async t => {
  const logs = captureLogs(t);
  const fetchBefore = globalThis.fetch;
  t.teardown(() => { globalThis.fetch = fetchBefore; });

  // what each failure leaves in the log: the whole error, or the start of a page JSON.parse refused
  for (const [ how, upstream, logged ] of [
    [ 'cannot be reached', async () => { throw new TypeError('what Blocknative said about it'); }, 'what Blocknative said about it' ],
    [ 'answers a page of its own', async () => new Response('<html>what Blocknative said about it</html>', { status: 502 }), '<html>' ],
  ] as const) {
    logs.length = 0;
    globalThis.fetch = upstream as unknown as typeof globalThis.fetch;

    const response = await get('/legacy/mainnet/gas-price');
    t.equal(response.status, 500, `the gas price fails when Blocknative ${how}`);
    const body = await response.json() as Envelope;
    t.equal(body.error.code, 'INTERNAL', 'in the envelope');
    t.notMatch(JSON.stringify(body), /Blocknative|<html>/, 'without what the upstream answered');
    t.ok(logs.some(line => line.includes(body.error.requestId)), 'which the log has under the request id');
    t.ok(logs.some(line => line.includes(logged)), 'with what the upstream answered');
  }
});
