/**
 * The issuers and their TAR Profiles.
 *
 * Two issuers, each a separate legal body with its own Registry and its own wallet on the same
 * chain. `ISSUERS` is the ONE place that describes an issuer; everything else (number formats,
 * record types, professions, profiles, trust anchors) derives from it. Adding an issuer is adding
 * an entry here (plus its configuration, compose service and translations), not a new `if`.
 *
 * Each profile is built the way the DCAP.Web README's "Data initialization" builds its example: a
 * root asset schema, then a profile whose @context names the root TAR and defines this record
 * type's terms, then records whose @context is the profile's TAR id. Each issuer registers its own
 * root schema and profile in its own Registry.
 */
import { z } from "zod";
import type { Address } from "../registry/tar-id";

// ---------------------------------------------------------------------------------------------
// Vocabulary

/** Specialties a specialist doctor's licence may carry. Codes, translated under `common.specialty.*`. */
export const SPECIALTIES = [
  "internal_medicine", "general_surgery", "paediatrics", "gynaecology_obstetrics", "anaesthesiology", "cardiology",
  "family_medicine", "radiology", "psychiatry", "emergency_medicine", "orthopaedics", "neurology",
] as const;
export type Specialty = (typeof SPECIALTIES)[number];

/** Every profession of every issuer. Which issuer may license which: `professionsOf(issuer)`. */
export const PROFESSIONS = ["nurse", "midwife", "specialist_nurse", "doctor", "specialist_doctor"] as const;
export type Profession = (typeof PROFESSIONS)[number];

export const LICENCE_TYPES = ["NursingLicence", "MedicalLicence"] as const;
export type LicenceType = (typeof LICENCE_TYPES)[number];

export const ISSUER_IDS = ["oik", "omk"] as const;
export type IssuerId = (typeof ISSUER_IDS)[number];

const LICENCE_STATUSES = ["active", "suspended", "revoked"] as const;
const EVENT_TYPES = ["issued", "renewed", "amended", "suspended", "reinstated", "revoked"] as const;
const REASONS = ["disciplinary_decision", "administrative", "holder_request", "issued_in_error", "correction"] as const;

// ---------------------------------------------------------------------------------------------
// Issuers

export interface Issuer {
  id: IssuerId;
  /** Identifier of the organisation in its profile. A demonstration URI, not a live website. */
  uri: string;
  name: { sq: string; en: string };
  shortName: { sq: string; en: string };
  /** Licence numbers are `<prefix>-` and six digits, e.g. "OIK-100001". */
  numberPrefix: string;
  /** `@type` of this issuer's licences. */
  recordType: LicenceType;
  professions: readonly Profession[];
  /** The profession whose licence must carry a `specialty` (and the only one that may), or null. */
  specialistProfession: Profession | null;
  specialties: readonly Specialty[];
  /** Namespace of the profile's terms, and the profile's `@id`. */
  profileBase: string;
  profileUri: string;
  profileTitle: string;
  profileDescription: string;
}

export const ISSUERS: Record<IssuerId, Issuer> = {
  oik: {
    id: "oik",
    uri: "https://licenca.example/issuer/kosovo-chamber-of-nurses",
    name: {
      sq: "Oda e Infermierëve, Mamive dhe Profesionistëve të tjerë Shëndetësorë të Kosovës",
      en: "Kosovo Chamber of Nurses, Midwives and Other Health Professionals",
    },
    shortName: { sq: "Oda e Infermierëve të Kosovës", en: "Kosovo Chamber of Nurses" },
    numberPrefix: "OIK",
    recordType: "NursingLicence",
    professions: ["nurse", "midwife", "specialist_nurse"],
    specialistProfession: null,
    specialties: [],
    profileBase: "https://licenca.example/tar-profile/nursing-licence",
    profileUri: "https://licenca.example/tar-profile/nursing-licence/v1",
    profileTitle: "TAR Profile for Nursing Licences (demonstration)",
    profileDescription:
      "A licence to practise as a nurse or midwife in Kosovo. Each change of status, renewal or correction is a new version of the same TAR; the latest version is the licence's current state.",
  },
  omk: {
    id: "omk",
    uri: "https://licenca.example/issuer/kosovo-chamber-of-doctors",
    name: { sq: "Oda e Mjekëve të Kosovës", en: "Kosovo Chamber of Doctors" },
    shortName: { sq: "Oda e Mjekëve të Kosovës", en: "Kosovo Chamber of Doctors" },
    numberPrefix: "OMK",
    recordType: "MedicalLicence",
    professions: ["doctor", "specialist_doctor"],
    specialistProfession: "specialist_doctor",
    specialties: SPECIALTIES,
    profileBase: "https://licenca.example/tar-profile/medical-licence",
    profileUri: "https://licenca.example/tar-profile/medical-licence/v1",
    profileTitle: "TAR Profile for Medical Licences (demonstration)",
    profileDescription:
      "A licence to practise medicine in Kosovo, as a general practitioner or as a specialist in a named specialty. Each change of status, renewal or correction is a new version of the same TAR; the latest version is the licence's current state.",
  },
};

/** The issuers in a fixed order (the order of ISSUER_IDS). */
export const ISSUER_LIST: readonly Issuer[] = ISSUER_IDS.map((id) => ISSUERS[id]);

export function isIssuerId(value: unknown): value is IssuerId {
  return typeof value === "string" && (ISSUER_IDS as readonly string[]).includes(value);
}

/** "OIK" for the nurses, "OMK" for the doctors. */
export function numberPrefix(issuer: IssuerId): string {
  return ISSUERS[issuer].numberPrefix;
}

/** Which issuer a licence number belongs to, by its prefix; null when it is not a licence number. */
export function issuerOfNumber(number: string): IssuerId | null {
  const m = typeof number === "string" ? /^([A-Z]+)-\d{6}$/.exec(number) : null;
  return (m && ISSUER_LIST.find((i) => i.numberPrefix === m[1])?.id) || null;
}

/** Which issuer issues records of this `@type`; null for any other type. */
export function issuerOfType(type: unknown): IssuerId | null {
  return ISSUER_LIST.find((i) => i.recordType === type)?.id ?? null;
}

export function professionsOf(issuer: IssuerId): readonly Profession[] {
  return ISSUERS[issuer].professions;
}

/** Which issuer licenses this profession. Each profession belongs to exactly one issuer. */
export function issuerOfProfession(profession: unknown): IssuerId | null {
  return ISSUER_LIST.find((i) => (i.professions as readonly unknown[]).includes(profession))?.id ?? null;
}

/** True when a licence of this profession must carry a specialty (and false: must not). */
export function requiresSpecialty(profession: unknown): boolean {
  return ISSUER_LIST.some((i) => i.specialistProfession !== null && i.specialistProfession === profession);
}

/** Matches a licence number of any issuer. */
export const LICENCE_NUMBER_PATTERN = new RegExp(`^(?:${ISSUER_LIST.map((i) => i.numberPrefix).join("|")})-\\d{6}$`);

/**
 * Whether a licence's number, profession and specialty agree with its issuer. Returns the
 * problems as `{ path, message }`; empty when consistent. Used by the payload and input schemas.
 */
export function licenceConsistency(
  issuer: IssuerId,
  v: { licenceNumber: string; profession: string; specialty?: string | undefined },
): { path: string; message: string }[] {
  const problems: { path: string; message: string }[] = [];
  const spec = ISSUERS[issuer];
  if (issuerOfNumber(v.licenceNumber) !== issuer) problems.push({ path: "licenceNumber", message: "issuer_mismatch" });
  if (!(spec.professions as readonly string[]).includes(v.profession)) problems.push({ path: "profession", message: "issuer_mismatch" });
  const needs = spec.specialistProfession !== null && v.profession === spec.specialistProfession;
  if (needs && v.specialty === undefined) problems.push({ path: "specialty", message: "specialty_required" });
  if (!needs && v.specialty !== undefined) problems.push({ path: "specialty", message: "specialty_forbidden" });
  if (v.specialty !== undefined && !(spec.specialties as readonly string[]).includes(v.specialty))
    problems.push({ path: "specialty", message: "specialty" });
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Profiles

/** Root profile asset schema, verbatim from the DCAP.Web README. */
export const ROOT_SCHEMA_URI = "https://gateway.satp.ietf.org/asset_schema/";
export const rootAssetSchema = {
  "@context": {
    "@version": 1.1,
    foaf: "http://xmlns.com/foaf/0.1/",
    schema: "http://schema.org/",
    skos: "http://www.w3.org/2004/02/skos/core#",
    xsd: "http://www.w3.org/2001/XMLSchema#",
    rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    organization_key: {
      "@id": "https://gateway.satp.ietf.org/asset_schema_org_key",
      "@context": {
        public_key: { "@id": "https://gateway.satp.ietf.org/asset_schema_pub_key", "@type": "schema:string" },
        issued: { "@id": "https://gateway.satp.ietf.org/asset_schema_key_issued", "@type": "schema:string" },
      },
    },
    qualities: { "@id": "https://gateway.satp.ietf.org/asset_schema_qualities" },
  },
  "@id": ROOT_SCHEMA_URI,
} as const;

/** did:pkh names a blockchain account. The profile states which wallet anchors the issuer's records. */
export function walletDid(chainId: number, wallet: Address): string {
  return `did:pkh:eip155:${chainId}:${wallet.toLowerCase()}`;
}

/**
 * The wallet a did:pkh names, lower case, or null. With `chainId`, a DID naming another chain is
 * null too (every profile is built with the chain it is registered on, see `buildLicenceProfile`).
 */
export function walletFromDid(did: unknown, chainId?: number): Address | null {
  const m = typeof did === "string" ? /^did:pkh:eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(did) : null;
  if (!m || (chainId !== undefined && m[1] !== String(chainId))) return null;
  return m[2].toLowerCase() as Address;
}

/** The TAR Profile an issuer registers in its own Registry, naming its own wallet. */
export function buildLicenceProfile(issuer: IssuerId, rootId: string, chainId: number, issuerWallet: Address, keyIssued: string) {
  const spec = ISSUERS[issuer];
  const term = (name: string, type = "schema:string") => ({ "@id": `${spec.profileBase}/${name}`, "@type": type });
  const vocabulary: Record<string, readonly string[]> = {
    profession: spec.professions,
    ...(spec.specialties.length > 0 ? { specialty: spec.specialties } : {}),
    status: LICENCE_STATUSES,
    "event.type": EVENT_TYPES,
    "event.reason": REASONS,
  };
  return {
    "@context": [
      rootId,
      {
        "@version": 1.1,
        asset_schema: ROOT_SCHEMA_URI,
        [spec.recordType]: { "@id": `${spec.profileBase}/${spec.recordType}` },
        licenceNumber: term("licenceNumber"),
        holderName: term("holderName"),
        profession: term("profession"),
        ...(spec.specialties.length > 0 ? { specialty: term("specialty") } : {}),
        status: term("status"),
        validFrom: term("validFrom", "schema:Date"),
        validUntil: term("validUntil", "schema:Date"),
        event: {
          "@id": `${spec.profileBase}/event`,
          "@context": {
            type: term("event/type"),
            date: term("event/date", "schema:DateTime"),
            reason: term("event/reason"),
          },
        },
      },
    ],
    "@id": spec.profileUri,
    "schema:title": spec.profileTitle,
    "schema:description": spec.profileDescription,
    "schema:organization": {
      "@id": spec.uri,
      "schema:name": spec.name,
      "tar:organization_key": {
        "tar:public_key": walletDid(chainId, issuerWallet),
        "tar:issued": keyIssued,
      },
    },
    "tar:qualities": {
      owner_transferability: "non transferable",
      network_transferability: "evm_compatible_network",
      jurisdiction: { ownerJurisdictionScope: { law: "Law on Chambers of Healthcare Professionals", territory: "Kosovo" } },
      vocabulary,
      personal_data: `Name, licence number, profession, ${spec.specialties.length > 0 ? "specialty where it applies, " : ""}status and dates only. No personal number, date of birth, address or decision text.`,
    },
  };
}

/** The parts of a stored profile that verification reads, for one issuer's profile. */
export function profileShapeFor(issuer: IssuerId) {
  return z.object({
    "@id": z.literal(ISSUERS[issuer].profileUri),
    "schema:organization": z.object({
      "@id": z.string(),
      "schema:name": z.object({ sq: z.string(), en: z.string() }),
      "tar:organization_key": z.object({ "tar:public_key": z.string(), "tar:issued": z.string() }),
    }),
  });
}
export type LicenceProfile = z.infer<ReturnType<typeof profileShapeFor>>;
