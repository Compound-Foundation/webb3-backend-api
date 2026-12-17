import type { RegistryActivationV1, RegistrySnapshotV1 } from '../../lib/model/comet-registry.js';

import { messageDigest, recoverSigner } from './approval-message.js';
import type { ApprovalSigner } from './config.js';
import { SERVED_SCHEMA_VERSIONS, servedChecksum } from './served-form.js';

/*
 * The check a version passes whenever it is served: the signed approval that
 * last switched it on is this environment's, of this version and of exactly
 * the networks served, and both its signatures recover to the administrators
 * of the list, or of the list before an administrator change. It reads
 * nothing: the approval comes with the pointer, from D1 or, during an
 * outage, from the pointer record in KV, and Turnkey is never asked.
 *
 * D1 holds no rule a signature can be checked by, so whoever can write to it
 * could switch a version on with signatures that prove nothing; this is what
 * refuses to serve that version. In `enforce` a version that fails is not
 * served at all; in `report` it is, and the failure is logged, for the move
 * from approvals that carry no signatures to those that do.
 */
type ServeCheck = {
  environment: string,
  mode:        'enforce' | 'report',
  // the administrators of the list, and of the list before a change while one lasts; none while the list is unset or invalid
  lists:       ApprovalSigner[][],
};

/*
 * The served checksum of a snapshot, computed once per snapshot object: an
 * isolate builds a new object with each hydration out of D1 and each read
 * of KV, and each is checked again.
 */
const servedChecksums = new WeakMap<RegistrySnapshotV1, Promise<string>>();

function servedChecksumOf(snapshot: RegistrySnapshotV1): Promise<string> {
  let checksum = servedChecksums.get(snapshot);
  if (checksum === undefined) {
    checksum = servedChecksum(snapshot.networks);
    servedChecksums.set(snapshot, checksum);
  }
  return checksum;
}

/*
 * Why a version, served as `snapshot`, does not pass with `activation`, the
 * approval that last switched it on, or null when it passes.
 */
async function activationFailure(
  snapshot: RegistrySnapshotV1,
  activation: RegistryActivationV1 | null,
  check: ServeCheck,
): Promise<string | null> {
  if (activation === null) {
    return `the version was not switched on with signed approval`;
  }
  const { message, signatures } = activation;
  if (message.environment !== check.environment) {
    return `its approval is of the environment ${message.environment}`;
  }
  if (message.versionId !== snapshot.registryVersion.id) {
    return `its approval is of the version ${message.versionId}`;
  }
  if (!SERVED_SCHEMA_VERSIONS.has(message.schemaVersion)) {
    return `its approval names the served form ${message.schemaVersion}, which this release cannot compute`;
  }
  let served: string;
  try {
    served = await servedChecksumOf(snapshot);
  } catch {
    return `its served form has no checksum`;
  }
  if (message.servedChecksum !== `0x${served}`) {
    return `its approval is of other networks than those served`;
  }
  const digest    = messageDigest(message);
  const recovered = signatures.map(signature => recoverSigner(digest, signature));
  const signedBy  = (list: ApprovalSigner[]): boolean =>
    signatures.length === list.length && list.every(signer => recovered.includes(signer.address));
  if (check.lists.length === 0) {
    return `no list of administrators is configured`;
  }
  return check.lists.some(signedBy) ? null : `its signatures are not those of the administrators`;
}

/*
 * When this isolate last logged a version that failed, per version: a
 * version that fails fails on every request, and once a minute says so.
 */
const reported = new Map<string, number>();

const REPORT_EVERY_MS = 60_000;

function reportFailure(
  debug: { error: (...parameters: unknown[]) => unknown } | undefined,
  versionId: string,
  mode: ServeCheck['mode'],
  reason: string,
  at: number = Date.now(),
): void {
  const last = reported.get(versionId);
  if (last !== undefined && at - last < REPORT_EVERY_MS) {
    return;
  }
  reported.set(versionId, at);
  debug?.error(`registry serve check failed`, { versionId, mode, reason });
}

export type { ServeCheck };
export { activationFailure, reportFailure };
