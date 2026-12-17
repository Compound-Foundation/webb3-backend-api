import { readFileSync } from 'node:fs';

import type { NetworkV1 } from '../lib/model/comet-registry.js';
import { servedChecksum } from '../src/registry/served-form.js';

/*
 * The checksum of what a version serves, as the message the administrators
 * sign names it (`servedChecksum`, API.md, "Signed activations"): computed
 * from the version as GET /registry/v1/versions/{version_id} serves it, by
 * the worker's own projection (src/registry/served-form.ts). Step 5 of the
 * bring-up in REGISTRY_RUNBOOK.md compares it with the message to sign, so
 * that an administrator signs only for the bytes they can read.
 *
 *   curl -sS "$API/registry/v1/versions/$V" | node dist/scripts/served-checksum.js
 *
 * It reads the answer from its standard input and prints `0x` and the
 * checksum. An answer that is no version, such as an error, is refused, and
 * nothing is printed.
 */
function refuse(problem: string): never {
  console.error(problem);
  process.exit(1);
}

let answer: unknown;
try {
  answer = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  refuse('the answer is not JSON');
}

const version = (typeof(answer) === 'object' && answer !== null ? answer : {}) as {
  networks?: unknown,
  error?:    { code?: unknown, message?: unknown },
};
if (!Array.isArray(version.networks)) {
  refuse(version.error === undefined
    ? 'the answer is no registry version'
    : `the answer is an error: ${String(version.error.code)}, ${String(version.error.message)}`);
}

try {
  process.stdout.write(`0x${await servedChecksum(version.networks as NetworkV1[])}\n`);
} catch (error) {
  refuse(`the version has no served form: ${error instanceof Error ? error.message : String(error)}`);
}
