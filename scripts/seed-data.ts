/**
 * Demonstration data for `npm run seed`. Every person here is fictional.
 *
 * Two issuers: eight nursing licences of the Chamber of Nurses (`oik`, OIK-100001 to OIK-100008)
 * and six medical licences of the Chamber of Doctors (`omk`, OMK-100001 to OMK-100006): 14 licences
 * and 9 events, so a first run makes 23 writes (plus each chamber's root schema and profile, which
 * the app registers with its first licence).
 *
 * Each entry is one licence as the Chamber would issue it, followed by the later events that
 * give the demonstration its variety. Events are applied in order, one TAR version each, so a
 * licence with two events ends at version 3.
 *
 * Dates are fixed, not relative to "today", so the same seed gives the same records on any day.
 * Written on 2026-11-24 and checked on 2026-11-27: OIK-100008 ended in 2025 (the expired example),
 * OMK-100006 starts on 2027-03-01 (the not-yet-valid example, until that day), and every other
 * licence runs past 2027: the earliest ends are OMK-100004 (2027-10-02), OMK-100002 (2028-05-07),
 * OIK-100005 (2028-06-04) and OIK-100007 (2028-11-19); the rest end in 2029 or later. A seed run
 * after 2027-03-01 shows OMK-100006 as valid, and one after 2027-10-02 shows OMK-100004 as expired
 * (the read-back then reports it as differing from the seed).
 */
import type { EventInput, IssueInput, LicenceStatus, Specialty } from "../src/lib/licence/types";

export interface SeedLicence {
  /** What the Chamber types to issue the licence (version 1). */
  issue: IssueInput;
  /** Later events, oldest first. Each becomes the next version of the same TAR. */
  events: EventInput[];
  /** The role this licence plays in the demonstration. Printed by the seed script. */
  role: string;
  /** What the public register should show once every event is applied. */
  expected: {
    holderName: string;
    /** A specialist doctor's specialty once every event is applied. */
    specialty?: Specialty;
    status: LicenceStatus;
    validUntil: string;
    /** True when `validUntil` is already in the past, so the verdict is "expired". */
    expired: boolean;
  };
}

export const SEED_LICENCES: SeedLicence[] = [
  {
    role: "valid, untouched",
    issue: { issuer: "oik", licenceNumber: "OIK-100001", holderName: "Blerta Krasniqi", profession: "nurse", validFrom: "2025-03-10", validUntil: "2030-03-09" },
    events: [],
    expected: { holderName: "Blerta Krasniqi", status: "active", validUntil: "2030-03-09", expired: false },
  },
  {
    role: "valid, untouched",
    issue: { issuer: "oik", licenceNumber: "OIK-100002", holderName: "Milica Jovanović", profession: "midwife", validFrom: "2024-09-02", validUntil: "2029-09-01" },
    events: [],
    expected: { holderName: "Milica Jovanović", status: "active", validUntil: "2029-09-01", expired: false },
  },
  {
    role: "renewed",
    issue: { issuer: "oik", licenceNumber: "OIK-100003", holderName: "Fatmir Çitaku", profession: "specialist_nurse", validFrom: "2022-01-17", validUntil: "2027-01-16" },
    events: [{ type: "renewed", validUntil: "2032-01-16" }],
    expected: { holderName: "Fatmir Çitaku", status: "active", validUntil: "2032-01-16", expired: false },
  },
  {
    role: "corrected (missing diacritics in the name)",
    issue: { issuer: "oik", licenceNumber: "OIK-100004", holderName: "Arber Hoxha", profession: "nurse", validFrom: "2026-02-02", validUntil: "2031-02-01" },
    events: [{ type: "amended", holderName: "Arbër Hoxha" }],
    expected: { holderName: "Arbër Hoxha", status: "active", validUntil: "2031-02-01", expired: false },
  },
  {
    role: "suspended",
    issue: { issuer: "oik", licenceNumber: "OIK-100005", holderName: "Shpresa Morina", profession: "nurse", validFrom: "2023-06-05", validUntil: "2028-06-04" },
    events: [{ type: "suspended", reason: "administrative" }],
    expected: { holderName: "Shpresa Morina", status: "suspended", validUntil: "2028-06-04", expired: false },
  },
  {
    role: "suspended, then reinstated",
    issue: { issuer: "oik", licenceNumber: "OIK-100006", holderName: "Emine Mazrek", profession: "midwife", validFrom: "2024-04-15", validUntil: "2029-04-14" },
    events: [{ type: "suspended", reason: "holder_request" }, { type: "reinstated" }],
    expected: { holderName: "Emine Mazrek", status: "active", validUntil: "2029-04-14", expired: false },
  },
  {
    role: "revoked",
    issue: { issuer: "oik", licenceNumber: "OIK-100007", holderName: "Driton Gërvalla", profession: "nurse", validFrom: "2023-11-20", validUntil: "2028-11-19" },
    events: [{ type: "revoked", reason: "disciplinary_decision" }],
    expected: { holderName: "Driton Gërvalla", status: "revoked", validUntil: "2028-11-19", expired: false },
  },
  {
    role: "expired (never renewed)",
    issue: { issuer: "oik", licenceNumber: "OIK-100008", holderName: "Lumnije Berisha", profession: "specialist_nurse", validFrom: "2020-10-01", validUntil: "2025-09-30" },
    events: [],
    expected: { holderName: "Lumnije Berisha", status: "active", validUntil: "2025-09-30", expired: true },
  },

  // --- Kosovo Chamber of Doctors ---------------------------------------------------------------
  {
    role: "valid, untouched (general practitioner)",
    issue: { issuer: "omk", licenceNumber: "OMK-100001", holderName: "Agron Bytyqi", profession: "doctor", validFrom: "2024-02-12", validUntil: "2029-02-11" },
    events: [],
    expected: { holderName: "Agron Bytyqi", status: "active", validUntil: "2029-02-11", expired: false },
  },
  {
    role: "valid, untouched (specialist, cardiology)",
    issue: { issuer: "omk", licenceNumber: "OMK-100002", holderName: "Vjosa Hasani", profession: "specialist_doctor", specialty: "cardiology", validFrom: "2023-05-08", validUntil: "2028-05-07" },
    events: [],
    expected: { holderName: "Vjosa Hasani", specialty: "cardiology", status: "active", validUntil: "2028-05-07", expired: false },
  },
  {
    role: "renewed (specialist, paediatrics)",
    issue: { issuer: "omk", licenceNumber: "OMK-100003", holderName: "Besnik Kelmendi", profession: "specialist_doctor", specialty: "paediatrics", validFrom: "2021-09-01", validUntil: "2026-08-31" },
    events: [{ type: "renewed", validUntil: "2031-08-31" }],
    expected: { holderName: "Besnik Kelmendi", specialty: "paediatrics", status: "active", validUntil: "2031-08-31", expired: false },
  },
  {
    role: "suspended (general practitioner)",
    issue: { issuer: "omk", licenceNumber: "OMK-100004", holderName: "Mimoza Rexhepi", profession: "doctor", validFrom: "2022-10-03", validUntil: "2027-10-02" },
    events: [{ type: "suspended", reason: "administrative" }],
    expected: { holderName: "Mimoza Rexhepi", status: "suspended", validUntil: "2027-10-02", expired: false },
  },
  {
    role: "revoked (specialist, general surgery)",
    issue: { issuer: "omk", licenceNumber: "OMK-100005", holderName: "Ilir Shala", profession: "specialist_doctor", specialty: "general_surgery", validFrom: "2020-06-15", validUntil: "2030-06-14" },
    events: [{ type: "revoked", reason: "disciplinary_decision" }],
    expected: { holderName: "Ilir Shala", specialty: "general_surgery", status: "revoked", validUntil: "2030-06-14", expired: false },
  },
  {
    role: "not yet valid (general practitioner, starts 2027-03-01)",
    issue: { issuer: "omk", licenceNumber: "OMK-100006", holderName: "Arta Sylejmani", profession: "doctor", validFrom: "2027-03-01", validUntil: "2032-02-29" },
    events: [],
    expected: { holderName: "Arta Sylejmani", status: "active", validUntil: "2032-02-29", expired: false },
  },
];

/**
 * The licence issued live in the demo video. It is NOT seeded: the recording script has the
 * presenter type these values into the form. The seed script warns when it already exists,
 * because issuing it a second time would be refused as a duplicate.
 */
export const LIVE_DEMO_LICENCE: IssueInput = {
  issuer: "omk",
  licenceNumber: "OMK-100042",
  holderName: "Teuta Gashi",
  profession: "specialist_doctor",
  specialty: "cardiology",
  validFrom: "2026-11-02",
  validUntil: "2031-11-01",
};
