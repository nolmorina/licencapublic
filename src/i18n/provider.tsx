"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { LOCALE_COOKIE, formatDate, formatDateTime, translate, type Locale, type MessageKey, type Translate, type Vars } from "./index";

interface I18n {
  locale: Locale;
  setLocale(locale: Locale): void;
  /** t("common.verdict.valid") or t("common.proof.versionOf", { n: 2, total: 4 }). */
  t: Translate;
  /** "2026-11-24" in the reader's language. */
  date(isoDate: string): string;
  /** An instant in the reader's language, Kosovo time. */
  dateTime(isoInstant: string): string;
}

const Ctx = createContext<I18n | null>(null);

export function LocaleProvider({ initialLocale, children }: { initialLocale: Locale; children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  const router = useRouter();

  const setLocale = useCallback((next: Locale) => {
    document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
    document.documentElement.lang = next;
    setLocaleState(next);
    router.refresh();
  }, [router]);

  const value = useMemo<I18n>(() => ({
    locale,
    setLocale,
    t: (key: MessageKey, vars?: Vars) => translate(locale, key, vars),
    date: (iso) => formatDate(locale, iso),
    dateTime: (iso) => formatDateTime(locale, iso),
  }), [locale, setLocale]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useI18n must be used inside LocaleProvider");
  return ctx;
}
