/**
 * Pure helpers of the good-standing page (`/c/[id]`) and its printed sheet: which language the
 * certificate's texts are shown in, German dates, the end of the three months, the age line, and the
 * key in the link's fragment. No React, no browser globals: unit-tested in
 * tests/unit/standing-page.test.ts.
 */
import { formatDate, type Locale } from "@/i18n";
import type { MeasureCategory } from "@/lib/licence/measure";
import { standingKeyBytes } from "@/lib/licence/standing";
import { todayDate } from "@/lib/licence/types";

/** The languages the certificate's own texts can be shown and printed in. German is not a site language. */
export const DOC_LANGUAGES = ["de", "en", "sq"] as const;
export type DocLanguage = (typeof DOC_LANGUAGES)[number];

export const DOC_LANGUAGE_NAMES: Record<DocLanguage, string> = { de: "Deutsch", en: "English", sq: "Shqip" };

/**
 * The language the certificate opens in: Albanian when the reader's site language is Albanian (a
 * holder or a clerk in Kosovo), else the language the receiving authority reads (`de` or `en`), else
 * English when the authority is not known.
 */
export function chooseDocLanguage(recipientLanguage: "de" | "en" | null | undefined, siteLocale: Locale): DocLanguage {
  if (siteLocale === "sq") return "sq";
  return recipientLanguage ?? "en";
}

const MONTHS_DE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];

/** "2026-11-27" -> "27. November 2026" (de), "27 November 2026" (en), "27 nëntor 2026" (sq). */
export function formatDocDate(lang: DocLanguage, isoDate: string): string {
  if (lang !== "de") return formatDate(lang, isoDate);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return isoDate;
  return `${Number(m[3])}. ${MONTHS_DE[Number(m[2]) - 1]} ${m[1]}`;
}

/** The Kosovo calendar day of an instant ("2026-11-27T22:30:00Z" -> "2026-11-27"... in Kosovo time). Dates pass through. */
export function kosovoDay(isoDateOrInstant: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoDateOrInstant)) return isoDateOrInstant;
  const d = new Date(isoDateOrInstant);
  return Number.isNaN(d.getTime()) ? isoDateOrInstant : todayDate(d);
}

/**
 * The last day of the three months, as the verifier counts them (`olderThanThreeMonths` in
 * src/lib/licence/standing.ts): the Kosovo day of issue plus three calendar months, clamped to the
 * month's end (30 November -> 28 or 29 February). From the next day on, the page cautions.
 */
export function threeMonthsEnd(issued: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(kosovoDay(issued));
  if (!m) return issued;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1 + 3;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(Number(m[3]), lastDay))).toISOString().slice(0, 10);
}

/** Which form of the age line to use: "issued today", "issued 1 day ago", "issued {n} days ago". */
export type AgeForm = "today" | "one" | "many";
export function ageForm(days: number): AgeForm {
  if (days <= 0) return "today";
  return days === 1 ? "one" : "many";
}

/**
 * The certificate key from a link's fragment (`#k=<43 characters of base64url>`), or "" when the
 * fragment carries none or not a whole one. Only read in the browser; never sent anywhere.
 */
export function keyFromHash(hash: string): string {
  const m = /^#k=([A-Za-z0-9_-]+)$/.exec(hash);
  return m && standingKeyBytes(m[1]) ? m[1] : "";
}

/** One measure of the Ethical Council a certificate states as in force: its kind and the day it was decided ("YYYY-MM-DD"). */
export interface StatedMeasure {
  measure: MeasureCategory;
  decided: string;
}

/**
 * The measures a certificate states, oldest decision first. The certificate already holds them in that
 * order (then in the order of their records); the sort is stable, so that order is kept. None when
 * the certificate states none, or when the result carries no list.
 */
export function statedMeasures(list: readonly StatedMeasure[] | null | undefined): StatedMeasure[] {
  return [...(list ?? [])].sort((a, b) => (a.decided < b.decided ? -1 : a.decided > b.decided ? 1 : 0));
}
