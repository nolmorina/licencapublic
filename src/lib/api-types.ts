/**
 * The shapes that cross between this application's server routes and its browser code.
 * Screens import from here and from `@/lib/client/api`; they never call the Registry directly.
 */
import type { IssuerId } from "./licence/profile";
import type { IssueInput, Profession, Specialty } from "./licence/types";
import type { TrustedIssuer } from "./licence/verify";
import type { RegistryFailure } from "./registry/errors";
import type { StaffRole } from "./server/auth/roles";
import type { WithdrawalCategory, WithdrawalSummary } from "./licence/withdrawal";
import type { MeasureAction, MeasureCategory, MeasureClosing } from "./licence/measure";
import type { AnchorStep, AnchoredLicence, AnchoredWithdrawal, LicenceSummary, OfficeRecord, WithdrawalRecord } from "./server/service";

export type {
  AnchorStep, AnchoredLicence, AnchoredWithdrawal, IssuerId, LicenceSummary, OfficeRecord, TrustedIssuer, WithdrawalCategory,
  WithdrawalRecord, WithdrawalSummary,
};

/** GET /api/config */
export interface PublicConfig {
  chainId: number;
  chainName: string;
  /** Where the browser reads the chain: a public node, or this app's read-only relay "/api/rpc". */
  rpcUrl: string;
  /** True when rpcUrl is this app's relay rather than a node the browser reaches by itself. */
  rpcRelayed: boolean;
  /** Block explorer base URL, or "" when there is none. */
  explorerUrl: string;
  /**
   * Trust anchors, one per issuer in a fixed order (oik, omk): its wallet and the TAR id of its
   * licence profile (null until that issuer's first licence registers it).
   */
  issuers: TrustedIssuer[];
  /** Base URL for links printed on certificates and in QR codes. "" means "use this page's origin". */
  publicBaseUrl: string;
}

/** GET /api/health */
export interface Health {
  /** Whether each issuer's own Registry answers. */
  registries: Record<IssuerId, boolean>;
  chain: boolean;
  /** True when the node answers for the configured chain id. */
  chainMatches: boolean;
  /** Each issuer's profile TAR id, or null before its first licence registers one. */
  profiles: Record<IssuerId, string | null>;
  /**
   * Whether each issuer's profile contract is owned by the wallet the app is configured with for
   * it (ISSUER_WALLET_ADDRESS*). False means the Registry signs with a different key, and every
   * record it anchors would verify as "untrusted". Null before a profile exists or when unreadable.
   */
  wallets: Record<IssuerId, boolean | null>;
  /** Whether the app's own database (staff accounts, audit log) answers. The verifier never needs it. */
  database: boolean;
  /** Settings the app cannot run with (for example a missing wallet address on a testnet). Empty when fine. */
  problems: string[];
}

/**
 * GET /api/tar/{id} and /api/tar/{id}/versions/{n}: one version, straight from whichever issuer's
 * Registry holds it. Which Registry served it is deliberately not part of the answer: who issued a
 * record is decided by verification on the chain, never by where it was found.
 */
export interface TarVersionDto {
  id: string;
  version: number;
  data: unknown;
  /** The Registry's claimed checksum. Display only. */
  checksum: string;
}

/**
 * What /api/tar/{id}, /api/tar/{id}/versions/{n} and the licence-number lookups answer for a
 * record whose Chamber withdrew it from public view (HTTP 410 for the TAR reads): the notice, never
 * the record. A browser still verifies the notice itself (GET /api/tar/{id}/withdrawal).
 */
export interface WithdrawnBody {
  error: "withdrawn";
  withdrawn: WithdrawalSummary;
}

/** GET /api/tar/{id}/withdrawal: the withdrawal notice this app holds for the record, unverified, or null. */
export interface WithdrawalNoticeDto {
  notice: (TarVersionDto & { id: string }) | null;
}

/** Error codes of this application's own API. Each has a translation under `errors.*`. */
export type ApiErrorCode =
  | RegistryFailure
  | "chain_unreachable"
  | "not_confirmed"      // written, but the checksum was not seen on-chain in time
  | "invalid_input"
  | "duplicate_licence"
  | "not_a_licence"
  | "stored_record_mismatch" // the Registry's copy does not match the contract; nothing was written
  | "transition_not_allowed"
  | "transition_validity"
  | "transition_no_change"
  | "unauthorised"
  | "withdrawn"            // the record was withdrawn from public view; it can no longer be changed
  | "wrong_wallet"         // anchored, but the contract is not the configured chamber wallet's: the Registry signs with another key
  | "setup_problem"        // the app's own state (data/state.json, the chamber's profile) needs an operator; nothing was written
  | "unexpected";

export interface ApiErrorBody {
  error: ApiErrorCode;
  /**
   * For invalid_input: the fields that failed, e.g. ["holderName"]. A number, profession or
   * specialty that does not fit the issuer is reported here too ("licenceNumber", "profession",
   * "specialty"); `issuer` when the issuer itself is not one of ISSUER_IDS.
   */
  fields?: string[];
}

/**
 * 429 from a public read (`/api/rpc`, a GET under `/api/tar/`, `/api/register`) when one client sent
 * too many in a minute; `Retry-After` gives the seconds. Not an ApiErrorCode: the browser never
 * shows it as such. A record read or a notice read that gets it is a source that could not be read
 * (verdict `unverifiable`), a relay call a node that refused (`rpc_unreachable`), and a register
 * lookup `unexpected` ("try again").
 */
export interface RateLimitedBody {
  error: "rate_limited";
}

// --- Chamber office: staff accounts --------------------------------------------------------------

export type { ActorRole, Permission, StaffRole } from "./server/auth/roles";
export { STAFF_ROLES, can } from "./server/auth/roles";

/**
 * Error codes of the office's account, approval and audit endpoints, beyond ApiErrorCode. Each has
 * a translation under `issuer.errors.*`.
 */
export type StaffErrorCode =
  | "forbidden"            // signed in, but this role (or this chamber) may not do it
  | "invalid_credentials"  // username or password wrong (never says which)
  | "invalid_code"         // the authenticator code is wrong or expired
  | "code_used"            // a right code that was already used in this 30-second step: wait for the next one
  | "locked"               // too many failed attempts: try again later (`retryAfter` seconds)
  | "rate_limited"         // too many attempts from this client
  | "password_policy"      // `fields` names the rule: too_short, too_long, same_as_username, same_as_initial, same_as_current
  | "wrong_password"       // the current password, when changing it, is wrong
  | "username_taken"
  | "pending_exists"       // an action is already waiting for this licence, or for this account
  | "not_pending"          // the action was already decided, cancelled or expired
  | "own_proposal"         // the proposer cannot approve their own proposal
  | "credentials_recent"   // an admin issued this account's credentials less than CREDENTIALS_WAIT_HOURS ago: no two-person action yet
  | "proposer_inactive"    // the proposer has since been disabled or changed role: the action can only be rejected
  | "no_approver"          // nobody else in the chamber could approve this now: it is not recorded
  | "target_account"       // an account action cannot be approved by the account it is about (nor rejected, for a disable)
  | "below_minimum"        // the change would leave fewer than two active administrators (or registrars); below that, an administrator is disabled only by the operator's staff script
  | "not_allowed_now"      // the licence's state does not allow this action (revoked, withdrawn)
  | "own_account"          // an admin cannot disable or reset their own account here
  | "database_unavailable";

/**
 * Error codes of the measure and good-standing endpoints. Each needs a translation under `issuer.errors.*`.
 *  - not_in_good_standing (409): a certificate cannot be issued because the licence is not valid
 *    today (suspended, revoked, expired, not yet valid, withdrawn). Measures never cause it: a
 *    certificate STATES the measures in force (decided 2026-11-27).
 *  - registrar_required (409): a measure is in force on the licence, so the certificate would state
 *    it, and the caller (an officer) may not read measures: a registrar must issue it. In the audit
 *    log both refusals are recorded under the one neutral error `not_issued`.
 *  - measures_unreadable (503): the licence's measures could not be read in full (a Registry or the
 *    chain did not answer, or a measure record does not verify or does not open). Fails closed: no
 *    certificate is issued.
 * A measure action that does not fit the record (closed is final, a date in the future or before
 * the record's) answers `transition_not_allowed` / `transition_validity`; a measure record or a
 * certificate that is not the licence's or the chamber's answers `not_found`; cancelling a
 * certificate already cancelled answers `not_allowed_now`.
 */
export type RecordErrorCode = "not_in_good_standing" | "registrar_required" | "measures_unreadable";

export type OfficeErrorCode = ApiErrorCode | StaffErrorCode | RecordErrorCode;

export interface OfficeErrorBody {
  error: OfficeErrorCode;
  fields?: string[];
  /** For `locked` and `rate_limited`: seconds until another attempt is accepted. */
  retryAfter?: number;
}

/** Where a sign-in stands. Each stage allows only its own next step. */
export type SignInStage = "signed_out" | "password" | "enrol" | "code" | "active";

export interface StaffAccountDto {
  id: string;
  username: string;
  displayName: string;
  chamber: IssuerId;
  role: StaffRole;
  disabled: boolean;
  /** The initial password has not been changed yet. */
  mustChangePassword: boolean;
  totpEnrolled: boolean;
  /** Set while the account is locked after failed attempts. */
  lockedUntil: string | null;
  createdAt: string;
}

/** GET /api/issuer/session */
export interface StaffSession {
  stage: SignInStage;
  /** Present from the first step on (after a correct password). */
  account?: Pick<StaffAccountDto, "username" | "displayName" | "chamber" | "role">;
  /** The session's absolute end, while active. */
  expiresAt?: string;
  /**
   * True while the LOCAL TEST switch DEV_NO_AUTHENTICATOR is honoured (local chain, not published):
   * sign-in takes the password alone and approvals ask no code. Absent otherwise. In every answer,
   * signed out included, so the sign-in page can say so.
   */
  authenticatorOff?: true;
}

/**
 * GET /api/issuer/session?peek=1: how long this browser's session has left, read WITHOUT renewing it
 * (every other office call renews the 30 idle minutes). Seconds are whole, rounded down, counted by
 * the server's database clock at the moment of the answer. No session: `{ stage: "signed_out" }`.
 */
export interface StaffSessionPeek {
  stage: SignInStage;
  /** Whose session it is (another tab may have signed in as someone else). */
  username?: string;
  /** Seconds until the idle end; only while `active`. */
  idleSeconds?: number;
  /** Seconds until the absolute end: 8 hours after activation, or 10 minutes after the password step before that. */
  absoluteSeconds?: number;
}

/** POST /api/issuer/session/totp/setup: what the authenticator app needs. */
export interface TotpSetup {
  /** base32, shown as text for typing in by hand. */
  secret: string;
  /** otpauth://totp/... */
  uri: string;
  /** The same URI as a QR code: a data:image/svg+xml URL, generated by the server from the URI alone. */
  qrDataUrl: string;
}

/**
 * Account changes that give power take two administrators (decided 2026-11-26): one proposes, a
 * different one approves with a current authenticator code, and neither is the account concerned.
 * Disabling an ADMINISTRATOR is one of them (`disable`); disabling an officer or a registrar is not:
 * it takes one administrator and happens at once.
 */
export type StaffActionKind = "create" | "role" | "enable" | "reset_password" | "reset_totp" | "disable";
export type StaffActionState = "pending" | "approved" | "failed" | "rejected" | "cancelled" | "expired";

export interface StaffPerson {
  id: string;
  username: string;
  displayName: string;
}

export interface StaffActionDto {
  id: string;
  chamber: IssuerId;
  kind: StaffActionKind;
  /**
   * The account concerned. For `create` it does not exist until approval: `id` is null and the
   * rest is what was asked for. `role` is the account's role now (for `create`, the role asked for).
   */
  target: { id: string | null; username: string; displayName: string; role: StaffRole };
  /** `role` only: the role the account would get. */
  newRole?: StaffRole;
  state: StaffActionState;
  proposedBy: StaffPerson;
  proposedAt: string;
  expiresAt: string;
  decidedBy: StaffPerson | null;
  decidedAt: string | null;
  /** `failed` only: why (an OfficeErrorCode, for example `username_taken`). */
  error?: string;
  /** While pending: how many active administrators could approve it now (not the proposer, not the account itself). */
  approvers: number;
}

/** GET /api/issuer/staff. */
export interface StaffOverview {
  accounts: StaffAccountDto[];
  /** The chamber's pending account actions, oldest first. */
  actions: StaffActionDto[];
}

/**
 * An initial password issued through the office (new account, password reset) is made of two parts
 * so that no single administrator ever knows it (decided 2026-11-26, after the independent review):
 * PART 1 goes to the PROPOSER, in the answer to the proposal; PART 2 goes to the APPROVER, in the
 * answer to the approval. Each is shown once and never stored in clear. Each part is two groups of
 * five characters ("abcde-fghij"); the password is part 1, a hyphen, part 2. Both administrators
 * hand their part to the owner in person, who types them in that order at the first sign-in.
 */
export interface PasswordPart {
  part: 1 | 2;
  value: string;
}

/** POST /api/issuer/staff (201) and POST /api/issuer/staff/{id} for a proposal (202). */
export interface StaffProposed {
  action: StaffActionDto;
  /** `create` and `reset_password` only: the proposer's part 1. */
  passwordPart?: PasswordPart;
}

/** POST /api/issuer/staff/actions/{id}/approve. */
export interface StaffActionApproved {
  action: StaffActionDto;
  account: StaffAccountDto;
  /** `create` and `reset_password` only: the approver's part 2. */
  passwordPart?: PasswordPart;
}

export interface AuditEntryDto {
  id: string;
  at: string;
  username: string | null;
  chamber: IssuerId | null;
  action: string;
  outcome: "success" | "failure" | "denied";
  licenceId: string | null;
  licenceNumber: string | null;
  details: Record<string, string | number | boolean | null>;
}

export interface AuditPage {
  entries: AuditEntryDto[];
  page: number;
  pageSize: number;
  total: number;
}

/**
 * The kinds of two-person licence actions. `issue` (decided 2026-11-27): a NEW licence, or a batch of
 * them, proposed by an officer or registrar and approved by a different registrar; nothing is written
 * to a Registry before the approval.
 */
export type PendingKind = "revoke" | "withdraw" | "amend" | "measure" | "issue";

/**
 * One row of an `issue` action's result, in the order of `input.licences` (`index`). Issued: `id`
 * (the new licence's TAR id), `version` (1). Not issued: `error` (an OfficeErrorCode, e.g.
 * `duplicate_licence`, `registry_unreachable`); `attempted: false` when the row was never tried
 * because an earlier row hit a Registry or chain outage (the error is then that outage's code).
 */
export interface IssueResultRow {
  index: number;
  licenceNumber: string;
  id?: string;
  version?: number;
  error?: OfficeErrorCode;
  attempted?: false;
}

/** What a correction changes: only the fields that change. */
export interface CorrectionChanges {
  holderName?: string;
  profession?: Profession;
  specialty?: Specialty;
}

/** The corrected fields as they stood when the correction was proposed (shown beside the new values). */
export interface CorrectionBefore {
  holderName: string;
  profession: Profession;
  specialty?: Specialty;
}
export type PendingState = "pending" | "executing" | "approved" | "failed" | "rejected" | "cancelled" | "expired";

export interface PendingActionDto {
  id: string;
  chamber: IssuerId;
  kind: PendingKind;
  /** The licence's TAR id. Null for `issue`: the licence does not exist before approval (see `result.licences`). */
  licenceId: string | null;
  /** The licence number. For `issue`: the number when the proposal has exactly one licence, null for a batch. */
  licenceNumber: string | null;
  /**
   * {reason} for a revocation, {category} for a withdrawal, {changes, before} for a correction,
   * {action, measureId, measure, decided, closedAs} for a measure (MeasureRequest), {licences} for an
   * issue (1..BATCH_LIMIT validated IssueInput rows: holder names in clear, kept after the action
   * closes). A measure's proposal is listed only to roles with `measures.read` (registrars): its
   * category is here in clear.
   */
  input: {
    reason?: string; category?: WithdrawalCategory; changes?: CorrectionChanges; before?: CorrectionBefore;
    action?: MeasureAction; measureId?: string | null; measure?: MeasureCategory | null; decided?: string; closedAs?: MeasureClosing | null;
    licences?: IssueInput[];
  };
  state: PendingState;
  proposedBy: { id: string; username: string; displayName: string };
  proposedAt: string;
  expiresAt: string;
  decidedBy: { id: string; username: string; displayName: string } | null;
  decidedAt: string | null;
  /**
   * `measure`: the measure record's TAR id once an approved measure was written (with its `version`).
   * `issue`: `licences` (one row per input row), `issued` and `failed` counts; when no licence was
   * issued the action is `failed` and `error` is the first row's error code (or `interrupted`).
   */
  result: {
    version?: number; notice?: string; measure?: string; error?: string; superseded?: string;
    licences?: IssueResultRow[]; issued?: number; failed?: number;
  } | null;
}

/** POST /api/issuer/pending: propose one new licence (`licences` of length 1) or a batch. */
export interface IssueProposalRequest {
  kind: "issue";
  licences: IssueInput[];
}

/**
 * Lines of the NDJSON stream returned by the issuing and event endpoints. One JSON object per
 * line: the anchoring steps as they happen, then exactly one `done` or `error`.
 */
export type AnchorStreamLine =
  | { type: "step"; step: AnchorStep }
  | { type: "done"; licence: AnchoredLicence }
  | { type: "error"; error: OfficeErrorCode; fields?: string[] };

/** Lines of the withdrawal stream: the notice's anchoring steps, then one `done` or `error`. */
export type WithdrawStreamLine =
  | { type: "step"; step: AnchorStep }
  | { type: "done"; notice: AnchoredWithdrawal }
  | { type: "error"; error: OfficeErrorCode; fields?: string[] };

/** Lines of the batch stream: the same, tagged with the row's index; then `finished`. */
export type BatchStreamLine =
  | { type: "started"; index: number }
  | { type: "step"; index: number; step: AnchorStep }
  | { type: "done"; index: number; licence: AnchoredLicence }
  | { type: "error"; index: number; error: ApiErrorCode; fields?: string[] }
  | { type: "finished"; issued: number; failed: number };

/**
 * Lines of the approval stream of an `issue` action (POST /api/issuer/pending/{id}/approve): the
 * batch stream's lines (rows tagged with their index in `input.licences`; a one-licence proposal is a
 * batch of one), then `finished` with the counts and the action as recorded. An `error` line WITHOUT
 * `index` means the approval stopped outside any row (e.g. the profile could not be set up).
 */
export type IssueApprovalStreamLine =
  | { type: "started"; index: number }
  | { type: "step"; index: number; step: AnchorStep }
  | { type: "done"; index: number; licence: AnchoredLicence }
  | { type: "error"; index: number; error: OfficeErrorCode; fields?: string[] }
  | { type: "finished"; issued: number; failed: number; action: PendingActionDto | null }
  | { type: "error"; error: OfficeErrorCode; fields?: string[] };

export const BATCH_LIMIT = 25;
