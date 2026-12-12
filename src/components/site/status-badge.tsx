"use client";

import type { StatusIcon } from "@/components/shared/status-glyphs";
import { useI18n } from "@/i18n/provider";
import type { LicencePayload } from "@/lib/licence/types";
import { STATUS_LOOK, TONE_CLASS, displayStatus, type Tone } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";

/**
 * The four forms of a tag, after the USWDS tag (a solid block, no tinted border):
 *  solid    a solid block in the tone, white bold uppercase 14px, 2px radius. The status of the one
 *           record a view is about: the pass, a licence page's header, the certificate. At most a
 *           few per screen.
 *  outline  the same block in ink on white with a 1px ink border, for a neutral fact ("Version 2").
 *  ink      the same block in navy: the one marker that is not a status ("Current"). `tone` is ignored.
 *  inline   no block: the solid glyph in the tone and the word in the tone's ink. For lists and
 *           tables, where a column of solid blocks would shout, and for history entries.
 * The word is always there, so a tag never relies on colour; in `inline` the glyph's shape helps.
 */
export type TagVariant = "solid" | "outline" | "ink" | "inline";

const BLOCK = "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-xs px-2 text-sm leading-none font-bold tracking-[0.04em] uppercase whitespace-nowrap";

export function Tag({ tone, icon: Icon, children, variant = "solid", className }: {
  tone: Tone; icon?: StatusIcon; children: React.ReactNode; variant?: TagVariant; className?: string;
}) {
  if (variant === "inline")
    return (
      <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-sm leading-5 font-semibold whitespace-nowrap", TONE_CLASS[tone].ink, className)}>
        {Icon && <Icon aria-hidden="true" className={cn("size-4", TONE_CLASS[tone].text)} />}
        {children}
      </span>
    );
  return (
    <span className={cn(BLOCK, variant === "outline" ? "bg-surface text-ink shadow-[inset_0_0_0_1px_var(--ink-2)]" : variant === "ink" ? "bg-ink-deep text-white [--glyph-cut:var(--ink-deep)]" : TONE_CLASS[tone].solid, className)}>
      {Icon && <Icon aria-hidden="true" className="-ml-0.5 size-4" />}
      {children}
    </span>
  );
}

type StatusFields = Pick<LicencePayload, "status" | "validUntil"> & Partial<Pick<LicencePayload, "validFrom">>;

/**
 * A licence's status today. Solid by default (the record the view is about); `dense` is the form
 * for tables, lists and history entries: the solid glyph and the word, no block.
 */
export function StatusBadge({ licence, dense, className }: { licence: StatusFields; dense?: boolean; className?: string }) {
  const { t } = useI18n();
  const status = displayStatus(licence);
  const { tone, icon } = STATUS_LOOK[status];
  return (
    <Tag tone={tone} icon={dense ? icon : undefined} variant={dense ? "inline" : "solid"} className={className}>
      {t(`common.status.${status}`)}
    </Tag>
  );
}
