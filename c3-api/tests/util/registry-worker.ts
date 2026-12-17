import { TEST_SIGNER_LIST, TEST_TURNKEY_KEY_JSON } from './fake-turnkey.js';

/*
 * The worker a registry test runs in workerd, with the secrets the test gives
 * it.
 *
 * The harness reads c3-api/.dev.vars beneath what a test passes, and a
 * developer's .dev.vars holds their own local settings: admin tokens under
 * their own names, a malformed list among them, and a webhook of their own,
 * which a test that switches a version on would post to — the harness sends
 * a worker's requests out through the host's own fetch. The token list and
 * the webhook are given here, the test's or none, so no test is answered or
 * recorded by somebody's local configuration, nor announces anything.
 *
 * So are the signing settings, as the Node-side tests have them
 * (test-env.ts): the worker runs as the `test` environment, whatever
 * wrangler.toml's local vars name, the Hardhat pair signs, the worker reads
 * the fake Turnkey with the tests' key, and the serve check enforces. A
 * secret given here goes over a var of the same name.
 */
function registryWorker(secrets: Record<string, string> = {}): { configPath: string, secrets: Record<string, string> } {
  return {
    configPath: './wrangler.toml',
    secrets:    {
      COMET_REGISTRY_ADMIN_TOKENS:              '',
      COMET_REGISTRY_WEBHOOK_URL:               '',
      ENVIRONMENT:                              'test',
      COMET_REGISTRY_APPROVAL_SIGNERS:          TEST_SIGNER_LIST,
      COMET_REGISTRY_APPROVAL_SIGNERS_PREVIOUS: '',
      COMET_REGISTRY_TURNKEY_API_KEY:           TEST_TURNKEY_KEY_JSON,
      COMET_REGISTRY_SERVE_CHECK:               'enforce',
      ...secrets,
    },
  };
}

export { registryWorker };
