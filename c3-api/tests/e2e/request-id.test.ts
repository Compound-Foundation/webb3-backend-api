import t, { Test } from 'tap';

import { readFileSync } from 'node:fs';

import C3Api, { Env } from '../../entrypoint.js';

import { CHECK_KEY } from '../../src/registry/drift.js';
import { gitBlobSha } from '../../src/registry/source/github.js';

import { consoleLines } from '../util/console.js';
import { fakeChain } from '../util/fake-chain.js';
import { fakeNode, serve } from '../util/fake-node.js';
import { MemoryKv } from '../util/kv.js';
import { activeRegistryDatabase } from '../util/registry-database.js';
import { makeTestEnv } from '../util/test-env.js';

import '../../shim/node-self.js';

/*
 * The id of a request, through the worker's own entry point: every answer
 * carries it in X-Request-Id, an error's body the same one; every call the
 * request makes to the node provider proxy carries it, and no call to
 * anything else does. A Cron invocation has one id as a request does, for
 * its calls to the proxy and for the line that logs its outcome.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const testEnv: Env = makeTestEnv({
  MEMORY_CACHE_SEED: 'request-id',
  // an administrative route spends from the address limiter before anything else, which has to answer here
  REGISTRY_ADMIN_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
});

type Envelope = { error: { code: string, requestId: string } };

const API = 'https://api.test.local';

t.test('every answer carries its request\'s id, and an error\'s body the same one', async t => {
  consoleLines(t, [ 'error', 'warn' ]);
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const served = makeTestEnv({ MEMORY_CACHE_SEED: 'request-id: answers', APP_DB: registry.db });
  const ids: string[] = [];
  const answer = async (url: string, method: string, status: number, env: Env = testEnv) => {
    const response = await C3Api.fetch(new Request(url, { method }), env);
    t.equal(response.status, status, `${method} ${url} answers ${status}`);
    const id = response.headers.get('X-Request-Id') ?? '';
    t.match(id, UUID, 'under an id');
    ids.push(id);
    return { response, id };
  };

  for (const [ url, status ] of [
    [ `${API}/nothing/here`, 404 ],
    // D1 does not exist in Node, so a registry read without a database fails
    [ `${API}/registry/v1/active`, 500 ],
    [ `${API}/registry/v1/admin/versions`, 403 ],
    [ `http://api.test.local/registry/v1/admin/versions`, 403 ],
  ] as const) {
    const { response, id } = await answer(url, 'GET', status);
    const { error } = await response.json() as Envelope;
    t.equal(error.requestId, id, 'which its body names');
  }
  for (const [ url, method, status ] of [
    [ `${API}/market/mainnet/0xc3d688b66703497daa19211eedff47f25384cdc3/sumary`, 'GET', 400 ],
    [ `${API}/legacy/mainnet/ctokens`, 'OPTIONS', 204 ],
    [ `${API}/registry/v1/active`, 'OPTIONS', 204 ],
    [ `${API}/registry/v1/admin/versions`, 'OPTIONS', 204 ],
  ] as const) {
    await answer(url, method, status);
  }
  const { response: read } = await answer(`${API}/registry/v1/active`, 'GET', 200, served);
  t.match(read.headers.get('Access-Control-Expose-Headers'), /(^|, )X-Request-Id(,|$)/, 'which a browser can read');
  t.equal(new Set(ids).size, ids.length, 'and every answer has an id of its own');

  const chosen = await C3Api.fetch(new Request(`${API}/nothing/here`, { headers: { 'X-Request-Id': 'chosen-by-the-caller' } }), testEnv);
  t.match(chosen.headers.get('X-Request-Id'), UUID, 'an id the caller sends is not taken');
  t.equal((await chosen.json() as Envelope).error.requestId, chosen.headers.get('X-Request-Id'));
});

/*
 * Two requests in one isolate at once, each held at the node until the other
 * has asked it something, so that their calls interleave. Their markets are
 * on networks of their own, so a call's network says which request made it:
 * each call carries that request's id, and no other.
 */
t.test('each call to the node carries the id of the request it is made for, with two requests at once', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const env = makeTestEnv({ MEMORY_CACHE_SEED: 'request-id: interleaved', APP_DB: registry.db });
  const markets = {
    'base-mainnet':   '0x784efeb622244d2348d4f2522f8860b96fbece89',
    'scroll-mainnet': '0xb2f97c1bd3bf02f5e74d13f02e3e26f93d77ce44',
  } as const;
  type Network = keyof typeof markets;
  const other = (network: Network): Network => network === 'base-mainnet' ? 'scroll-mainnet' : 'base-mainnet';
  const arrived = new Map<Network, () => void>();
  const asked   = new Map((Object.keys(markets) as Network[]).map(network => [
    network,
    new Promise<void>(resolve => { arrived.set(network, resolve); }),
  ]));
  const node = fakeNode(registry.snapshot, { number: 30_000_000, timestamp: 1_790_000_000 }, {
    hold: ({ network }) => {
      arrived.get(network as Network)!();
      return asked.get(other(network as Network));
    },
  });
  serve(t, node);
  consoleLines(t, [ 'warn' ]);

  const answers = await Promise.all((Object.entries(markets) as Array<[ Network, string ]>).map(async ([ network, comet ]) => {
    const response = await C3Api.fetch(new Request(`${API}/market/${network}/${comet}/summary`), env);
    t.equal(response.status, 200, `the summary of the market on ${network} is answered`);
    return [ network, response.headers.get('X-Request-Id') ] as const;
  }));
  const idOf = new Map(answers);
  t.not(idOf.get('base-mainnet'), idOf.get('scroll-mainnet'), 'each under its own id');
  t.same(new Set(node.requests.map(({ network }) => network)), new Set(Object.keys(markets)), 'the node was asked of their networks alone');
  for (const network of Object.keys(markets) as Network[]) {
    const ids = new Set(node.requests.filter(request => request.network === network).map(({ requestId }) => requestId));
    t.same([ ...ids ], [ idOf.get(network) ], `every call on ${network} carries the id of the request that made it`);
  }
});

// the Cron as the platform runs it, scheduled for `scheduledTime`, with the work it leaves to waitUntil finished
async function cron(env: Env, scheduledTime: number): Promise<'ok' | 'exception'> {
  const work: Array<Promise<unknown>> = [];
  const controller = { cron: '0 * * * *', scheduledTime, noRetry: () => {} };
  const context    = { waitUntil: (promise: Promise<unknown>) => { work.push(promise); }, passThroughOnException: () => {} };
  try {
    await C3Api.scheduled(controller as unknown as ScheduledController, env, context as unknown as ExecutionContext);
    return 'ok';
  } catch {
    return 'exception';
  } finally {
    await Promise.allSettled(work);
  }
}

// every request the worker sends while a test runs, answered by `answer`
function sent(t: Test, answer: (request: Request) => Promise<Response>): Array<{ host: string, requestId: string | null }> {
  const requests: Array<{ host: string, requestId: string | null }> = [];
  t.capture(globalThis, 'fetch', async (input: Request | string, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({ host: new URL(request.url).hostname, requestId: request.headers.get('X-Request-Id') });
    return answer(request);
  });
  return requests;
}

/*
 * The Cron's first invocation of a day reads the chain: the check of the
 * version on asks the node through the proxy, and the import asks GitHub
 * for the commit, which is the one the version on was imported from. The
 * calls to the proxy share one id, the outcome the import logs names it,
 * and GitHub is sent none. The next day's invocation has an id of its own.
 */
t.test('a Cron invocation has one id, for its calls to the node and the outcome of its import', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const chain = fakeChain(registry.snapshot);
  const requests = sent(t, async request => request.url.endsWith('/commits/main')
    ? new Response(registry.snapshot.registryVersion.sourceCommitSha)
    : chain.fetch(request));
  const lines = consoleLines(t, [ 'log', 'warn', 'error' ]);
  const env   = makeTestEnv({ DEBUG: '', APP_DB: registry.db, kv_registry: MemoryKv({}) });
  const day   = 86_400_000;
  const today = Date.now() - Date.now() % day;
  const toNode = () => requests.filter(({ host }) => host === env.NODE_PROXY_HOST);

  t.equal(await cron(env, today), 'ok', 'the invocation succeeds');
  t.ok(toNode().length > 0, 'and reads the chain');
  const ids = new Set(toNode().map(({ requestId }) => requestId));
  t.equal(ids.size, 1, 'every call to the proxy under one id');
  const [ id ] = [ ...ids ] as [ string ];
  t.match(id, UUID);
  const elsewhere = requests.filter(({ host }) => host !== env.NODE_PROXY_HOST);
  t.ok(elsewhere.length > 0 && elsewhere.every(({ requestId }) => requestId === null), 'GitHub is sent none');
  const imported = lines.filter(line => line.includes('registrySync'));
  t.ok(imported.length > 0 && imported.every(line => line.includes(id)), 'the import logs its outcome under it');

  requests.length = 0;
  t.equal(await cron(env, today + day), 'ok', 'the next day\'s invocation');
  const next = new Set(toNode().map(({ requestId }) => requestId));
  t.equal(next.size, 1, 'reads the chain under one id too');
  t.not([ ...next ][0], id, 'an id of its own');
});

/*
 * An import that fails: the source has moved on to a commit whose one root
 * names a market the node provider proxy serves no read of. The version on
 * was held against the chain this hour, so the check is not due, and every
 * call to the proxy is the import's. The invocation still logs its outcome
 * under the id those calls carried, which is how its lines are found, the
 * failed root's among them.
 */
t.test('a Cron invocation whose root fails logs its outcome under the id of its calls', async t => {
  const registry = await activeRegistryDatabase();
  t.teardown(() => registry.dispose());
  const root    = 'deployments/mainnet/usdc/roots.json';
  const content = readFileSync('./tests/fixtures/registry/source/roots/mainnet-usdc.json', 'utf8');
  const blobSha = await gitBlobSha(content);
  // a commit other than the one the version on was imported from
  const commit  = 'b'.repeat(40);
  const requests = sent(t, async request => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('/commits/main')) {
      return new Response(commit);
    }
    if (pathname.includes('/git/trees/')) {
      return Response.json({ truncated: false, tree: [ { path: root, type: 'blob', sha: blobSha, size: content.length } ] });
    }
    if (pathname.endsWith(root)) {
      return new Response(content);
    }
    // the proxy, which serves none of the market's reads
    return new Response('no provider answered', { status: 503 });
  });
  const lines       = consoleLines(t, [ 'log', 'warn', 'error' ]);
  const now         = Date.now();
  // the version on, held against the chain this hour
  const checked     = { versionId: registry.versionId, checkedAt: new Date(now).toISOString(), drifts: [], unreadable: [] };
  const kv_registry = MemoryKv({ seed: { [CHECK_KEY]: checked } });
  const env         = makeTestEnv({ DEBUG: '', APP_DB: registry.db, kv_registry });

  await cron(env, now);
  t.same(await kv_registry.get(CHECK_KEY, 'json'), checked, 'the chain, checked this hour, is not read again');
  const toNode = requests.filter(({ host }) => host === env.NODE_PROXY_HOST);
  t.ok(toNode.length > 0, 'so the import is what asks the proxy');
  const ids = new Set(toNode.map(({ requestId }) => requestId));
  t.equal(ids.size, 1, 'under one id');
  const [ id ] = [ ...ids ] as [ string ];
  t.match(id, UUID);
  const hasRootChainFailureLog = lines.some(line => line.includes(`rootPath: '${root}'`) && line.includes(`code: 'CHAIN_REQUEST_FAILED'`));
  t.ok(lines.includes('registry root failed') && hasRootChainFailureLog, 'the root fails, as the proxy serves none of its reads');
  const outcome = lines.filter(line => line.includes('registrySync'));
  t.equal(outcome.length, 1, 'the invocation logs its outcome');
  t.ok(outcome[0]?.includes(`requestId: '${id}'`), 'which names the id');
});
