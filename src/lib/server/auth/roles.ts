/**
 * Who may do what in the Chamber office. Pure data, safe to import in the browser (the screens
 * hide what a role may not do; the API refuses it regardless, with the same table).
 *
 *   officer    renew, reinstate, holder letter; proposes new licences (one or a batch) and
 *              corrections (a registrar approves them)
 *   registrar  everything an officer does, plus suspend; proposes revocations and withdrawals;
 *              approves or rejects any pending issue, revocation, withdrawal or correction that
 *              another person proposed (always two different people of the same chamber)
 *   admin      manages the accounts of its own chamber; the only role that reads the audit log
 *              (decided by the user, 2026-11-25); no licence work. Disabling an account takes one
 *              admin; anything that gives an account power (create, enable, new credentials, a
 *              role change) is proposed by one admin and approved by another (decided 2026-11-26)
 *   system     the SERVICE_TOKEN actor of scripts and tests: issues and records any event directly
 *
 * Issuing a NEW licence takes two people (decided by the owner, 2026-11-27): no person holds
 * `licences.issue` (the DIRECT issue of POST /api/issuer/licences and /api/issuer/batch, the system
 * actor only). An officer or registrar proposes (`pending.issue`, POST /api/issuer/pending) and a
 * different registrar approves (`pending.propose`). Renewal, reinstatement, holder letters and
 * good-standing certificates stay one person.
 *
 * Measures of the Ethical Council and good-standing certificates (decided 2026-11-27):
 *   - a measure is proposed by a registrar and approved by a different registrar (the two-person
 *     rule, `pending.propose`); only registrars (and the system actor) read a licence's measures
 *     (`measures.read`). Officers never see a measure, nor a proposal of one;
 *   - officers and registrars issue good-standing certificates (`standing.issue`); a registrar
 *     cancels one alone (`standing.cancel`). A certificate STATES the measures in force (owner's
 *     decision, 2026-11-27), so while one is in force only an actor with `measures.read` may issue
 *     it; an officer is refused `registrar_required` (the office layer passes `can(role,
 *     "measures.read")` to the service). The audit log records that refusal and "not valid" alike.
 */
export const STAFF_ROLES = ["officer", "registrar", "admin"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export type ActorRole = StaffRole | "system";

export const PERMISSIONS = [
  "licences.read",     // the register, a licence, the withdrawn records
  "licences.issue",    // issue one or several DIRECTLY, without a second person: the system actor only
  "licences.change",   // renew, reinstate
  "licences.suspend",
  "licences.direct",   // revoke, withdraw and correct WITHOUT a second person: the system actor only
  "holder.letter",     // register (or cancel) a holder letter's key: one person
  "pending.read",      // see the pending issues, revocations, withdrawals and corrections
  "pending.issue",     // propose a new licence or a batch, and cancel one's own proposal
  "pending.correct",   // propose a correction, and cancel one's own
  "pending.propose",   // propose a revocation or withdrawal; approve or reject another person's pending action
  "audit.read",
  "staff.manage",
  "measures.read",     // a licence's measures (decrypted) and the proposals of measures: registrars and the system actor
  "standing.issue",    // issue a good-standing certificate
  "standing.cancel",   // cancel one, one person
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const TABLE: Record<ActorRole, readonly Permission[]> = {
  officer: ["licences.read", "licences.change", "holder.letter", "pending.read", "pending.issue", "pending.correct", "standing.issue"],
  registrar: [
    "licences.read", "licences.change", "licences.suspend", "holder.letter", "pending.read", "pending.issue", "pending.correct", "pending.propose",
    "measures.read", "standing.issue", "standing.cancel",
  ],
  admin: ["audit.read", "staff.manage"],
  system: ["licences.read", "licences.issue", "licences.change", "licences.suspend", "licences.direct", "measures.read", "standing.issue", "standing.cancel"],
};

export function can(role: ActorRole, permission: Permission): boolean {
  return TABLE[role].includes(permission);
}

/** The permission an event on a licence needs. Revocation and correction are never a plain event for a person. */
export function eventPermission(type: "renewed" | "amended" | "suspended" | "reinstated" | "revoked"): Permission {
  if (type === "suspended") return "licences.suspend";
  if (type === "revoked" || type === "amended") return "licences.direct";
  return "licences.change";
}

/** Active accounts a chamber should have, and the fewest with which a two-person rule still works. */
export const RECOMMENDED_ADMINS = 3;
export const RECOMMENDED_REGISTRARS = 3;
export const MINIMUM_FOR_TWO_PERSON = 2;
