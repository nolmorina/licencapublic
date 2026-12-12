"use client";

import { useMemo } from "react";
import type { StatusIcon } from "@/components/shared/status-glyphs";
import { useI18n } from "@/i18n/provider";
import { TONE_CLASS, hexDigits, shortHash, type Tone } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";

/**
 * The Hash Seal: a guilloché rosette drawn from a record's SHA-256.
 *
 * The same fingerprint always gives the same seal; one changed character gives a visibly
 * different one. Four rings take their lobes, amplitude, phase and strand count from the first
 * sixteen bytes, and 64 ticks around the rim show every hex character, so the picture is a
 * faithful rendering of the whole value and not a decoration.
 */
export interface HashSealProps {
  /** A checksum (with or without 0x). Null draws plain empty rings: there is no fingerprint to show. */
  hash: string | null;
  tone: Tone;
  /** Rendered size in px. Ticks are left out below 32px. */
  size?: number;
  /** Shown in the centre, e.g. the verdict's status glyph. */
  icon?: StatusIcon;
  /** Draw the rings in once (700ms each, staggered). */
  animate?: boolean;
  /** Hide from assistive technology when the same information is next to it as text. */
  decorative?: boolean;
  className?: string;
}

/** The radius of each ring and its opacity, in the seal's -100..100 space. */
export const SEAL_RINGS = [80, 64, 48, 32];
export const SEAL_OPACITY = [0.9, 0.75, 0.6, 0.45];
const STEPS = 360;

function ringPaths(bytes: number[], i: number): string[] {
  const lobes = 12 + (bytes[4 * i] % 13);
  const amplitude = 3 + (bytes[4 * i + 1] % 6);
  const phase = (bytes[4 * i + 2] / 255) * 2 * Math.PI;
  const strands = 2 + (bytes[4 * i + 3] % 3);
  const paths: string[] = [];
  for (let j = 0; j < strands; j += 1) {
    const turn = ((2 * Math.PI) / (lobes * strands)) * j;
    let d = "";
    for (let s = 0; s <= STEPS; s += 1) {
      const theta = (s / STEPS) * 2 * Math.PI;
      const r = SEAL_RINGS[i] + amplitude * Math.sin(lobes * (theta + turn) + phase);
      d += `${s === 0 ? "M" : "L"}${(r * Math.cos(theta)).toFixed(2)} ${(r * Math.sin(theta)).toFixed(2)}`;
    }
    paths.push(`${d}Z`);
  }
  return paths;
}

/**
 * The seal's geometry for a 64-character hex checksum, in SVG path data on the -100..100 square:
 * the strands of each ring (index = ring) and the 64 rim ticks as one path. The PDF documents draw
 * from it too.
 */
export function sealDrawing(hex: string): { rings: string[][]; ticks: string } {
  const bytes = Array.from({ length: 32 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
  const rings = SEAL_RINGS.map((_, i) => ringPaths(bytes, i));
  const ticks = Array.from(hex, (c, i) => {
    const angle = (i / 64) * 2 * Math.PI - Math.PI / 2;
    const length = 2 + parseInt(c, 16) * 0.5;
    const [x, y] = [Math.cos(angle), Math.sin(angle)];
    return `M${(90 * x).toFixed(2)} ${(90 * y).toFixed(2)}L${((90 + length) * x).toFixed(2)} ${((90 + length) * y).toFixed(2)}`;
  }).join("");
  return { rings, ticks };
}

export function HashSeal({ hash, tone, size = 96, icon: Icon, animate, decorative, className }: HashSealProps) {
  const { t } = useI18n();
  const hex = hexDigits(hash);
  const drawing = useMemo(() => (hex ? sealDrawing(hex) : null), [hex]);

  return (
    <span
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : hex ? t("common.proof.sealOf", { hash: shortHash(hex, 4, 4) }) : undefined}
      className={cn("relative inline-flex shrink-0 items-center justify-center", TONE_CLASS[tone].text, className)}
      style={{ width: size, height: size }}
    >
      <svg viewBox="-100 -100 200 200" width={size} height={size} fill="none" stroke="currentColor" className={animate ? "seal-draw" : undefined} aria-hidden="true">
        {drawing
          ? drawing.rings.map((paths, i) =>
              paths.map((d, j) => (
                <path key={`${i}-${j}`} d={d} pathLength={1} opacity={SEAL_OPACITY[i]} strokeWidth={size < 48 ? 0.75 : 0.9} vectorEffect="non-scaling-stroke"
                  style={animate ? { animationDelay: `${i * 80}ms` } : undefined} />
              )),
            )
          : SEAL_RINGS.map((r, i) => (
              <circle key={r} r={r} opacity={SEAL_OPACITY[i]} strokeWidth={0.9} strokeDasharray="2 5" vectorEffect="non-scaling-stroke" />
            ))}
        {drawing && size >= 32 && <path d={drawing.ticks} strokeWidth={size < 64 ? 0.75 : 1} vectorEffect="non-scaling-stroke" opacity={0.9} />}
      </svg>
      {Icon && size >= 40 && (
        <Icon aria-hidden="true" className="absolute" style={{ width: Math.round(size * 0.3), height: Math.round(size * 0.3) }} />
      )}
    </span>
  );
}
