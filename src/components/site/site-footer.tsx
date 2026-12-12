"use client";

import Link from "next/link";
import { FRAME } from "@/components/shared/layout";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { Mark, Wordmark } from "./seal";

/**
 * usa.gov's footer: a grey area with three columns under bold
 * headings, then the navy identifier band with the name, the demonstration sentence and the law.
 * Signed-in staff in the office see the identifier band only.
 */
export function SiteFooter() {
  const { t } = useI18n();
  const link = "link inline-flex min-h-11 items-center sm:min-h-8";
  return (
    <footer className="no-print mt-auto">
      {/* The public directory. Hidden while staff are signed in to the office (issuer-gate marks <html>). */}
      <div className="bg-sunken [[data-office]_&]:hidden">
        <div className={cn(FRAME, "grid gap-8 py-10 sm:grid-cols-2 sm:py-12 md:grid-cols-12 md:gap-8")}>
          <div className="flex flex-col gap-3 md:col-span-4">
            <p className="font-bold text-ink">{t("common.brand.registerOf")}</p>
            <p className="max-w-[40ch] text-sm text-ink-2">{t("common.brand.chambers")}</p>
          </div>
          <nav aria-label={t("common.footer.registerTitle")} className="flex flex-col gap-2 md:col-span-3">
            <p className="font-bold text-ink">{t("common.footer.registerTitle")}</p>
            <ul role="list" className="flex flex-col">
              <li><Link href="/" className={link}>{t("common.nav.verifyShort")}</Link></li>
              <li><Link href="/#how" className={link}>{t("common.nav.how")}</Link></li>
              <li><Link href="/issuer" className={link}>{t("common.nav.issuerShort")}</Link></li>
            </ul>
          </nav>
          <div className="flex flex-col gap-3 sm:col-span-2 md:col-span-5">
            <p className="font-bold text-ink">{t("common.footer.aboutTitle")}</p>
            <p className="max-w-[52ch] text-sm text-ink-2">{t("common.footer.builtOn")}</p>
          </div>
        </div>
      </div>
      <div className="on-dark bg-ink-deep text-white">
        <div className={cn(FRAME, "flex flex-col gap-3 py-6 text-sm sm:py-8")}>
          <div className="flex items-center gap-3">
            <Mark reversed className="size-10 shrink-0" />
            <Wordmark reversed label={t("common.brand.name")} className="h-7 w-auto" />
          </div>
          <p className="max-w-[80ch]">{t("common.brand.demoNotice")}</p>
          <p className="max-w-[80ch]">{t("common.footer.law")}</p>
        </div>
      </div>
    </footer>
  );
}
