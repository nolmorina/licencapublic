/**
 * The authorities a good-standing certificate can be addressed to. Plain data, importable in the
 * browser (the office picks one; the public page shows its name from the id in the certificate).
 *
 * The certificate carries only the `id`, so an entry's id must never change once a certificate
 * names it; a name may be corrected. `professions` says whose certificates the authority receives:
 * "nurse" covers the Chamber of Nurses' licences (nurse, midwife, specialist nurse), "doctor" the
 * Chamber of Doctors' (doctor, specialist doctor). `language` is the language the authority reads
 * the statement in.
 */
import type { IssuerId } from "./profile";

export type RecipientProfession = "nurse" | "doctor";

export interface Recipient {
  id: string;
  name: string;
  /** ISO 3166-1 alpha-2, or null for "Other authority". */
  country: string | null;
  professions: readonly RecipientProfession[];
  language: "de" | "en";
}

export const RECIPIENTS: readonly Recipient[] = [
  // Official names as on each authority's own pages, read 2026-11-27.
  { id: "de-bw-rp-stuttgart", name: "Regierungspräsidium Stuttgart", country: "DE", professions: ["nurse", "doctor"], language: "de" },
  { id: "de-be-lageso", name: "Landesamt für Gesundheit und Soziales Berlin (LAGeSo)", country: "DE", professions: ["nurse", "doctor"], language: "de" },
  { id: "de-by-reg-oberbayern", name: "Regierung von Oberbayern", country: "DE", professions: ["doctor"], language: "de" },
  { id: "de-by-lfp", name: "Bayerisches Landesamt für Pflege", country: "DE", professions: ["nurse"], language: "de" },
  { id: "de-nw-br-muenster", name: "Bezirksregierung Münster", country: "DE", professions: ["nurse", "doctor"], language: "de" },
  { id: "de-he-hlfgp", name: "Hessisches Landesamt für Gesundheit und Pflege", country: "DE", professions: ["nurse", "doctor"], language: "de" },
  { id: "de-ni-nizza", name: "Niedersächsischer Zweckverband zur Approbationserteilung", country: "DE", professions: ["doctor"], language: "de" },
  { id: "de-rp-lsjv", name: "Landesamt für Soziales, Jugend und Versorgung Rheinland-Pfalz", country: "DE", professions: ["nurse", "doctor"], language: "de" },
  { id: "at-oeaek", name: "Österreichische Ärztekammer", country: "AT", professions: ["doctor"], language: "de" },
  { id: "ch-srk", name: "Schweizerisches Rotes Kreuz", country: "CH", professions: ["nurse"], language: "de" },
  { id: "gb-gmc", name: "General Medical Council", country: "GB", professions: ["doctor"], language: "en" },
  { id: "si-mz", name: "Ministrstvo za zdravje Republike Slovenije", country: "SI", professions: ["nurse", "doctor"], language: "en" },
  { id: "other", name: "Other authority", country: null, professions: ["nurse", "doctor"], language: "en" },
];

export function recipientById(id: string): Recipient | null {
  return RECIPIENTS.find((r) => r.id === id) ?? null;
}

/** Which professions' certificates a chamber issues. */
export const PROFESSION_OF_ISSUER: Record<IssuerId, RecipientProfession> = { oik: "nurse", omk: "doctor" };

/** True when the authority receives certificates of this chamber's licences. */
export function recipientAccepts(recipient: Recipient, issuer: IssuerId): boolean {
  return recipient.professions.includes(PROFESSION_OF_ISSUER[issuer]);
}
