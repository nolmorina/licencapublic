"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { FingerprintCompare } from "@/components/shared/fingerprint-compare";
import { GlyphAltered, GlyphCheck, GlyphNotFound } from "@/components/shared/status-glyphs";
import { MonoValue } from "@/components/shared/mono-value";
import { StatusBadge, Tag } from "@/components/site/status-badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n";
import { diffPayloads, type FieldChange } from "@/lib/licence/diff";
import {
  LICENCE_STATUSES, PROFESSIONS, REASONS, SPECIALTIES,
  type LicenceStatus, type Profession, type Reason, type Specialty,
} from "@/lib/licence/types";
import type { TimelineEntry, VersionProof } from "@/lib/licence/verify";
import { cn } from "@/lib/utils";

/** Labels for the payload paths a change list can name. Anything else is shown by its path. */
const FIELD_LABEL: Record<string, MessageKey> = {
  licenceNumber: "common.field.licenceNumber",
  holderName: "common.field.holderName",
  profession: "common.field.profession",
  specialty: "common.field.specialty",
  status: "common.field.status",
  validFrom: "common.field.validFrom",
  validUntil: "common.field.validUntil",
  "event.reason": "common.field.event.reason",
  "@context": "common.field.@context",
  "@type": "common.field.@type",
};

/** The entry's own lines already say what happened, when and why. */
const NOT_LISTED = new Set(["event.type", "event.date", "event.reason"]);

/** Far enough ahead that an older entry shows the status it recorded, not today's expiry. */
const NO_EXPIRY = "9999-12-31";

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

interface TimelineItemProps {
  entry: TimelineEntry;
  /** The version recorded just before this one; null for the first. */
  previous: TimelineEntry | null;
  current: boolean;
}

/**
 * The USWDS process-list marker: a 40px circle with the version number (32px on a phone), and the
 * 2px line down to the next entry. The current version is filled navy; older ones are white with a
 * navy ring. A version that fails its check is drawn in the danger tone. The number is decorative:
 * the entry's own text says "Version n".
 */
export function Marker({ n, current, broken }: { n: number; current: boolean; broken?: boolean }) {
  return (
    <>
      <span aria-hidden="true" className="absolute top-8 bottom-0 left-[0.9375rem] w-0.5 bg-line-strong group-last/entry:hidden sm:top-10 sm:left-[1.1875rem]" />
      <span
        aria-hidden="true"
        className={cn(
          "absolute top-0 left-0 flex size-8 items-center justify-center rounded-full border-[3px] text-sm font-bold tabular-nums sm:size-10 sm:border-4 sm:text-base",
          broken
            ? current ? "border-danger bg-danger text-white" : "border-danger bg-surface text-danger-ink"
            : current ? "border-ink-deep bg-ink-deep text-white" : "border-ink-deep bg-surface text-ink-deep",
        )}
      >
        {n}
      </span>
    </>
  );
}

/** "Version 3" as an outlined ink tag, and "Current" as the one navy tag. */
function VersionTags({ n, current }: { n: number; current: boolean }) {
  const { t } = useI18n();
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Tag tone="neutral" variant="outline">{t("documents.timeline.version", { n })}</Tag>
      {current && <Tag tone="neutral" variant="ink">{t("documents.timeline.current")}</Tag>}
    </span>
  );
}

const ENTRY = "group/entry relative flex min-w-0 flex-col gap-4 pb-10 pl-11 last:pb-0 sm:pl-14";

/**
 * One version of a licence, as one step of a USWDS process list: what happened (bold), its version,
 * when, the status it left and why; what changed, as a small table; whether its fingerprint matches
 * the ledger; and, one click deeper, the comparison itself.
 */
export function TimelineItem({ entry, previous, current }: TimelineItemProps) {
  const { t, date, dateTime } = useI18n();
  const titleId = useId();
  const { proof, licence } = entry;
  const n = proof.version;
  const missing = proof.payload === null || proof.payload === undefined;

  // A version whose content does not match its fingerprint, or is missing, is never shown as an entry.
  if (!proof.match || licence === null) {
    const [title, detail] = missing
      ? (["documents.timeline.missingTitle", "documents.timeline.missingDetail"] as const)
      : proof.match
        ? (["documents.timeline.notALicenceTitle", "documents.timeline.notALicenceDetail"] as const)
        : (["documents.timeline.mismatchTitle", "documents.timeline.mismatchDetail"] as const);
    const Icon = missing ? GlyphNotFound : GlyphAltered;
    return (
      <li aria-labelledby={titleId} className={ENTRY}>
        <Marker n={n} current={current} broken />
        <div className="flex flex-col gap-2 pt-0.5 sm:pt-1.5">
          <h3 id={titleId} className="flex items-center gap-2 text-danger-ink">
            <Icon aria-hidden="true" className="size-6 shrink-0 text-danger" />
            {t(title)}
          </h3>
          <VersionTags n={n} current={current} />
        </div>
        <p className="max-w-[68ch] text-ink-2">{t(detail)}</p>
        {proof.match ? null : (
          <p className="flex items-center gap-2 text-sm font-semibold text-danger-ink">
            <Icon aria-hidden="true" className="size-5 shrink-0 text-danger" />
            {t(missing ? "documents.timeline.sealMissing" : "documents.timeline.sealMismatch")}
          </p>
        )}
        <Evidence proof={proof} missing={missing} />
      </li>
    );
  }

  const value = (path: string, raw: unknown): string => {
    if (raw === undefined || raw === null || raw === "") return t("documents.timeline.notSet");
    if (path === "status" && isOneOf<LicenceStatus>(LICENCE_STATUSES, raw)) return t(`common.status.${raw}`);
    if (path === "profession" && isOneOf<Profession>(PROFESSIONS, raw)) return t(`common.profession.${raw}`);
    if (path === "specialty" && isOneOf<Specialty>(SPECIALTIES, raw)) return t(`common.specialty.${raw}`);
    if (path === "event.reason" && isOneOf<Reason>(REASONS, raw)) return t(`common.eventReason.${raw}`);
    if ((path === "validFrom" || path === "validUntil") && typeof raw === "string") return date(raw);
    return typeof raw === "string" ? raw : JSON.stringify(raw);
  };

  let changes: FieldChange[] | null = null;
  if (previous?.proof.match && previous.licence) {
    changes = diffPayloads(previous.proof.payload, proof.payload).filter((c) => !NOT_LISTED.has(c.path));
  }
  const changesId = `${titleId}-changes`;

  return (
    <li aria-labelledby={titleId} className={ENTRY}>
      <Marker n={n} current={current} />

      <div className="flex flex-col gap-1 pt-0.5 sm:pt-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h3 id={titleId}>{t(`common.event.${licence.event.type}`)}</h3>
          <VersionTags n={n} current={current} />
        </div>
        <p className="text-sm text-ink-2">
          <span className="sr-only">{t("documents.timeline.recordedAt")} </span>
          <time dateTime={licence.event.date}>{dateTime(licence.event.date)}</time>
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-ink-2">
        <span className="sr-only">{t("documents.timeline.statusAfter")}:</span>
        <StatusBadge dense licence={current ? licence : { status: licence.status, validUntil: NO_EXPIRY }} />
        {licence.event.reason && (
          <span>
            <span className="font-semibold text-ink">{t("documents.timeline.reason")}: </span>
            {t(`common.eventReason.${licence.event.reason}`)}
          </span>
        )}
      </div>

      {previous === null && (
        <p className="max-w-[68ch] text-ink-2">
          {t("documents.timeline.issuedSummary", {
            number: licence.licenceNumber,
            holder: licence.holderName,
            profession: licence.specialty
              ? t("documents.profession.withSpecialty", {
                profession: t(`common.profession.${licence.profession}`),
                specialty: t(`common.specialty.${licence.specialty}`),
              })
              : t(`common.profession.${licence.profession}`),
            from: date(licence.validFrom),
            until: date(licence.validUntil),
          })}
        </p>
      )}
      {previous !== null && changes === null && (
        <p className="max-w-[68ch] text-ink-2">{t("documents.timeline.previousUnreadable")}</p>
      )}
      {changes !== null && changes.length === 0 && <p className="text-ink-2">{t("documents.timeline.noFieldChanged")}</p>}
      {changes !== null && changes.length > 0 && (
        <div className="flex max-w-[34rem] flex-col gap-1.5">
          <p id={changesId} className="text-sm font-bold text-ink">{t("documents.timeline.changes")}</p>
          <SideScroll labelledBy={changesId}>
            <table aria-labelledby={changesId} className="w-full border-collapse border border-line-strong text-sm">
              <thead className="bg-sunken text-left">
                <tr>
                  <th scope="col" className="w-[34%] border-b border-line-strong px-3 py-2 font-bold">{t("documents.timeline.colField")}</th>
                  <th scope="col" className="border-b border-line-strong px-3 py-2 font-bold">{t("documents.timeline.colBefore")}</th>
                  <th scope="col" className="border-b border-line-strong px-3 py-2 font-bold">{t("documents.timeline.colAfter")}</th>
                </tr>
              </thead>
              <tbody>
                {changes.map((c) => (
                  <tr key={c.path} className="border-t border-line first:border-t-0">
                    <th scope="row" className="px-3 py-2 text-left align-top font-semibold text-ink-2">
                      {FIELD_LABEL[c.path] ? t(FIELD_LABEL[c.path]) : c.path}
                    </th>
                    <td className="px-3 py-2 align-top text-ink-2">
                      <del className="decoration-ink-3">{value(c.path, c.before)}</del>
                    </td>
                    <td className="px-3 py-2 align-top font-semibold text-ink">
                      <ins className="no-underline">{value(c.path, c.after)}</ins>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SideScroll>
        </div>
      )}

      <p className="flex items-center gap-2 text-sm font-semibold text-valid-ink">
        <GlyphCheck aria-hidden="true" className="size-5 text-valid" />
        {t("documents.timeline.sealMatch")}
      </p>

      <Evidence proof={proof} missing={false} />
    </li>
  );
}

/** "Show the evidence": the shared comparison for this version and the exact text that was hashed. */
function Evidence({ proof, missing }: { proof: VersionProof; missing: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const n = proof.version;

  return (
    <div className="flex flex-col gap-3">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="-ml-3.5 self-start underline decoration-1 underline-offset-[0.15em] hover:decoration-2 max-sm:h-11"
      >
        {t(open ? "documents.timeline.hideEvidence" : "documents.timeline.showEvidence")}
        <span className="sr-only"> {t("documents.timeline.evidenceFor", { n })}</span>
        <ChevronDown data-icon="inline-end" aria-hidden="true" strokeWidth={2} className={cn("transition-transform duration-200", open && "rotate-180")} />
      </Button>

      <div
        id={panelId}
        hidden={!open}
        role="region"
        aria-label={t("documents.timeline.evidenceLabel", { n })}
        className="relative flex min-w-0 flex-col gap-4 rounded-sm border-l-4 border-accent bg-sunken p-4 max-sm:-ml-11 max-sm:p-3 sm:p-5"
      >
        {missing ? (
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-bold text-ink">{t("common.proof.onChainHash")}</p>
            {proof.onChain ? (
              <MonoValue value={proof.onChain} truncate={[10, 8]} what={t("common.proof.onChainHash")} />
            ) : (
              <p className="text-sm text-ink-2">{t("common.proof.notRead")}</p>
            )}
          </div>
        ) : (
          <>
            <FingerprintCompare compact computed={proof.computed} onChain={proof.onChain} version={n} registryClaim={proof.registryClaim} />
            <div className="flex min-w-0 flex-col gap-1.5">
              <p className="text-sm text-ink-2">
                <span className="font-bold text-ink">{t("documents.timeline.hashedText")}</span>
                {" · "}{t("documents.timeline.hashedMeta", { bytes: proof.bytes })}
              </p>
              <pre
                tabIndex={0}
                role="region"
                aria-label={t("documents.timeline.hashedTextFor", { n })}
                translate="no"
                className="hash max-h-60 overflow-auto rounded-sm border border-line-strong bg-surface p-3 whitespace-pre-wrap text-ink-2"
              >
                {proof.canonical}
              </pre>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Lets a table scroll sideways when it does not fit (a narrow screen with the reader's own text
 * spacing, WCAG 1.4.10 and 1.4.12). Only while it actually scrolls is it a labelled, focusable
 * region, so a keyboard can scroll it; otherwise it adds no tab stop and no landmark.
 */
function SideScroll({ labelledBy, children }: { labelledBy: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // A ResizeObserver reports once on observe, then whenever the box or the table changes size.
    const observer = new ResizeObserver(() => setScrolls(el.scrollWidth > el.clientWidth + 1));
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      className="overflow-x-auto"
      {...(scrolls ? { role: "region", tabIndex: 0, "aria-labelledby": labelledBy } : {})}
    >
      {children}
    </div>
  );
}
