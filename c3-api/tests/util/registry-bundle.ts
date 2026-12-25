import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { D1_URL, D1_WORKER } from './remote-d1.js';

/*
 * The worker, bundled once for every harness that runs it.
 *
 * The harness starts the worker again for every fresh environment, and from
 * wrangler.toml it would bundle it again each time, though its source cannot
 * change in between: most of the CPU of a reset. It is given the config
 * written here instead, which is wrangler.toml with `no_bundle`, and `main`
 * naming an entry in front of the bundle wrangler made from it, which also
 * hands the tests its database (remote-d1.ts).
 *
 * tests/offline.sh makes one bundle for the whole run and names its directory
 * in REGISTRY_TEST_BUNDLE. A test file run by itself makes its own, so it
 * never runs against a bundle of an earlier source.
 */
const WRANGLER_CONFIG = './wrangler.toml';
const SOURCE_MAIN     = 'main = "./entrypoint"';
const BUNDLED_MAIN    = `main = "./test-entrypoint.js"
no_bundle = true
find_additional_modules = true
rules = [ { type = "ESModule", globs = [ "entrypoint.js", "d1.js" ] } ]`;

/*
 * The worker, reading what it left unread of a request's body before the
 * request ends. `wrangler dev` puts the same step in front of a worker it
 * bundles, and `no_bundle` leaves it out: without it, the answer to a request
 * refused before its body is read sometimes arrives empty.
 */
const TEST_ENTRYPOINT = `import worker from './entrypoint.js';
import d1 from './d1.js';

async function drain(request) {
  if (request.body !== null && !request.bodyUsed) {
    const reader = request.body.getReader();
    while (!(await reader.read()).done) {}
  }
}

export default {
  fetch: async (request, env, context) => {
    if (request.url === '${D1_URL}') {
      return d1.fetch(request, env);
    }
    try {
      return await worker.fetch(request, env, context);
    } finally {
      await drain(request).catch((error) => console.error('the unread request body could not be drained', error));
    }
  },
  scheduled: (event, env, context) => worker.scheduled(event, env, context),
};
`;

function writeBundle(directory: string): void {
  const wrangler = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
  execFileSync(process.execPath, [ wrangler, 'deploy', '--dry-run', '--env=', '--config', WRANGLER_CONFIG, '--outdir', directory ], {
    env:   { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    stdio: [ 'ignore', 'ignore', 'inherit' ],
  });
  const config = readFileSync(WRANGLER_CONFIG, 'utf8');
  if (!config.includes(SOURCE_MAIN)) {
    throw new Error(`${WRANGLER_CONFIG} does not hold ${SOURCE_MAIN}, which the test bundle replaces`);
  }
  writeFileSync(join(directory, 'd1.js'), D1_WORKER);
  writeFileSync(join(directory, 'test-entrypoint.js'), TEST_ENTRYPOINT);
  writeFileSync(join(directory, 'wrangler.toml'), config.replace(SOURCE_MAIN, BUNDLED_MAIN));
}

let bundled: string | undefined;

// the config of the bundled worker, bundling it on the first call of a process
function bundledConfigPath(): string {
  if (bundled === undefined) {
    const given = process.env['REGISTRY_TEST_BUNDLE'];
    if (given !== undefined && given !== '') {
      bundled = given;
    } else {
      const own = mkdtempSync(join(tmpdir(), 'c3-api-test-bundle-'));
      process.once('exit', () => rmSync(own, { recursive: true, force: true }));
      writeBundle(own);
      bundled = own;
    }
  }
  return join(bundled, 'wrangler.toml');
}

// run as a script, it writes the bundle to the directory it is given
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2];
  if (directory === undefined) {
    throw new Error('usage: node dist/tests/util/registry-bundle.js <directory>');
  }
  writeBundle(directory);
}

export { bundledConfigPath };
