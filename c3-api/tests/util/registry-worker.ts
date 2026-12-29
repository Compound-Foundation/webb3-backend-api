import { bundledConfigPath } from './registry-bundle.js';

/*
 * The worker a registry test runs in workerd, bundled once
 * (registry-bundle.ts), with the secrets the test gives it.
 *
 * The harness reads a .dev.vars beside the config beneath what a test passes.
 * The bundle's config has none beside it, so a developer's c3-api/.dev.vars
 * reaches no test: it holds their own admin tokens, a malformed list among
 * them, and a webhook of their own, which a test that switches a version on
 * would post to — the harness sends a worker's requests out through the
 * host's own fetch. The token list and the webhook are given here all the
 * same, the test's or none, so a test reads them as set and empty.
 */
function registryWorker(secrets: Record<string, string> = {}): { configPath: string, secrets: Record<string, string> } {
  return {
    configPath: bundledConfigPath(),
    secrets:    {
      COMET_REGISTRY_ADMIN_TOKENS: '',
      COMET_REGISTRY_WEBHOOK_URL:  '',
      ...secrets,
    },
  };
}

export { registryWorker };
