"use client";

import type { ReactNode } from "react";
import { Field, TONE_BORDER } from "@/components/shared/layout";
import type { StatusIcon } from "@/components/shared/status-glyphs";
import { StatusBadge } from "@/components/site/status-badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n/provider";
import type { LicencePayload } from "@/lib/licence/types";
import { TONE_CLASS, type Tone } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";

/**
 * The pass's header band, like the header of an official card: navy with white text for a licence
 * in force, the solid status tone otherwise. `--glyph-cut` is the band's own colour, so the glyph
 * reads as white with its mark cut through.
 */
const STRIP: Record<Tone, string> = {
  valid: "bg-ink-deep text-white [--glyph-cut:var(--ink-deep)]",
  caution: TONE_CLASS.caution.solid,
  danger: TONE_CLASS.danger.solid,
  neutral: TONE_CLASS.neutral.solid,
};

/** The fields of a pass that can be compared with the register's record. */
export type PassField = "holderName" | "profession" | "specialty" | "licenceNumber" | "validFrom" | "validUntil" | "status";

/**
 * The credential as an object: the
 * Civic card with a 2px border in the status tone and the 12px corner kept for the pass alone, a
 * solid header band (navy for a licence in force, "Issued by …"; otherwise the status tone, so a
 * revoked, suspended or expired pass says so across its top in white bold), the holder, the profession and a two-column field grid.
 * A specialist doctor's specialty follows the profession on its line ("Specialist doctor · Cardiology"), so the
 * grid keeps the same four fields for every profession and every pass has the same shape.
 *
 * `unconfirmed` is the same shape for what an altered file claims: a dashed border and no shadow, the
 * status as a plain word instead of a tag, and each entry in `differs` marked with the register's
 * value under it. An unconfirmed pass is never shown as trustworthy.
 */
export function LicencePass({
  licence, tone, strip, stripIcon: StripIcon, seal, unconfirmed, differs, label, className,
}: {
  licence: LicencePayload;
  tone: Tone;
  strip: ReactNode;
  /** A solid status glyph (status-glyphs.tsx), drawn white on the strip. */
  stripIcon?: StatusIcon;
  seal?: ReactNode;
  unconfirmed?: boolean;
  /** Field -> the register's value, shown when it differs from the pass. */
  differs?: Partial<Record<PassField, string>>;
  /** Accessible name; defaults to "Licence of <name>". */
  label?: string;
  className?: string;
}) {
  const { t, date } = useI18n();

  const value = (field: PassField, children: ReactNode) => {
    const theirs = differs?.[field];
    if (theirs === undefined) return children;
    return (
      <span className="flex flex-col items-start gap-0.5">
        <span className="rounded-xs bg-mark-diff px-1 text-danger-ink">
          {children}
          <span className="sr-only"> ({t("verify.result.pass.differs")})</span>
        </span>
        <span className="type-caption font-normal text-ink-3">{t("verify.result.pass.registerValue", { value: theirs })}</span>
      </span>
    );
  };

  return (
    <article
      aria-label={label ?? t("verify.result.pass.label", { name: licence.holderName })}
      className={cn(
        "overflow-hidden rounded-2xl border-2 bg-surface",
        unconfirmed ? "border-dashed border-danger-border" : cn("shadow-card", TONE_BORDER[tone]),
        className,
      )}
    >
      <p className={cn("flex min-h-11 items-start gap-2.5 px-4 py-3 text-sm leading-5 font-bold sm:px-6", STRIP[tone])}>
        {StripIcon && <StripIcon aria-hidden="true" className="size-5 shrink-0" />}
        <span className="min-w-0">{strip}</span>
      </p>
      <div className="flex flex-col gap-4 p-4 sm:p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-[1.375rem] leading-7 font-bold text-ink [overflow-wrap:anywhere]">
              {value("holderName", licence.holderName)}
            </p>
            <p className="flex flex-wrap items-start gap-x-1.5 text-sm text-ink-2">
              {value("profession", t(`common.profession.${licence.profession}`))}
              {(licence.specialty !== undefined || differs?.specialty !== undefined) && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="sr-only">, {t("common.field.specialty")}: </span>
                  {value("specialty", licence.specialty ? t(`common.specialty.${licence.specialty}`) : t("verify.result.pass.none"))}
                </>
              )}
            </p>
          </div>
          {seal}
        </div>
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-line pt-4">
          <Field label={t("common.field.licenceNumber")}>
            {value("licenceNumber", <span translate="no" className="hash-lg">{licence.licenceNumber}</span>)}
          </Field>
          <Field label={t("common.field.status")}>
            {value("status", unconfirmed ? t(`common.status.${licence.status}`) : <StatusBadge licence={licence} />)}
          </Field>
          <Field label={t("common.field.validFrom")}>
            {value("validFrom", <time dateTime={licence.validFrom}>{date(licence.validFrom)}</time>)}
          </Field>
          <Field label={t("common.field.validUntil")}>
            {value("validUntil", <time dateTime={licence.validUntil}>{date(licence.validUntil)}</time>)}
          </Field>
        </div>
      </div>
    </article>
  );
}

/** A pass-shaped placeholder while the check runs. */
export function PassSkeleton({ className }: { className?: string }) {
  const block = "rounded-xs";
  return (
    <div aria-hidden="true" className={cn("overflow-hidden rounded-2xl border-2 border-line-strong bg-surface", className)}>
      <div className="h-11 bg-sunken" />
      <div className="flex flex-col gap-4 p-4 sm:p-6">
        <div className="flex flex-col gap-2">
          <Skeleton className={cn(block, "h-6 w-48")} />
          <Skeleton className={cn(block, "h-4 w-24")} />
        </div>
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-line pt-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex flex-col gap-1.5">
              <Skeleton className={cn(block, "h-3.5 w-20")} />
              <Skeleton className={cn(block, "h-5 w-28")} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
