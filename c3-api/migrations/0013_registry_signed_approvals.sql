-- Approvals signed by the administrators.
--
-- A version is switched on once both administrators of the environment have
-- signed one message about it, each with the key of their own Turnkey
-- sub-organization (src/registry/approval-message.ts). The signatures stay in
-- Turnkey until an activation uses them: the activation then writes the
-- message and both signatures into its approval, in the batch that writes the
-- activation itself, so an approval row exists only for a move that used it.
-- The worker checks the signatures again whenever it serves the version.
--
-- A version's served checksum is what the message names: the checksum of
-- the served form of its networks (src/registry/served-form.ts), recorded
-- when the version is validated, with the number of the form. A version
-- validated before this migration has neither, and the worker computes the
-- checksum from its rows where it needs it.
--
-- The release before this migration writes approvals that carry no
-- signatures, and is live between this migration and the deploy that
-- follows. Its writes name their columns, so the new columns stay NULL for
-- it, and the new activation trigger acts only from the first signed
-- approval on, as 0011's triggers acted from the first approval: until then
-- that release works as it did. From the first signed approval on, an
-- activation needs a signed approval; a release from before this migration
-- deployed again then switches nothing on, and is answered as an activation
-- without an approval is. Rollbacks need no approval, and are as they were.
--
-- SQL cannot check a signature, so a row written here by other means than
-- the worker's activation proves nothing by itself: the serve check recovers
-- the signatures again and serves only what both administrators signed.
--
-- Conventions follow 0001: every statement ends with a semicolon at the end
-- of a line, every trigger body ends with a line containing only END followed
-- by a semicolon, and D1 always enforces foreign keys.

ALTER TABLE registry_versions ADD COLUMN served_checksum TEXT CHECK (
  served_checksum IS NULL OR (length(served_checksum) = 64 AND served_checksum NOT GLOB '*[^0-9a-f]*')
);

ALTER TABLE registry_versions ADD COLUMN served_schema_version INTEGER CHECK (
  served_schema_version IS NULL OR served_schema_version >= 1
);

-- the message as JSON, and the signatures of it: [{ signer, signature, turnkeyActivityId }, …], ordered by signer
ALTER TABLE registry_approvals ADD COLUMN message TEXT CHECK (message IS NULL OR json_valid(message));

ALTER TABLE registry_approvals ADD COLUMN signatures TEXT CHECK (
  signatures IS NULL OR (json_valid(signatures) AND json_type(signatures) = 'array' AND json_array_length(signatures) >= 2)
);

CREATE TRIGGER registry_approvals_signed_whole
BEFORE INSERT ON registry_approvals
WHEN (NEW.message IS NULL) <> (NEW.signatures IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'a signed registry approval carries its message and its signatures together');
END;

-- From the first signed approval on, an activation's approval is a signed
-- one. 0012's trigger still holds every other rule of an approval. The
-- message starts as 0011's does, by which src/registry/repository.ts
-- (writeMove) knows a refusal.
CREATE TRIGGER registry_activations_activate_requires_signed_approval
BEFORE INSERT ON registry_activations
WHEN NEW.action = 'activate'
  AND EXISTS (SELECT 1 FROM registry_approvals WHERE signatures IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM registry_approvals WHERE id = NEW.approval_id AND signatures IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'an activation requires an approval of its version by another name, in force, and signed by the approvers');
END;
