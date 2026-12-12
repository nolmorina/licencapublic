/**
 * The credential: a licence to practise issued by one of the Kosovo chambers (nurses: a
 * `NursingLicence`; doctors: a `MedicalLicence`), as it is stored in a TAR. Shared by the server,
 * the browser and the tests. Which issuer issues what is described once, in `./profile`.
 *
 * What goes into the payload is a deliberate choice. The Registry stores the JSON off-chain with
 * no authentication and a public search endpoint, so the payload holds only what a professional
 * register publishes anyway: name, licence number, profession (and a doctor's specialty), status
 * and dates. It never holds a personal number, date of birth, address, photo, contact details or
 * the text of a disciplinary decision; a status change carries a reason category only.
 */
import { z } from "zod";

// zod probes `new Function("")` once in a browser to choose its fast path. The page's
// Content-Security-Policy has no 'unsafe-eval', so the probe would log a violation: turn it off.
z.config({ jitless: true });
import {
  ISSUERS, ISSUER_IDS, LICENCE_NUMBER_PATTERN, LICENCE_TYPES, PROFESSIONS, SPECIALTIES,
  issuerOfType, licenceConsistency, requiresSpecialty,
  type IssuerId, type LicenceType, type Profession, type Specialty,
} from "./profile";

export { ISSUER_IDS, LICENCE_TYPES, PROFESSIONS, SPECIALTIES };
export type { IssuerId, LicenceType, Profession, Specialty };
export {
  ISSUERS, issuerOfNumber, issuerOfType, isIssuerId, numberPrefix, professionsOf, requiresSpecialty,
} from "./profile";

export const LICENCE_STATUSES = ["active", "suspended", "revoked"] as const;
export type LicenceStatus = (typeof LICENCE_STATUSES)[number];

export const EVENT_TYPES = ["issued", "renewed", "amended", "suspended", "reinstated", "revoked"] as const;
export type LicenceEventType = (typeof EVENT_TYPES)[number];

/** Reason categories. Deliberately coarse: the decision itself stays in the Chamber's files. */
export const REASONS = ["disciplinary_decision", "administrative", "holder_request", "issued_in_error", "correction"] as const;
export type Reason = (typeof REASONS)[number];

/** A real calendar date. Date.parse alone would roll 30 February over into March. */
function isCalendarDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date").refine(isCalendarDate, "date");
/** A UTC instant to the second, "2026-11-25T09:49:01Z". */
export const isoInstant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, "instant");

/** A licence number of any issuer: "OIK-" or "OMK-" and six digits. Which one: `issuerOfNumber`. */
export const licenceNumberSchema = z.string().regex(LICENCE_NUMBER_PATTERN, "licence_number");
export const holderNameSchema = z.string().trim().min(3).max(80)
  .regex(/^[\p{L}][\p{L}\p{M} .'’-]*$/u, "name");

export const licenceEventSchema = z.strictObject({
  type: z.enum(EVENT_TYPES),
  /** When the Chamber recorded the event, UTC, to the second. A string so no parser can alter it. */
  date: isoInstant,
  reason: z.enum(REASONS).optional(),
});

/**
 * A name as it is stored. Unlike the input schema this one never trims or rewrites: a verified
 * payload must be shown exactly as it was hashed, so a stored name with stray spaces is rejected
 * rather than tidied.
 */
const storedNameSchema = z.string().min(3).max(80)
  .regex(/^[\p{L}][\p{L}\p{M} .'’-]*$/u, "name")
  .refine((s) => s === s.trim().replace(/\s+/g, " "), "name");

/**
 * The TAR payload, for both record types. `strictObject`: a payload with unknown fields is not a
 * licence. The refinement makes the number prefix, the profession and the specialty agree with
 * the `@type`: an "OMK-" number on a NursingLicence, a nurse on a MedicalLicence, a specialty on a
 * general practitioner, or a specialist doctor without one, is not a licence.
 */
export const licencePayloadSchema = z.strictObject({
  "@context": z.string(),
  "@type": z.enum(LICENCE_TYPES),
  licenceNumber: licenceNumberSchema,
  holderName: storedNameSchema,
  profession: z.enum(PROFESSIONS),
  /** Only on a specialist doctor's licence, and required there. */
  specialty: z.enum(SPECIALTIES).optional(),
  status: z.enum(LICENCE_STATUSES),
  validFrom: isoDate,
  validUntil: isoDate,
  event: licenceEventSchema,
}).superRefine((v, ctx) => {
  const issuer = issuerOfType(v["@type"]) as IssuerId;
  for (const p of licenceConsistency(issuer, v)) ctx.addIssue({ code: "custom", path: [p.path], message: p.message });
});
export type LicencePayload = z.infer<typeof licencePayloadSchema>;
export type LicenceEvent = z.infer<typeof licenceEventSchema>;

/**
 * What the issuer types to issue a licence. `issuer` says which chamber issues it; the number
 * prefix, the profession and the specialty must agree with it (problems are reported on those
 * fields, with the messages "issuer_mismatch", "specialty_required", "specialty_forbidden").
 */
export const issueInputSchema = z.strictObject({
  issuer: z.enum(ISSUER_IDS),
  licenceNumber: licenceNumberSchema,
  holderName: holderNameSchema,
  profession: z.enum(PROFESSIONS),
  specialty: z.enum(SPECIALTIES).optional(),
  validFrom: isoDate,
  validUntil: isoDate,
}).superRefine((v, ctx) => {
  if (v.validUntil <= v.validFrom) ctx.addIssue({ code: "custom", path: ["validUntil"], message: "validity" });
  for (const p of licenceConsistency(v.issuer, v)) ctx.addIssue({ code: "custom", path: [p.path], message: p.message });
});
export type IssueInput = z.infer<typeof issueInputSchema>;

/** A later event on an existing licence. Each one becomes a new TAR version. */
export const eventInputSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("renewed"), validUntil: isoDate }),
  z.strictObject({
    type: z.literal("amended"),
    holderName: holderNameSchema.optional(),
    profession: z.enum(PROFESSIONS).optional(),
    /** A specialist doctor's specialty, corrected; or given with a change to `specialist_doctor`. */
    specialty: z.enum(SPECIALTIES).optional(),
  }).refine((v) => v.holderName !== undefined || v.profession !== undefined || v.specialty !== undefined, { message: "nothing_to_amend" }),
  z.strictObject({ type: z.literal("suspended"), reason: z.enum(["disciplinary_decision", "administrative", "holder_request"]) }),
  z.strictObject({ type: z.literal("reinstated") }),
  z.strictObject({ type: z.literal("revoked"), reason: z.enum(["disciplinary_decision", "administrative", "holder_request", "issued_in_error"]) }),
]);
export type EventInput = z.infer<typeof eventInputSchema>;

/** Which events the issuer may record, given the current status. Revocation is final. */
export function allowedEvents(status: LicenceStatus): Exclude<LicenceEventType, "issued">[] {
  switch (status) {
    case "active": return ["renewed", "amended", "suspended", "revoked"];
    case "suspended": return ["reinstated", "amended", "revoked"];
    case "revoked": return [];
  }
}

export function nowInstant(now: Date = new Date()): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Today's date in Kosovo (Europe/Belgrade), where a licence's validity days begin and end. */
export function todayDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Belgrade", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The issuer of a stored licence, from its `@type`. */
export function issuerOfLicence(licence: Pick<LicencePayload, "@type">): IssuerId {
  return issuerOfType(licence["@type"]) as IssuerId;
}

export function buildIssuedPayload(profileId: string, input: IssueInput, now: Date = new Date()): LicencePayload {
  return {
    "@context": profileId,
    "@type": ISSUERS[input.issuer].recordType,
    licenceNumber: input.licenceNumber,
    holderName: input.holderName.trim().replace(/\s+/g, " "),
    profession: input.profession,
    ...(input.specialty !== undefined ? { specialty: input.specialty } : {}),
    status: "active",
    validFrom: input.validFrom,
    validUntil: input.validUntil,
    event: { type: "issued", date: nowInstant(now) },
  };
}

export class TransitionError extends Error {
  constructor(public readonly code: "not_allowed" | "validity" | "no_change") {
    super(code);
    this.name = "TransitionError";
  }
}

/**
 * The complete next payload after an event. The Registry's PUT takes a full payload, not a patch.
 * A correction that would make the licence inconsistent (a nurse's profession on a doctor's
 * licence, a specialist without a specialty) throws the schema's ZodError, reported on the field.
 */
export function applyEvent(current: LicencePayload, input: EventInput, now: Date = new Date()): LicencePayload {
  if (!allowedEvents(current.status).includes(input.type)) throw new TransitionError("not_allowed");
  const date = nowInstant(now);
  switch (input.type) {
    case "renewed":
      if (input.validUntil <= current.validUntil || input.validUntil <= todayDate(now)) throw new TransitionError("validity");
      return { ...current, validUntil: input.validUntil, event: { type: "renewed", date } };
    case "amended": {
      const holderName = input.holderName?.trim().replace(/\s+/g, " ") ?? current.holderName;
      const profession = input.profession ?? current.profession;
      // A specialty given is applied; otherwise a specialist keeps theirs, and a change away from
      // the specialist profession drops it.
      const specialty: Specialty | undefined = input.specialty ?? (requiresSpecialty(profession) ? current.specialty : undefined);
      if (holderName === current.holderName && profession === current.profession && specialty === current.specialty)
        throw new TransitionError("no_change");
      const { specialty: _dropped, ...rest } = current;
      void _dropped;
      const next: LicencePayload = {
        ...rest, holderName, profession, ...(specialty !== undefined ? { specialty } : {}),
        event: { type: "amended", date, reason: "correction" },
      };
      return licencePayloadSchema.parse(next);
    }
    case "suspended":
      return { ...current, status: "suspended", event: { type: "suspended", date, reason: input.reason } };
    case "reinstated":
      return { ...current, status: "active", event: { type: "reinstated", date } };
    case "revoked":
      return { ...current, status: "revoked", event: { type: "revoked", date, reason: input.reason } };
  }
}

export function isNotYetValid(licence: Pick<LicencePayload, "validFrom">, now: Date = new Date()): boolean {
  return licence.validFrom > todayDate(now);
}

export function isExpired(licence: Pick<LicencePayload, "validUntil">, now: Date = new Date()): boolean {
  return licence.validUntil < todayDate(now);
}

/**
 * The credential file a holder keeps and shares: the TAR id, the version and that version's
 * payload. Everything needed to check it against the contract, with or without the Registry.
 */
export const credentialFileSchema = z.object({
  format: z.literal("licenca.credential/v1"),
  id: z.string(),
  version: z.number().int().positive(),
  data: z.unknown(),
});
export interface CredentialFile {
  format: "licenca.credential/v1";
  id: string;
  version: number;
  data: unknown;
}

export function toCredentialFile(id: string, version: number, data: unknown): CredentialFile {
  return { format: "licenca.credential/v1", id, version, data };
}
