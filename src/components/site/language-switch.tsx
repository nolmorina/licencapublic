"use client";

import { Globe } from "lucide-react";
import { LOCALES, LOCALE_NAMES } from "@/i18n";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/**
 * Shqip / English: two text buttons after a small globe, as colorado.gov's utility links (a small
 * icon beside a small label). The current language is bold ink, the other a slate link.
 */
export function LanguageSwitch({ className }: { className?: string }) {
  const { locale, setLocale, t } = useI18n();
  return (
    <div role="group" aria-label={t("common.nav.language")} className={cn("flex items-center gap-1 text-ink-2", className)}>
      <Globe aria-hidden="true" strokeWidth={1.75} className="size-4 shrink-0" />
      {LOCALES.map((l, i) => (
        <span key={l} className="flex items-center gap-1">
          {i > 0 && <span aria-hidden="true" className="text-line-strong">|</span>}
          <button
            type="button"
            lang={l}
            aria-pressed={locale === l}
            onClick={() => setLocale(l)}
            className={cn(
              "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center px-1 text-sm lg:min-h-8",
              locale === l
                ? "font-bold text-ink"
                : "text-ink-2 underline decoration-1 underline-offset-[0.2em] hover:text-brand hover:decoration-2",
            )}
          >
            {LOCALE_NAMES[l]}
          </button>
        </span>
      ))}
    </div>
  );
}
