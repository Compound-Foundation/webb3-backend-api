import t from 'tap';

import { createTestHarness } from 'wrangler';

import { registryWorker } from '../../util/registry-worker.js';

/*
 * The worker in workerd, the runtime it is deployed to, with a node provider
 * proxy of the test's own behind the binding, bound as stage and production
 * bind theirs (wrangler.local-proxy.toml). The proxy writes a line for each
 * request it is sent, with the X-Request-Id it came with
 * (tests/util/recording-proxy.ts).
 *
 * The Node tests of the id (tests/e2e/request-id.test.ts) run on Node's
 * AsyncLocalStorage, which has methods Workers leaves out: here the id has
 * to reach the proxy through the runtime's own.
 */
const server = createTestHarness({
  workers: [
    {
      ...registryWorker({
        // the proxy the configuration binds, whatever a developer's .dev.vars says
        NODE_PROXY_HOST: 'node-provider-proxy.invalid',
        NODE_PROXY_KEY:  'test',
      }),
      configPath: './wrangler.local-proxy.toml',
    },
    {
      config: {
        name:               'node-provider-proxy-local',
        main:               './tests/util/recording-proxy.ts',
        compatibility_date: '2026-06-25',
      },
    },
  ],
});

t.before(async () => {
  await server.listen();
});
t.teardown(() => server.close());

/*
 * The cTokens route reads the chain and nothing of the registry, so it calls
 * the proxy on an empty database. The proxy serves nothing, so the request
 * fails as one no node provider answered, under its id.
 */
t.test('a request\'s calls reach the proxy through the binding with its id', async t => {
  const ids = new Set<string>();
  for (const attempt of [ 'a request', 'the next one' ]) {
    server.clearLogs();
    const response = await server.fetch('/legacy/mainnet/ctokens');
    t.equal(response.status, 503, `${attempt} is answered as one no node provider served`);
    const id = response.headers.get('X-Request-Id') ?? '';
    const { error } = await response.json() as { error: { requestId: string } };
    t.equal(error.requestId, id, 'under the id its body names');
    const calls = server.getLogs().flatMap(({ message }) => {
      const [ , network, requestId ] = /^proxied (\S+) (\S+)$/.exec(message) ?? [];
      return network === undefined ? [] : [ `${network} ${requestId}` ];
    });
    t.ok(calls.length > 0, 'after calling the proxy');
    t.same(new Set(calls), new Set([ `ethereum-mainnet ${id}` ]), 'every call on its network, with its id');
    ids.add(id);
  }
  t.equal(ids.size, 2, 'each request with an id of its own');
});
