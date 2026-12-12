/**
 * Status glyphs: the small marks of a status, a verdict or a check, drawn for 16-24px in the hand of
 * the civic pictograms (`civic-icons.tsx`): solid shapes, no thin outline, one cut-out mark.
 *
 * Rules for every glyph here:
 *  - viewBox 0 0 24 24; the body is filled with `currentColor` (the tone, through a text class);
 *  - the inner mark (tick, cross, bars, hands) is drawn in the "cut" colour, `--glyph-cut`, which is
 *    white by default. On a solid tone background (a tag, the pass strip) the cut is set to that
 *    background (`TONE_CLASS[tone].solid` does it), so the glyph reads as a white body with the mark
 *    cut through it;
 *  - the SHAPE also carries the status, so it never relies on colour alone: rosette = valid,
 *    disc with bars = suspended, octagon = revoked, calendar = expired, clock = not yet in force,
 *    torn sheet = altered, magnifier = not found, shield = untrusted, disc with "?" = unverifiable,
 *    sheet with a bar struck through = withdrawn from public view.
 *
 * They take the props a lucide icon takes where a status icon is accepted (`className`, `style`,
 * `strokeWidth`, `aria-hidden`); `strokeWidth` is accepted and ignored, the weight is fixed.
 * Decorative by default (`aria-hidden`); pass `title` to make one meaningful on its own.
 */
import type { ComponentType, CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface GlyphProps {
  className?: string;
  style?: CSSProperties;
  /** Accepted for compatibility with lucide call sites; ignored. */
  strokeWidth?: number | string;
  "aria-hidden"?: boolean | "true" | "false";
  title?: string;
}

/** Anything that can stand as a status icon: a glyph from this file or a lucide icon. */
export type StatusIcon = ComponentType<GlyphProps>;

/** The cut-out mark: stroked in `--glyph-cut` (see `.glyph-cut` in globals.css). */
const CUT = "glyph-cut";

function make(name: string, body: ReactNode): StatusIcon {
  function Glyph({ className, style, title }: GlyphProps) {
    return (
      <svg
        viewBox="0 0 24 24"
        xmlns="http://www.w3.org/2000/svg"
        width={24}
        height={24}
        fill="currentColor"
        stroke="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        focusable="false"
        {...(title ? { role: "img", "aria-label": title } : { "aria-hidden": true })}
        className={cn("size-4 shrink-0", className)}
        style={style}
      >
        {title && <title>{title}</title>}
        {body}
      </svg>
    );
  }
  Glyph.displayName = name;
  return Glyph;
}

const DISC = <circle cx="12" cy="12" r="10" />;
const ROSETTE =
  "M12 2.6A2.6 2.6 0 0 1 16.7 3.86A2.6 2.6 0 0 1 20.14 7.3A2.6 2.6 0 0 1 21.4 12A2.6 2.6 0 0 1 20.14 16.7A2.6 2.6 0 0 1 16.7 20.14A2.6 2.6 0 0 1 12 21.4A2.6 2.6 0 0 1 7.3 20.14A2.6 2.6 0 0 1 3.86 16.7A2.6 2.6 0 0 1 2.6 12A2.6 2.6 0 0 1 3.86 7.3A2.6 2.6 0 0 1 7.3 3.86A2.6 2.6 0 0 1 12 2.6Z";
const CROSS = "m8.6 8.6 6.8 6.8m0-6.8-6.8 6.8";
/** A dot in the cut colour, for "!" and "?". */
const dot = (x: number, y: number) => <circle className="glyph-cut-fill" cx={x} cy={y} r="1.45" />;

/** Valid, active: a rosette seal with a tick. */
export const GlyphValid = make("GlyphValid", (
  <>
    <path d={ROSETTE} />
    <path className={CUT} strokeWidth={2.5} fill="none" d="m7.9 12.2 2.9 2.9 5.3-5.6" />
  </>
));

/** Suspended: a disc with two pause bars. */
export const GlyphSuspended = make("GlyphSuspended", (
  <>
    {DISC}
    <path className="glyph-cut-fill" d="M8.4 7.6h2.6v8.8H8.4zM13 7.6h2.6v8.8H13z" />
  </>
));

/** Revoked: an octagon (the stop sign's shape) with a cross. */
export const GlyphRevoked = make("GlyphRevoked", (
  <>
    <path d="M21.6 15.97 15.97 21.6H8.03L2.4 15.97V8.03L8.03 2.4h7.94l5.63 5.63Z" />
    <path className={CUT} strokeWidth={2.6} fill="none" d={CROSS} />
  </>
));

/** Expired: a calendar sheet with its day crossed out. */
export const GlyphExpired = make("GlyphExpired", (
  <>
    <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h13A2.5 2.5 0 0 1 21 7.5v12a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 19.5Z" />
    <path stroke="currentColor" strokeWidth={2.6} d="M8 2.3v3.4M16 2.3v3.4" />
    <path className={CUT} strokeWidth={1.6} fill="none" d="M3.5 9.6h17" />
    <path className={CUT} strokeWidth={2.3} fill="none" d="m9.6 12.9 4.8 4.8m0-4.8-4.8 4.8" />
  </>
));

/** Not yet in force: a clock. */
export const GlyphNotYetValid = make("GlyphNotYetValid", (
  <>
    {DISC}
    <path className={CUT} strokeWidth={2.4} fill="none" d="M12 6.6V12l3.7 2.3" />
  </>
));

/** Altered: a sheet with a torn edge and a changed (zigzag) line. */
export const GlyphAltered = make("GlyphAltered", (
  <>
    <path d="M4.5 3.5A1.5 1.5 0 0 1 6 2h8.6L19.5 6.9V12l-2.3 1.7 1.5 2.7-2.7 1.4.8 2.7L15 22H6a1.5 1.5 0 0 1-1.5-1.5Z" />
    <path className={CUT} strokeWidth={1.5} fill="none" d="M14.4 2.4v4.8h4.8" />
    <path className={CUT} strokeWidth={2} fill="none" d="m7.2 13.6 1.9-2 1.9 2 1.9-2 1.9 2" />
  </>
));

/** Withdrawn from public view: a clean sheet (folded corner) with its text struck out by one wide bar. */
export const GlyphWithdrawn = make("GlyphWithdrawn", (
  <>
    <path d="M4.5 3.5A1.5 1.5 0 0 1 6 2h8.6L19.5 6.9v13.6A1.5 1.5 0 0 1 18 22H6a1.5 1.5 0 0 1-1.5-1.5Z" />
    <path className={CUT} strokeWidth={1.5} fill="none" d="M14.4 2.4v4.8h4.8" />
    <path className={CUT} strokeWidth={3} fill="none" d="M8 14h8" />
  </>
));

/** Not found: a magnifier over nothing. */
export const GlyphNotFound = make("GlyphNotFound", (
  <>
    <circle cx="10.3" cy="10.3" r="8" />
    <path stroke="currentColor" strokeWidth={3.4} d="m16.4 16.4 4.6 4.6" />
    <path className={CUT} strokeWidth={2.3} fill="none" d="M7 10.3h6.6" />
  </>
));

/** Untrusted: a shield with an exclamation mark. */
export const GlyphUntrusted = make("GlyphUntrusted", (
  <>
    <path d="M12 1.6 3.6 4.9v6.4c0 5.2 3.5 9.4 8.4 11.1 4.9-1.7 8.4-5.9 8.4-11.1V4.9Z" />
    <path className={CUT} strokeWidth={2.5} fill="none" d="M12 7v5.8" />
    {dot(12, 16.4)}
  </>
));

/** Could not be checked: a disc with a question mark. */
export const GlyphUnverifiable = make("GlyphUnverifiable", (
  <>
    {DISC}
    <path className={CUT} strokeWidth={2.3} fill="none" d="M9.3 9.3a2.8 2.8 0 1 1 4 2.5c-.8.4-1.3 1-1.3 1.9v.4" />
    {dot(12, 17.3)}
  </>
));

/** A check that passed: a disc with a tick. */
export const GlyphCheck = make("GlyphCheck", (
  <>
    {DISC}
    <path className={CUT} strokeWidth={2.5} fill="none" d="m7.4 12.3 3.1 3.1 6.1-6.4" />
  </>
));

/** A check that failed: a disc with a cross. */
export const GlyphCross = make("GlyphCross", (
  <>
    {DISC}
    <path className={CUT} strokeWidth={2.5} fill="none" d={CROSS} />
  </>
));

/** A check that could not be made: a disc with a dash. */
export const GlyphDash = make("GlyphDash", (
  <>
    {DISC}
    <path className={CUT} strokeWidth={2.5} fill="none" d="M7.5 12h9" />
  </>
));

/** Information: a disc with an "i". */
export const GlyphInfo = make("GlyphInfo", (
  <>
    {DISC}
    <path className={CUT} strokeWidth={2.5} fill="none" d="M12 11v5.6" />
    {dot(12, 7.5)}
  </>
));

/** Caution: a triangle with an exclamation mark. */
export const GlyphWarning = make("GlyphWarning", (
  <>
    <path d="M10.2 3.1a2.1 2.1 0 0 1 3.6 0l8.3 14.4a2.1 2.1 0 0 1-1.8 3.1H3.7a2.1 2.1 0 0 1-1.8-3.1Z" />
    <path className={CUT} strokeWidth={2.4} fill="none" d="M12 8.6v4.8" />
    {dot(12, 16.8)}
  </>
));

/** An error: a disc with an exclamation mark. */
export const GlyphAlert = make("GlyphAlert", (
  <>
    {DISC}
    <path className={CUT} strokeWidth={2.5} fill="none" d="M12 6.8v6.2" />
    {dot(12, 16.8)}
  </>
));
