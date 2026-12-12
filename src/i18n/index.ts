/**
 * Translations. Two locales, Albanian (sq) and English (en), one object per namespace.
 * English is the source of truth for the key set; TypeScript rejects an Albanian file that is
 * missing a key or has an extra one.
 */
import { common as enCommon } from "./en/common";
import { documents as enDocuments } from "./en/documents";
import { holder as enHolder } from "./en/holder";
import { issuer as enIssuer } from "./en/issuer";
import { standing as enStanding } from "./en/standing";
import { verify as enVerify } from "./en/verify";
import { common as sqCommon } from "./sq/common";
import { documents as sqDocuments } from "./sq/documents";
import { holder as sqHolder } from "./sq/holder";
import { issuer as sqIssuer } from "./sq/issuer";
import { standing as sqStanding } from "./sq/standing";
import { verify as sqVerify } from "./sq/verify";
import type { Paths, Shape } from "./types";

export const LOCALES = ["sq", "en"] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = "en";
export const LOCALE_COOKIE = "lang";
export const LOCALE_NAMES: Record<Locale, string> = { sq: "Shqip", en: "English" };

const en = { common: enCommon, verify: enVerify, issuer: enIssuer, documents: enDocuments, holder: enHolder, standing: enStanding };
type Messages = Shape<typeof en>;
const sq: Messages = { common: sqCommon, verify: sqVerify, issuer: sqIssuer, documents: sqDocuments, holder: sqHolder, standing: sqStanding };

export const messages: Record<Locale, Messages> = { en, sq };

/** Every translation key, e.g. "common.verdict.valid". */
export type MessageKey = Paths<typeof en>;
export type Vars = Record<string, string | number>;
export type Translate = (key: MessageKey, vars?: Vars) => string;

export function isLocale(value: unknown): value is Locale {
  return value === "sq" || value === "en";
}

function lookup(node: unknown, parts: string[]): unknown {
  if (parts.length === 0) return node;
  if (!node || typeof node !== "object") return undefined;
  // A key may itself contain a dot ("event.type"), so try the longest candidate first.
  for (let i = parts.length; i >= 1; i -= 1) {
    const key = parts.slice(0, i).join(".");
    if (key in (node as object)) {
      const found = lookup((node as Record<string, unknown>)[key], parts.slice(i));
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export function translate(locale: Locale, key: MessageKey, vars?: Vars): string {
  const node = lookup(messages[locale], key.split("."));
  const text = typeof node === "string" ? node : key;
  return vars ? text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m)) : text;
}

/**
 * Dates are formatted here rather than with Intl's Albanian locale: some browsers ship without
 * Albanian month names and print "1 M01 2026".
 */
const MONTHS: Record<Locale, string[]> = {
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  sq: ["janar", "shkurt", "mars", "prill", "maj", "qershor", "korrik", "gusht", "shtator", "tetor", "nëntor", "dhjetor"],
};

/** "2026-11-24" -> "24 November 2026" / "24 nëntor 2026". */
export function formatDate(locale: Locale, isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return isoDate;
  return `${Number(m[3])} ${MONTHS[locale][Number(m[2]) - 1]} ${m[1]}`;
}

/** An instant ("2026-11-24T19:37:16Z"), shown in Kosovo time: "24 November 2026, 20:37". */
export function formatDateTime(locale: Locale, isoInstant: string): string {
  const d = new Date(isoInstant);
  if (Number.isNaN(d.getTime())) return isoInstant;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Belgrade", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${formatDate(locale, `${get("year")}-${get("month")}-${get("day")}`)}, ${get("hour")}:${get("minute")}`;
}
