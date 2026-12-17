import t from 'tap';

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadRegistrySnapshotFixture } from '../util/registry-fixture.js';

/*
 * The checksum step 5 of the bring-up (REGISTRY_RUNBOOK.md) compares with the
 * message an administrator is about to sign: the served checksum of the
 * version, from the answer of GET /registry/v1/versions/{version_id}. An
 * answer that is no version prints nothing, so the comparison fails.
 */
// the compiled script beside the compiled test, given to fileURLToPath as a string: the worker's URL type is not Node's
const SCRIPT = fileURLToPath(new URL('../../scripts/served-checksum.js', import.meta.url).href);

// the served checksum of the fixture's networks (API.md, "Signed activations")
const FIXTURE_CHECKSUM = '0x748b4d56e58efd6f44f94587c0d0ea9e63355b06faebb386a42f5eee7b3c2ba9';

function run(input: string): { status: number | null, stdout: string, stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [ SCRIPT ], { input, encoding: 'utf8' });
  return { status, stdout, stderr };
}

t.test('a version as the route serves it is its served checksum', async t => {
  const { registryVersion, networks } = loadRegistrySnapshotFixture();
  const { status, stdout, stderr } = run(JSON.stringify({ registryVersion, activation: null, networks }));
  t.equal(status, 0, 'the version is read');
  t.equal(stdout, `${FIXTURE_CHECKSUM}\n`, 'as the checksum API.md gives for the fixture');
  t.equal(stderr, '', 'with nothing said');
});

t.test('an answer that is no version prints nothing', async t => {
  for (const [ what, input, problem ] of [
    [ 'an error',     '{"error":{"code":"NOT_FOUND","message":"no validated registry version with that id"}}',
      'the answer is an error: NOT_FOUND, no validated registry version with that id' ],
    [ 'not JSON',     '<html>',              'the answer is not JSON' ],
    [ 'no networks',  '{"registryVersion":{}}', 'the answer is no registry version' ],
  ] as const) {
    const { status, stdout, stderr } = run(input);
    t.equal(status, 1, `${what} is refused`);
    t.equal(stdout, '', 'and nothing is printed');
    t.equal(stderr.trim(), problem, 'with what it is');
  }
});
