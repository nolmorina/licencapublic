"use client";

import { GlyphCheck, GlyphCross } from "./status-glyphs";
import { useI18n } from "@/i18n/provider";
import { hexDigits } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import { HashSeal } from "./hash-seal";
import { MonoValue } from "./mono-value";

/**
 * The comparison at the centre of verification.
 *
 * Row 1 is the SHA-256 computed here from the JCS-canonical record; row 2 is the checksum read
 * from the smart contract. Both are shown as 16 groups of 4 characters in the same columns, with
 * a rail between them: a segment per group, green where the group is identical, red where it is
 * not. Differing characters are marked individually. The result is also stated in words.
 *
 * The two lines of eight groups sit side by side only when the component itself is wide enough
 * (a container query), so it behaves the same in a full panel and in a narrow column. Below 23rem
 * of its own width (any phone) the hashes are cut into four lines of four groups instead, still
 * group under group, so nothing runs past the edge at 320px (WCAG 1.4.10).
 *
 * This one component is used wherever two fingerprints are compared: the evidence panel, the
 * tamper demonstration, a timeline entry and the last anchoring step.
 */
export interface FingerprintCompareProps {
  /** SHA-256 of the canonical payload. */
  computed: string;
  /**
   * Where `computed` was computed, for its label: "browser" (default: the verifier's own browser) or
   * "server" (the office server, as in the issuing steps).
   */
  computedBy?: "browser" | "server";
  /** getChecksum(version - 1) from the contract. Null when it could not be read. */
  onChain: string | null;
  /** The Registry's version number of the record, for the label "getChecksum(n)". */
  version: number;
  /** The Registry's own reported checksum: shown small, as a claim. */
  registryClaim?: string | null;
  /** Mini seals beside the two labels. */
  seals?: boolean;
  /** Smaller type and no hints, for a timeline entry or an anchoring step. */
  compact?: boolean;
  className?: string;
}


export function FingerprintCompare({ computed, computedBy = "browser", onChain, version, registryClaim, seals = true, compact, className }: FingerprintCompareProps) {
  const { t } = useI18n();
  const computedLabel = t(computedBy === "server" ? "common.proof.computedHashServer" : "common.proof.computedHash");
  const a = hexDigits(computed) ?? "";
  const b = hexDigits(onChain);
  const differing = b ? Array.from(a).filter((c, i) => c !== b[i]).length : null;
  const identical = differing === 0;
  const group = (hex: string, g: number) => hex.slice(g * 4, g * 4 + 4);
  const tone = differing === null ? "neutral" : identical ? "valid" : "danger";

  // Visual lines of eight (or, when narrow, four) groups; within a line: row 1, the rail, row 2.
  const Line = ({ from, count = 8 }: { from: number; count?: 4 | 8 }) => (
    <div className={cn("grid items-center", count === 8 ? "grid-cols-[repeat(8,max-content)] sm:grid-cols-[auto_repeat(8,max-content)]" : "grid-cols-[repeat(4,max-content)] sm:grid-cols-[auto_repeat(4,max-content)]", compact ? "gap-x-1.5 [&_.hash]:text-[0.8125rem] @max-[24rem]:gap-x-1 @max-[24rem]:[&_.hash]:text-[0.75rem] @min-[30rem]:gap-x-2" : "gap-x-1.5 max-sm:[&_.hash-lg]:text-[0.8125rem] sm:gap-x-2.5")} aria-hidden="true">
      <span className="hash select-none pr-1 text-ink-3 max-sm:hidden">1</span>
      {Array.from({ length: count }, (_, k) => <Cell key={k} hex={a} other={b} g={from + k} />)}
      <span className="max-sm:hidden" />
      {Array.from({ length: count }, (_, k) => {
        const g = from + k;
        const same = b !== null && group(a, g) === group(b, g);
        return <span key={k} className={cn("my-1 h-0.5 rounded-full", b === null ? "bg-line-strong" : same ? "bg-valid" : "bg-danger")} />;
      })}
      <span className="hash select-none pr-1 text-ink-3 max-sm:hidden">2</span>
      {Array.from({ length: count }, (_, k) => (b ? <Cell key={k} hex={b} other={a} g={from + k} /> : <span key={k} className={cn(compact ? "hash" : "hash-lg", "text-ink-disabled")}>····</span>))}
    </div>
  );

  const Cell = ({ hex, other, g }: { hex: string; other: string | null; g: number }) => (
    <span className={cn(compact ? "hash" : "hash-lg", "text-ink")}>
      {Array.from(group(hex, g), (c, i) => {
        const diff = other !== null && c !== other[g * 4 + i];
        return <span key={i} className={diff ? "rounded-[2px] bg-mark-diff font-semibold text-danger-ink" : undefined}>{c}</span>;
      })}
    </span>
  );

  const Legend = ({ n, label, hint, hash }: { n: string; label: string; hint: string; hash: string | null }) => (
    <div className="flex items-center gap-2.5">
      {seals && !compact && <HashSeal hash={hash} tone={hash ? tone : "neutral"} size={28} decorative />}
      <div className="min-w-0">
        <p className="type-caption text-ink-2"><span aria-hidden="true" className="hash mr-1.5 text-ink-3">{n}</span>{label}</p>
        {!compact && <p className="hash text-ink-3">{hint}</p>}
      </div>
    </div>
  );

  return (
    <div className={cn("@container flex flex-col gap-3", className)}>
      <Legend n="1" label={computedLabel} hint={t("common.proof.computedHashHint")} hash={computed} />
      <div className="flex flex-col items-start gap-4 py-0.5 @max-[23rem]:hidden @[48rem]:flex-row @[48rem]:gap-2.5">
        <Line from={0} />
        <Line from={8} />
      </div>
      <div className="hidden flex-col items-start gap-3 py-0.5 @max-[23rem]:flex">
        {[0, 4, 8, 12].map((from) => <Line key={from} from={from} count={4} />)}
      </div>
      <Legend n="2" label={t("common.proof.onChainHash")} hint={t("common.proof.onChainHashHint", { index: version - 1 })} hash={onChain} />

      {/* The same information once, as text, for a screen reader. */}
      <p className="sr-only">
        {computedLabel}: {a}. {t("common.proof.onChainHash")}: {b ?? t("common.proof.notRead")}.
      </p>

      <p className={cn("flex items-center gap-2 font-semibold", compact ? "text-sm" : "text-[1.0625rem] leading-6", tone === "valid" ? "text-valid-ink" : tone === "danger" ? "text-danger-ink" : "text-neutral-ink")}>
        {differing === null ? null : identical ? <GlyphCheck className="size-5 shrink-0" /> : <GlyphCross className="size-5 shrink-0" />}
        {differing === null ? t("common.proof.notRead") : identical ? t("common.proof.matchCount") : t("common.proof.diffCount", { n: differing })}
      </p>

      {registryClaim && (
        <p className="flex flex-wrap items-center gap-x-2 type-caption font-normal text-ink-3">
          {t("common.proof.registryClaimNote")}
          <MonoValue value={(hexDigits(registryClaim) ?? registryClaim).toLowerCase()} truncate={[8, 8]} className="[&_.hash]:text-ink-3" />
        </p>
      )}
    </div>
  );
}
