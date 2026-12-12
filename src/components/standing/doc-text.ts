/**
 * The certificate's own texts in the chosen document language (German, English or Albanian). The
 * page chrome uses `useI18n()`; everything the certificate SAYS comes from here, so the screen and
 * the printed sheet speak the same language. English and Albanian come from the site's messages
 * (`standing.doc.*` and the shared words in `common`); German from `src/i18n/de/standing.ts`.
 */
import { translate, type MessageKey, type Vars } from "@/i18n";
import { standing as deStanding, terms as deTerms } from "@/i18n/de/standing";
import type { standing as enStanding } from "@/i18n/en/standing";
import type { Paths } from "@/i18n/types";
import type { MeasureCategory } from "@/lib/licence/measure";
import type { IssuerId, Profession, Specialty } from "@/lib/licence/profile";
import { recipientById } from "@/lib/licence/standing-recipients";
import { formatDocDate, type DocLanguage } from "./standing-model";

export type DocKey = Paths<typeof enStanding.doc>;

export interface DocText {
  lang: DocLanguage;
  t(key: DocKey, vars?: Vars): string;
  /** "2026-11-27" in the document language ("27. November 2026" in German). */
  date(isoDate: string): string;
  chamber(issuer: IssuerId): string;
  profession(profession: Profession): string;
  specialty(specialty: Specialty): string;
  /** A measure of the Ethical Council by its kind ("Rüge", "Critique", "Kritikë"). */
  measure(kind: MeasureCategory): string;
  /** The receiving authority's name: its own (official) name, "Other authority" translated, or a placeholder for an id no longer listed. */
  recipient(id: string): string;
}

const fill = (text: string, vars?: Vars) =>
  vars ? text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m)) : text;

function germanDoc(key: DocKey): string {
  let node: unknown = deStanding.doc;
  for (const part of key.split(".")) node = node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined;
  return typeof node === "string" ? node : key;
}

export function docText(lang: DocLanguage): DocText {
  const t = (key: DocKey, vars?: Vars) =>
    lang === "de" ? fill(germanDoc(key), vars) : translate(lang, `standing.doc.${key}` as MessageKey, vars);
  return {
    lang,
    t,
    date: (iso) => formatDocDate(lang, iso),
    chamber: (issuer) => (lang === "de" ? deTerms.chamber[issuer] : translate(lang, `common.issuer.${issuer}.name`)),
    profession: (p) => (lang === "de" ? deTerms.profession[p] : translate(lang, `common.profession.${p}`)),
    specialty: (s) => (lang === "de" ? deTerms.specialty[s] : translate(lang, `common.specialty.${s}`)),
    measure: (kind) => t(`measure.${kind}`),
    recipient: (id) => {
      if (id === "other") return t("recipientOther");
      return recipientById(id)?.name ?? t("recipientUnknown");
    },
  };
}
