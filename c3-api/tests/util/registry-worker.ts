import { accessSettings } from './access.js';
import type { Admin } from './access.js';

/*
 * The worker a registry test runs in workerd, with the role list and the
 * secrets the test gives it.
 *
 * The harness reads c3-api/.dev.vars beneath what a test passes, and a
 * developer's .dev.vars holds their own local settings: a role list of their
 * own, a malformed one among them, and a webhook of their own, which a test
 * that switches a version on would post to — the harness sends a worker's
 * requests out through the host's own fetch. The Access application, the
 * role list and the webhook are given here, the test's or none, so no test is
 * answered or recorded by somebody's local configuration, nor announces
 * anything.
 *
 * The application is the tests' own team's (util/access.ts), whose audience
 * `[access.dev]` in wrangler.toml gives every request, so a request is
 * admitted as the identity of the token it carries. One without a token is
 * the identity `[access.dev]` names, which no test lists unless it means to.
 */
function registryWorker(admins: Admin[] = [], secrets: Record<string, string> = {}): { configPath: string, secrets: Record<string, string> } {
  return {
    configPath: './wrangler.toml',
    secrets:    {
      ...accessSettings(admins),
      COMET_REGISTRY_WEBHOOK_URL: '',
      ...secrets,
    },
  };
}

export { registryWorker };
