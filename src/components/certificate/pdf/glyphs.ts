import type { DisplayStatus } from "@/lib/ui/verdict";

/**
 * The status glyphs of src/components/shared/status-glyphs.tsx as path data, for the PDF (the
 * glyphs there are JSX). Same 24 x 24 box: `body` is filled (or stroked) in the status colour,
 * `cut` is the mark drawn in white over it. Keep in step with status-glyphs.tsx.
 */
export interface GlyphPart {
  d: string;
  /** fill: filled; stroke: stroked with `width`. */
  paint: "fill" | "stroke";
  /** The status colour, or the white cut. */
  cut: boolean;
  width?: number;
}

const DISC = "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0Z";
const ROSETTE =
  "M12 2.6A2.6 2.6 0 0 1 16.7 3.86A2.6 2.6 0 0 1 20.14 7.3A2.6 2.6 0 0 1 21.4 12A2.6 2.6 0 0 1 20.14 16.7A2.6 2.6 0 0 1 16.7 20.14A2.6 2.6 0 0 1 12 21.4A2.6 2.6 0 0 1 7.3 20.14A2.6 2.6 0 0 1 3.86 16.7A2.6 2.6 0 0 1 2.6 12A2.6 2.6 0 0 1 3.86 7.3A2.6 2.6 0 0 1 7.3 3.86A2.6 2.6 0 0 1 12 2.6Z";
const CROSS = "M8.6 8.6l6.8 6.8M15.4 8.6l-6.8 6.8";

const body = (d: string): GlyphPart => ({ d, paint: "fill", cut: false });
const cut = (d: string, width: number): GlyphPart => ({ d, paint: "stroke", cut: true, width });

export const STATUS_GLYPHS: Record<DisplayStatus, GlyphPart[]> = {
  // GlyphValid: a rosette seal with a tick.
  active: [body(ROSETTE), cut("M7.9 12.2l2.9 2.9 5.3-5.6", 2.5)],
  // GlyphSuspended: a disc with two pause bars.
  suspended: [body(DISC), { d: "M8.4 7.6h2.6v8.8H8.4zM13 7.6h2.6v8.8H13z", paint: "fill", cut: true }],
  // GlyphRevoked: an octagon with a cross.
  revoked: [body("M21.6 15.97L15.97 21.6H8.03L2.4 15.97V8.03L8.03 2.4h7.94l5.63 5.63Z"), cut(CROSS, 2.6)],
  // GlyphExpired: a calendar sheet with its day crossed out.
  expired: [
    body("M3 7.5A2.5 2.5 0 0 1 5.5 5h13A2.5 2.5 0 0 1 21 7.5v12a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 19.5Z"),
    { d: "M8 2.3v3.4M16 2.3v3.4", paint: "stroke", cut: false, width: 2.6 },
    cut("M3.5 9.6h17", 1.6),
    cut("M9.6 12.9l4.8 4.8M14.4 12.9l-4.8 4.8", 2.3),
  ],
  // GlyphNotYetValid: a clock.
  not_yet_valid: [body(DISC), cut("M12 6.6V12l3.7 2.3", 2.4)],
};
