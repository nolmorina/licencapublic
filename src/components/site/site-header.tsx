"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Menu, X } from "lucide-react";
import { FRAME } from "@/components/shared/layout";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { LanguageSwitch } from "./language-switch";
import { Band, Wordmark } from "./seal";

/**
 * One white bar, 72px high (56px under 768px), with no vertical padding: the navy band of the
 * identity hangs from the page's top edge on the content frame and ends on
 * the bar's foot. Beside it the drawn name over the descriptor (live text, from 1024px), and at the
 * right the main navigation as plain slate links with a thick blue underline on hover and on the
 * current page, then the language switch. Under 768px the navigation and the language switch fold
 * into a disclosure opened by a menu button. The demonstration sentence is in the footer.
 */
export function SiteHeader() {
  const { t } = useI18n();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [seenPath, setSeenPath] = useState(pathname);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Close the menu whenever the route changes (state derived during render, not in an effect).
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    setOpen(false);
  }

  const inIssuer = pathname.startsWith("/issuer");
  const onVerify = pathname === "/" || pathname.startsWith("/v/") || pathname.startsWith("/n/");
  const links = [
    { href: "/", label: t("common.nav.verifyShort"), active: onVerify, exact: pathname === "/" },
    { href: "/#how", label: t("common.nav.how"), active: false, exact: false },
    { href: "/issuer", label: t("common.nav.issuerShort"), active: inIssuer, exact: pathname === "/issuer" },
  ];
  const current = (l: (typeof links)[number]) => (l.exact ? "page" : l.active ? "true" : undefined);

  const underline =
    "underline-offset-[0.5em] decoration-brand decoration-4 hover:underline hover:text-ink aria-[current]:text-ink aria-[current]:underline";

  // The phone menu is a disclosure: Escape closes it from the button or from inside it (focus goes
  // back to the button), and it closes when keyboard focus leaves both. A pointer tap on a
  // non-focusable spot gives no new focus target (relatedTarget null) and leaves it as it is.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open || e.key !== "Escape") return;
    const inside = buttonRef.current?.contains(e.target as Node) || menuRef.current?.contains(e.target as Node);
    if (!inside) return;
    e.preventDefault();
    setOpen(false);
    buttonRef.current?.focus();
  };
  const onBlur = (e: React.FocusEvent) => {
    if (!open) return;
    const next = e.relatedTarget as Node | null;
    if (!next) return;
    if (buttonRef.current?.contains(next) || menuRef.current?.contains(next)) return;
    setOpen(false);
  };

  return (
    <header className="no-print bg-surface" onKeyDown={onKeyDown} onBlur={onBlur}>
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:font-bold focus:text-brand focus:shadow-lg">
        {t("common.nav.skipToContent")}
      </a>

      <div className={cn(FRAME, "flex min-h-14 items-stretch justify-between gap-2 md:h-18 md:gap-4")}>
        {/* Band 12u wide (u = 3.5px on phones, 4px from 768px); the name starts 3u from it. The same
            lockup at every width: the name's capitals level with the top of the rosette, the
            descriptor's baseline level with its foot. On a phone the descriptor is 14px (the smallest
            size allowed) and may take two lines (Albanian); the bar then grows and the band with it.
            From 768 to 1023px the navigation leaves no room for the descriptor: the name alone sits
            on the rosette's foot (baseline 1u above the band's end, less the 2/80.1 of the drawing
            below the baseline). */}
        <Link href="/" className="flex min-w-0 items-stretch gap-[10.5px] md:gap-3">
          <Band className="w-[42px] md:w-12" />
          <span className="flex min-w-0 flex-col pt-[9.41px] md:max-lg:justify-end md:max-lg:pt-0 md:max-lg:pb-[3.2px] lg:pt-[18.76px]">
            <Wordmark label={t("common.brand.name")} className="h-[28.04px] w-auto shrink-0 self-start md:h-[32.04px]" />
            <span className="mt-[3.56px] text-[0.875rem] leading-[15px] text-balance text-ink-2 md:max-lg:hidden lg:mt-1 lg:text-[0.9375rem] lg:whitespace-nowrap">
              {t("common.brand.registerOf")}
            </span>
          </span>
        </Link>

        <div className="flex translate-y-1 items-center gap-5 max-md:hidden lg:gap-8">
          <nav aria-label={t("common.nav.main")} className="flex items-center">
            <ul className="flex items-center gap-4 lg:gap-6">
              {links.map((l) => (
                <li key={l.href}>
                  <Link
                    href={l.href}
                    aria-current={current(l)}
                    className={cn("inline-flex min-h-11 items-center text-base whitespace-nowrap text-ink-2 lg:text-lg", underline)}
                  >
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <span aria-hidden="true" className="h-10 w-px shrink-0 bg-line" />
          <LanguageSwitch />
        </div>

        <button
          ref={buttonRef}
          type="button"
          aria-expanded={open}
          aria-controls="site-menu"
          aria-label={open ? t("common.nav.closeMenu") : t("common.nav.openMenu")}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex size-11 shrink-0 cursor-pointer items-center self-center justify-center rounded-xs text-ink-2 hover:bg-hover hover:text-ink md:hidden"
        >
          {open ? <X aria-hidden="true" strokeWidth={1.75} className="size-6" /> : <Menu aria-hidden="true" strokeWidth={1.75} className="size-6" />}
        </button>
      </div>

      <div
        ref={menuRef}
        id="site-menu"
        hidden={!open}
        className="border-y border-line md:hidden"
      >
        <nav aria-label={t("common.nav.main")} className={FRAME}>
          <ul className="flex flex-col py-2">
            {links.map((l) => (
              <li key={l.href}>
                <Link
                  href={l.href}
                  aria-current={current(l)}
                  onClick={() => setOpen(false)}
                  className={cn("flex min-h-12 items-center text-lg text-ink-2", underline)}
                >
                  {l.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className={cn(FRAME, "flex items-center border-t border-line py-2")}>
          <LanguageSwitch />
        </div>
      </div>
    </header>
  );
}
