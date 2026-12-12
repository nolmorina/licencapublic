import { cn } from "@/lib/utils";
import { ROSETTE_SKELETON, WORDMARK_PATH } from "./brand-paths";

/*
 * The identity (the register seal): a fixed 12-fold rosette on a navy
 * square, the name outlined from Merriweather Bold, and the band that hangs from the top of the
 * page. The rosette is never generated from a hash, coloured by status or animated; only the
 * product's Hash Seal varies. This is the small grade (24 to 95 px): the skeleton alone.
 */

function Rosette({ stroke }: { stroke: string }) {
  return (
    <g transform="translate(60 60) scale(0.5)" fill="none" stroke={stroke} strokeWidth="6">
      {ROSETTE_SKELETON.map((d, i) => <path key={i} d={d} />)}
    </g>
  );
}

/** The emblem: the white rosette on a navy square. `reversed` drops the field, for use on navy. */
export function Mark({ className, reversed }: { className?: string; reversed?: boolean }) {
  return (
    <svg viewBox="0 0 120 120" aria-hidden="true" className={className} fill="none">
      {!reversed && <rect width="120" height="120" fill="var(--ink-deep)" />}
      <Rosette stroke="#fff" />
    </svg>
  );
}

/** The header band: navy, as wide as the emblem and as high as the bar, the emblem at its foot. */
export function Band({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("flex shrink-0 items-end bg-ink-deep", className)}>
      <Mark reversed className="aspect-square w-full" />
    </span>
  );
}

/** "Licenca", drawn once for every language. Never set the name as live text beside the emblem. */
export function Wordmark({ className, reversed, label }: { className?: string; reversed?: boolean; label: string }) {
  return (
    <svg viewBox="0 0 267.93 80.1" role="img" aria-label={label} className={className}>
      <path d={WORDMARK_PATH} fill={reversed ? "#fff" : "var(--ink-deep)"} />
    </svg>
  );
}

/** Kept for existing imports. */
export function Seal({ className }: { className?: string }) {
  return <Mark className={className} />;
}
