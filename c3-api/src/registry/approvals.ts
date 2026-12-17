import type { Address } from '../../lib/model/comet-registry.js';

import type { RegistryActivationMessageV1 } from './approval-message.js';
import type { ApprovalSigner } from './config.js';
import { SERVED_SCHEMA_VERSIONS } from './served-form.js';
import { CLOCK_SKEW_SECONDS } from './turnkey-reader.js';
import type { SignedMessage } from './turnkey-reader.js';

/*
 * When a signed message can switch its version on: the rules every reader of
 * the signatures asks, in one place, the hash route that offers a message to
 * sign, the version listing's stage, and the activation that uses one.
 *
 * A message is in force while it is this environment's, of this version and
 * of what the version serves, its validity is no longer than the TTL, it has
 * not ended, it was issued after the version was last switched on, no
 * activation has used it, and the version it replaces is the one on. Going
 * back to a version and forward again is a new decision, which needs a new
 * message: one issued before the move, signed in advance, does not count.
 */
type MessageFacts = {
  environment:    string,
  versionId:      string,
  /*
   * The version's served checksum, 64 hex digits without `0x`, and the
   * number of its form; null for a version validated before served
   * checksums were recorded, which the version listing does not compute.
   * The hash route and the activation compute it from the rows.
   */
  servedChecksum: string | null,
  schemaVersion:  number,
  ttlSeconds:     number,
  // the instant of the request, in milliseconds
  at:             number,
  // the version on, null for none
  active:         string | null,
  // when a move last switched the version on, null for never
  lastMovedAt:    string | null,
  // whether an activation has used the message with this digest
  used:           (digest: string) => boolean,
};

/*
 * Why a message is not in force, as an activation answers it: a message that
 * is not of this version as it is, a mismatch, names the field; one that
 * ended, was overtaken or was used needs signing again; one made against
 * another version than the one on now needs reviewing again.
 */
type Refusal = { inForce: false, code: 'APPROVAL_MISMATCH' | 'APPROVAL_REQUIRED' | 'CANDIDATE_STATE_CONFLICT', reason: string };

type Standing = { inForce: true } | Refusal;

function seconds(at: number): number {
  return Math.floor(at / 1000);
}

function standingOf(digest: string, message: RegistryActivationMessageV1, facts: MessageFacts): Standing {
  const mismatch = (field: keyof RegistryActivationMessageV1, why: string): Standing =>
    ({ inForce: false, code: 'APPROVAL_MISMATCH', reason: `the signed message's ${field} ${why}` });
  if (message.environment !== facts.environment) {
    return mismatch('environment', `is ${message.environment}, not ${facts.environment}`);
  }
  if (message.versionId !== facts.versionId) {
    return mismatch('versionId', `is ${message.versionId}, not ${facts.versionId}`);
  }
  if (!SERVED_SCHEMA_VERSIONS.has(message.schemaVersion) || message.schemaVersion !== facts.schemaVersion) {
    return mismatch('schemaVersion', `is ${message.schemaVersion}, not ${facts.schemaVersion}`);
  }
  if (facts.servedChecksum !== null && message.servedChecksum !== `0x${facts.servedChecksum}`) {
    return mismatch('servedChecksum', `is not the checksum of what version ${facts.versionId} serves`);
  }
  if (message.issuedAt >= message.notAfter) {
    return mismatch('notAfter', `is not after its issuedAt`);
  }
  if (message.issuedAt > seconds(facts.at) + CLOCK_SKEW_SECONDS) {
    return mismatch('issuedAt', `is ahead of the worker's clock`);
  }
  if (message.notAfter - message.issuedAt > facts.ttlSeconds) {
    return mismatch('notAfter', `is more than ${facts.ttlSeconds} seconds after its issuedAt`);
  }
  return lapsedRefusal(digest, message, facts) ?? { inForce: true };
}

/*
 * The rules a message of the version stops meeting as time passes and the
 * registry moves: it has not ended, it was issued after the version was last
 * switched on, no activation has used it, and the version it replaces is the
 * one on. null while it meets them. An activation asks them again against the
 * moves it reads right before it writes (activateVersion), which is what
 * holds when another move lands between the two reads.
 */
function lapsedRefusal(
  digest: string,
  message: RegistryActivationMessageV1,
  facts: Pick<MessageFacts, 'versionId' | 'at' | 'active' | 'lastMovedAt' | 'used'>,
): Refusal | null {
  if (message.notAfter <= seconds(facts.at)) {
    return { inForce: false, code: 'APPROVAL_REQUIRED', reason: `the signed message ended at ${new Date(message.notAfter * 1000).toISOString()}; sign a new one` };
  }
  if (facts.lastMovedAt !== null && message.issuedAt * 1000 <= Date.parse(facts.lastMovedAt)) {
    return {
      inForce: false,
      code:    'APPROVAL_REQUIRED',
      reason:  `the signed message was issued before version ${facts.versionId} was last switched on, at ${facts.lastMovedAt}; sign a new one`,
    };
  }
  if (facts.used(digest)) {
    return { inForce: false, code: 'APPROVAL_REQUIRED', reason: `an activation has used the signed message ${digest} already; sign a new one` };
  }
  if ((message.previousVersionId === '' ? null : message.previousVersionId) !== facts.active) {
    return {
      inForce: false,
      code:    'CANDIDATE_STATE_CONFLICT',
      reason:  `the signed message replaces ${message.previousVersionId === '' ? 'no version' : message.previousVersionId}, `
        + `and ${facts.active ?? 'no version'} is on now; review the changes again and sign a new message`,
    };
  }
  return null;
}

// whether each administrator of the list signed a message
function signedByAll(message: SignedMessage, signers: ApprovalSigner[]): boolean {
  return signers.every(signer => message.signatures.some(signature => signature.signer === signer.address));
}

// newest first by issuedAt, then the lowest digest, so every reader picks the same of two
function newestFirst(left: SignedMessage, right: SignedMessage): number {
  return right.message.issuedAt - left.message.issuedAt || (left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0);
}

/*
 * The message an activation of the version uses: the newest of it that every
 * administrator of the list signed and that is in force, which is the one
 * the hash route offered them. When every administrator signed one but none
 * is in force, why the newest of those is not; when nobody signed one, or
 * one did alone, the addresses that signed the newest message of it, for
 * the refusal to name.
 */
function messageToActivate(
  messages: SignedMessage[],
  facts: MessageFacts,
  signers: ApprovalSigner[],
): { message: SignedMessage } | { refused: Refusal } | { signedNewest: Address[] } {
  const ofVersion = messages.filter(message => message.message.versionId === facts.versionId).sort(newestFirst);
  const complete  = ofVersion
    .filter(message => signedByAll(message, signers))
    .map(message => ({ message, standing: standingOf(message.digest, message.message, facts) }));
  if (complete.length === 0) {
    return { signedNewest: ofVersion[0]?.signatures.map(signature => signature.signer) ?? [] };
  }
  const inForce = complete.find(({ standing }) => standing.inForce);
  if (inForce !== undefined) {
    return { message: inForce.message };
  }
  return { refused: complete[0]!.standing as Refusal };
}

/*
 * The message the hash route offers to sign, of those in force: the one with
 * the most signatures, then the newest. null when none of the version is in
 * force, and a new message is to be built.
 */
function messageToSign(messages: SignedMessage[], facts: MessageFacts): SignedMessage | null {
  return messages
    .filter(message => standingOf(message.digest, message.message, facts).inForce)
    .sort((left, right) => right.signatures.length - left.signatures.length || newestFirst(left, right))[0] ?? null;
}

/*
 * A new message of the version, issued at the request's instant and in force
 * for the TTL after it, against the version on. A message counts only once
 * issued after the version was last switched on, so one built in the second
 * of that move is issued the second after it: within the clock skew a
 * message may be ahead by.
 */
function newMessage(facts: MessageFacts & { servedChecksum: string }): RegistryActivationMessageV1 {
  const moved    = facts.lastMovedAt === null ? 0 : seconds(Date.parse(facts.lastMovedAt)) + 1;
  const issuedAt = Math.max(seconds(facts.at), moved);
  return {
    environment:       facts.environment,
    versionId:         facts.versionId,
    schemaVersion:     facts.schemaVersion,
    servedChecksum:    `0x${facts.servedChecksum}`,
    previousVersionId: facts.active ?? '',
    issuedAt,
    notAfter:          issuedAt + facts.ttlSeconds,
  };
}

/*
 * Where a validated version that is not on stands with its signatures, as the
 * version listing says it: `approved` once every administrator signed a
 * message of it in force, `signing` once one did, and null for neither.
 */
function signedStage(messages: SignedMessage[], facts: MessageFacts, signers: ApprovalSigner[]): 'approved' | 'signing' | null {
  const inForce = messages.filter(message =>
    message.message.versionId === facts.versionId && standingOf(message.digest, message.message, facts).inForce);
  if (inForce.some(message => signedByAll(message, signers))) {
    return 'approved';
  }
  return inForce.length > 0 ? 'signing' : null;
}

export type { MessageFacts, Refusal, Standing };

export { lapsedRefusal, messageToActivate, messageToSign, newMessage, signedByAll, signedStage, standingOf };
