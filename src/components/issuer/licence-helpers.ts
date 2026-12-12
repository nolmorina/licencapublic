/** Small pure helpers of the issuer screens: defaults for the issuing form, dates, downloads. */
import type { IssueInput } from "@/lib/licence/types";
import { ISSUERS, SPECIALTIES, todayDate, type IssuerId, type Profession, type Specialty } from "@/lib/licence/types";

/**
 * The next free licence number of a chamber ("OIK-…" or "OMK-…") after the highest one in use.
 * `taken` adds numbers not yet issued. Numbers of the other chamber are ignored.
 */
export function nextLicenceNumber(issuer: IssuerId, existing: Iterable<string>, taken: Iterable<string> = []): string {
  const prefix = ISSUERS[issuer].numberPrefix;
  const pattern = new RegExp(`^${prefix}-(\\d{6})$`);
  let highest = 0;
  for (const number of [...existing, ...taken]) {
    const match = pattern.exec(number);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `${prefix}-${String(Math.min(highest + 1, 999999)).padStart(6, "0")}`;
}

/** `years` later, minus a day: a licence issued on 24 November 2026 runs to 23 November 2031. */
export function validUntilFrom(validFrom: string, years = 5): string {
  const d = new Date(`${validFrom}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCFullYear(d.getUTCFullYear() + years);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function addYears(isoDate: string, years: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

/** The issuing form as typed: every field a string; `specialty` is "" when there is none. */
export type IssueDraft = { [K in keyof IssueInput]-?: string };

export function emptyDraft(issuer: IssuerId, licenceNumber = "", profession: Profession | "" = ""): IssueDraft {
  const validFrom = todayDate();
  return { issuer, licenceNumber, holderName: "", profession, specialty: "", validFrom, validUntil: validUntilFrom(validFrom) };
}

/** A profession this chamber licenses. */
export function isProfessionOf(issuer: IssuerId, value: string): value is Profession {
  return (ISSUERS[issuer].professions as readonly string[]).includes(value);
}

export function isSpecialty(value: string): value is Specialty {
  return (SPECIALTIES as readonly string[]).includes(value);
}

/** "24.11.2026", "24/11/2026" or "2026-11-24" -> "2026-11-24". Anything else is returned as typed. */
export function normaliseDate(text: string): string {
  const value = text.trim();
  const dmy = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(value);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  return value;
}

const MARKED = /^\s*[*•]\s*/;

/**
 * Pasted text -> one string per licence. A licence begins on a line that starts with "*"; the lines
 * after it that do not start with one belong to the same licence (a long name broken over two
 * lines), joined with a space. Text with no mark at all, as copied from a spreadsheet, is read as
 * one licence per line.
 */
export function splitRecords(text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.some((line) => MARKED.test(line))) return lines;
  const records: string[] = [];
  for (const line of lines) {
    if (MARKED.test(line) || records.length === 0) records.push(line.replace(MARKED, ""));
    else records[records.length - 1] = `${records[records.length - 1]} ${line}`;
  }
  return records.filter(Boolean);
}
