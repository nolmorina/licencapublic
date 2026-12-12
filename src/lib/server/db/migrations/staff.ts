/**
 * Staff accounts of the Chamber office: accounts, sessions, the audit log and pending two-person
 * actions. Ids 0001-0999. Never edit an applied migration: add a new one.
 */
import type { Migration } from "./index";

export const STAFF_MIGRATIONS: readonly Migration[] = [
  {
    id: "0001_staff_accounts",
    sql: `
CREATE TABLE staff_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9._-]{2,39}$'),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 80),
  chamber text NOT NULL CHECK (chamber IN ('oik', 'omk')),
  role text NOT NULL CHECK (role IN ('officer', 'registrar', 'admin')),
  -- scrypt$N$r$p$salt$hash (base64url); the parameters travel with the hash.
  password_hash text NOT NULL,
  -- True while the password is an initial one (set by an admin or a script): it must be changed.
  must_change_password boolean NOT NULL DEFAULT true,
  -- AES-256-GCM ciphertexts (v1.iv.tag.data) of the TOTP secret: confirmed, and offered during enrolment.
  totp_secret text,
  totp_pending text,
  -- The last accepted 30-second step: a code can never be used twice.
  totp_last_step bigint,
  disabled boolean NOT NULL DEFAULT false,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staff_sessions (
  -- SHA-256 of the cookie's token; the token itself is never stored.
  token_hash bytea PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES staff_accounts(id) ON DELETE CASCADE,
  -- password: must change the initial password; enrol: must set up two-factor;
  -- code: must give the authenticator code; active: signed in.
  stage text NOT NULL CHECK (stage IN ('password', 'enrol', 'code', 'active')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX staff_sessions_account ON staff_sessions (account_id);

CREATE TABLE staff_audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  -- Null for the system actor and for a sign-in under a username that does not exist.
  account_id uuid REFERENCES staff_accounts(id) ON DELETE SET NULL,
  username text,
  chamber text CHECK (chamber IN ('oik', 'omk')),
  action text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  licence_id text,
  licence_number text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX staff_audit_chamber_at ON staff_audit (chamber, at DESC, id DESC);

CREATE TABLE staff_pending_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chamber text NOT NULL CHECK (chamber IN ('oik', 'omk')),
  kind text NOT NULL CHECK (kind IN ('revoke', 'withdraw')),
  -- The licence's TAR id as the office sent it, and a spelling-independent key (chain:contract).
  licence_id text NOT NULL,
  licence_key text NOT NULL,
  licence_number text NOT NULL,
  -- The inputs of the action: {"reason": ...} for a revocation, {"category": ...} for a withdrawal.
  input jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'executing', 'approved', 'failed', 'rejected', 'cancelled', 'expired')),
  proposed_by uuid NOT NULL REFERENCES staff_accounts(id),
  proposed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_by uuid REFERENCES staff_accounts(id),
  decided_at timestamptz,
  -- What the execution produced: {"version": n} / {"notice": id} or {"error": code}.
  result jsonb
);
-- One open action per licence at a time.
CREATE UNIQUE INDEX staff_pending_one_per_licence ON staff_pending_actions (licence_key) WHERE state IN ('pending', 'executing');
CREATE INDEX staff_pending_chamber ON staff_pending_actions (chamber, state, proposed_at DESC);
`,
  },
  {
    id: "0002_credentials_wait_and_retired_numbers",
    sql: `
-- When an administrator last handed out this account's credentials through the office (account
-- created, password reset, two-factor reset). Null when only the staff script (operator's shell) or
-- the owner set them. An account whose credentials an admin issued less than 24 hours ago may not
-- propose or approve a two-person action: one admin cannot sign in as two registrars at once.
ALTER TABLE staff_accounts ADD COLUMN credentials_issued_by_admin_at timestamptz;

-- The numbers of withdrawn licences are looked up here before a number is issued again.
CREATE INDEX staff_audit_licence_number ON staff_audit (chamber, licence_number) WHERE outcome = 'success' AND licence_number IS NOT NULL;
`,
  },
  {
    id: "0003_account_actions_and_corrections",
    sql: `
-- Account changes that give power (decided 2026-11-26): one administrator proposes, a different one
-- approves; neither is the account concerned. Disabling is not here: one administrator, at once.
CREATE TABLE staff_account_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chamber text NOT NULL CHECK (chamber IN ('oik', 'omk')),
  kind text NOT NULL CHECK (kind IN ('create', 'role', 'enable', 'reset_password', 'reset_totp')),
  -- The account concerned; null for 'create' until the account exists (then set on approval).
  target_id uuid REFERENCES staff_accounts(id),
  target_username text NOT NULL CHECK (target_username ~ '^[a-z0-9][a-z0-9._-]{2,39}$'),
  -- create: {"displayName", "role"}; role: {"role", "fromRole"}; otherwise {}. Never a password.
  input jsonb NOT NULL DEFAULT '{}'::jsonb,
  state text NOT NULL CHECK (state IN ('pending', 'approved', 'failed', 'rejected', 'cancelled', 'expired')),
  proposed_by uuid NOT NULL REFERENCES staff_accounts(id),
  proposed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_by uuid REFERENCES staff_accounts(id),
  decided_at timestamptz,
  -- {"account": id} when approved, {"error": code} when failed. Never a password.
  result jsonb
);
-- One open action per account (or username asked for) at a time.
CREATE UNIQUE INDEX staff_account_actions_one_per_target ON staff_account_actions (chamber, target_username) WHERE state = 'pending';
CREATE INDEX staff_account_actions_chamber ON staff_account_actions (chamber, state, proposed_at);

-- Corrections of a licence take two people too: an officer or registrar proposes, a registrar approves.
ALTER TABLE staff_pending_actions DROP CONSTRAINT staff_pending_actions_kind_check;
ALTER TABLE staff_pending_actions ADD CONSTRAINT staff_pending_actions_kind_check CHECK (kind IN ('revoke', 'withdraw', 'amend'));

-- The chamber's recent account changes (the administrators' activity list).
CREATE INDEX staff_audit_staff_actions ON staff_audit (chamber, at DESC) WHERE action LIKE 'staff.%';
`,
  },
  {
    id: "0004_split_initial_password",
    sql: `
-- An initial password issued through the office has two parts (decided 2026-11-26): part 1 is made at
-- the proposal and shown to the proposer once; part 2 at the approval, shown to the approver once.
-- Part 1 waits here until then, AES-256-GCM sealed under the app secret (v1.iv.tag.data, the
-- action's id bound as associated data), and is deleted when the action leaves 'pending' for any
-- reason. Never in clear, never in the audit log.
ALTER TABLE staff_account_actions ADD COLUMN password_part1 text;
ALTER TABLE staff_account_actions ADD CONSTRAINT staff_account_actions_part1_pending CHECK (password_part1 IS NULL OR state = 'pending');
`,
  },
  {
    id: "0005_disable_admin_by_two",
    sql: `
-- Disabling an ADMINISTRATOR takes two administrators (decided 2026-11-26): one proposes, a different
-- one approves, never the administrator concerned. Officers and registrars are still disabled at once.
ALTER TABLE staff_account_actions DROP CONSTRAINT staff_account_actions_kind_check;
ALTER TABLE staff_account_actions ADD CONSTRAINT staff_account_actions_kind_check
  CHECK (kind IN ('create', 'role', 'enable', 'reset_password', 'reset_totp', 'disable'));
`,
  },
  {
    id: "0006_code_lock_and_approval_step",
    sql: `
-- Lockout split in two (2026-11-27). failed_attempts / locked_until now count PASSWORD failures only:
-- anyone who reaches the sign-in form can push them up, so they stop new password sign-ins and
-- nothing else. Wrong AUTHENTICATOR codes (sign-in code, enrolment, approvals) are counted here; only
-- someone who already holds the password or a signed-in session can make them. An approval checks
-- only this lock, so a signed-in registrar keeps working while strangers hammer the password form.
ALTER TABLE staff_accounts ADD COLUMN code_failed_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE staff_accounts ADD COLUMN code_locked_until timestamptz;
-- The last 30-second step accepted for an APPROVAL. totp_last_step stays the sign-in's (and the
-- enrolment's): a code that signed in may still approve ONCE in the same step, a code never approves
-- twice, and a code that approved never signs in.
ALTER TABLE staff_accounts ADD COLUMN totp_approval_step bigint;
`,
  },
  {
    id: "0007_measure_proposals",
    sql: `
-- Measures of a chamber's Ethical Council take two registrars (decided 2026-11-27): one proposes, a
-- different one approves. The proposal's input holds the measure's category in clear until and after
-- it closes; the record itself, in the chamber's Registry, is encrypted.
ALTER TABLE staff_pending_actions DROP CONSTRAINT staff_pending_actions_kind_check;
ALTER TABLE staff_pending_actions ADD CONSTRAINT staff_pending_actions_kind_check CHECK (kind IN ('revoke', 'withdraw', 'amend', 'measure'));
`,
  },
  {
    id: "0008_measure_index",
    sql: `
-- The measure index (2026-11-27): a second, independent trace of every measure record the app
-- created, so that a record whose files are deleted from the Registry's store is noticed (the chain
-- protects a record against change, not against removal from the store). Checked against the chain
-- by measure-service.ts (assertMeasuresComplete): a row counts only while its address on the CURRENT
-- chain holds a contract whose version 1 checksum is first_checksum; rows from a wiped chain are
-- ignored. No stage, no category: the record itself says those, encrypted. Not the audit log, on
-- purpose: a security check must not depend on a log whose details are whitelisted.
CREATE TABLE staff_measure_index (
  chamber text NOT NULL,
  licence_key text NOT NULL,
  licence_id text NOT NULL,
  measure_id text NOT NULL,
  first_checksum text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (measure_id, first_checksum)
);
CREATE INDEX staff_measure_index_licence ON staff_measure_index (chamber, licence_key);
`,
  },
  {
    id: "0009_issue_proposals",
    sql: `
-- Issuing a NEW licence takes two people (decided 2026-11-27): an officer or registrar proposes one
-- licence or a batch (kind 'issue', input {"licences": [IssueInput, ...]}), a different registrar
-- approves. There is no licence TAR id before issuing, so for this kind licence_id and licence_key
-- are NULL; licence_number holds the number when the proposal has exactly one licence, NULL for a
-- batch. Every other kind keeps all three NOT NULL (the CHECK below), and the unique index
-- "one open action per licence" (on licence_key) is unchanged: NULL keys never collide.
ALTER TABLE staff_pending_actions DROP CONSTRAINT staff_pending_actions_kind_check;
ALTER TABLE staff_pending_actions ADD CONSTRAINT staff_pending_actions_kind_check CHECK (kind IN ('revoke', 'withdraw', 'amend', 'measure', 'issue'));
ALTER TABLE staff_pending_actions ALTER COLUMN licence_id DROP NOT NULL;
ALTER TABLE staff_pending_actions ALTER COLUMN licence_key DROP NOT NULL;
ALTER TABLE staff_pending_actions ALTER COLUMN licence_number DROP NOT NULL;
ALTER TABLE staff_pending_actions ADD CONSTRAINT staff_pending_actions_licence_check CHECK (
  CASE WHEN kind = 'issue' THEN licence_id IS NULL AND licence_key IS NULL
       ELSE licence_id IS NOT NULL AND licence_key IS NOT NULL AND licence_number IS NOT NULL END
);
ALTER TABLE staff_pending_actions ADD CONSTRAINT staff_pending_actions_issue_input CHECK (
  kind <> 'issue' OR (jsonb_typeof(input->'licences') = 'array' AND jsonb_array_length(input->'licences') >= 1)
);

-- The licence numbers named by OPEN (pending or executing) issue proposals: a number may be in at
-- most one open issue proposal of its chamber (the unique index; a second proposal naming it is
-- refused pending_exists). The rows of an action are deleted by the trigger below as soon as it
-- leaves pending/executing, whatever closes it (approval, failure, rejection, cancellation, expiry,
-- the stuck-execution sweep). The numbers stay in the action's input for the record.
CREATE TABLE staff_pending_issue_numbers (
  pending_id uuid NOT NULL REFERENCES staff_pending_actions(id) ON DELETE CASCADE,
  chamber text NOT NULL CHECK (chamber IN ('oik', 'omk')),
  licence_number text NOT NULL,
  PRIMARY KEY (pending_id, licence_number)
);
CREATE UNIQUE INDEX staff_pending_issue_numbers_open ON staff_pending_issue_numbers (chamber, licence_number);

CREATE FUNCTION staff_pending_release_numbers() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state NOT IN ('pending', 'executing') THEN
    DELETE FROM staff_pending_issue_numbers WHERE pending_id = NEW.id;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER staff_pending_release_numbers AFTER UPDATE OF state ON staff_pending_actions
  FOR EACH ROW EXECUTE FUNCTION staff_pending_release_numbers();

-- A chamber's issue proposals, newest first (GET /api/issuer/pending?kind=issue).
CREATE INDEX staff_pending_kind ON staff_pending_actions (chamber, kind, proposed_at DESC);
`,
  },
  {
    id: "0010_session_second_factor",
    sql: `
-- False for a session that became active WITHOUT an authenticator code, under the local test switch
-- DEV_NO_AUTHENTICATOR (src/lib/server/auth/second-factor.ts). Such a session is refused and
-- deleted at its first request after the switch is off (readSession), and its audit rows carry
-- secondFactor "off". Every existing session passed the code step (or is not yet active): true.
ALTER TABLE staff_sessions ADD COLUMN second_factor boolean NOT NULL DEFAULT true;
ALTER TABLE staff_sessions ADD CONSTRAINT staff_sessions_second_factor_check CHECK (second_factor OR stage = 'active');
`,
  },
  {
    id: "0011_standing_index",
    sql: `
-- The certificate index (2026-11-28): a second trace of every good-standing certificate the app
-- issued, so that a certificate the Registry's search does not return (its files deleted from the
-- store, a damaged index file, a search that ran while another process rewrote the Registry's index)
-- is noticed before a measure is recorded: a measure must cancel every issued certificate of the
-- licence, and a certificate the search missed would stay current. Checked against the chain by
-- standing-service.ts (standingOf, on every call): a row whose address on the CURRENT chain holds a
-- contract whose version 1 checksum is first_checksum, but which the search did not return, refuses
-- the call (stored_record_mismatch); rows from a wiped chain (no contract there, or another first
-- checksum) are ignored. Per CHAMBER on purpose, with NO licence reference and nothing else about the
-- certificate: this database must not tie a certificate to its licence. So a missing certificate of
-- any licence stops the chamber's certificate and measure work until it is resolved.
CREATE TABLE staff_standing_index (
  chamber text NOT NULL CHECK (chamber IN ('oik', 'omk')),
  certificate_id text NOT NULL,
  first_checksum text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (certificate_id, first_checksum)
);
CREATE INDEX staff_standing_index_chamber ON staff_standing_index (chamber);
`,
  },
  {
    id: "0012_pending_chain_epoch",
    sql: `
-- Every two-person licence action belongs to one run of the chain (2026-11-28). A wipe of the chain
-- and the Registry stores keeps this database, and the local chain then gives the same contract
-- addresses, so the same TAR ids, to new records. chain_epoch is "eip155.<chain id>:<hash of block 1>"
-- (or "eip155.<chain id>:empty" before the chain's first block), from service.ts chainEpoch. The
-- office sees only rows of the current epoch; open rows of another epoch, and rows from before this
-- migration (NULL), are closed as expired with result.chainReset by pending.ts settleEpoch.
ALTER TABLE staff_pending_actions ADD COLUMN chain_epoch text;
`,
  },
];
