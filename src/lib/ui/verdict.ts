/**
 * How each verdict looks. One place, so the verdict screen, the timeline, the issuer list and the
 * certificate all agree. A verdict is always shown as word + icon + tone, never tone alone.
 */
import {
  GlyphAltered, GlyphExpired, GlyphNotFound, GlyphNotYetValid, GlyphRevoked, GlyphSuspended, GlyphUnverifiable, GlyphUntrusted, GlyphValid, GlyphWithdrawn,
  type StatusIcon,
} from "@/components/shared/status-glyphs";
import type { LicencePayload, LicenceStatus } from "../licence/types";
import { isExpired, isNotYetValid } from "../licence/types";
import type { Verdict } from "../licence/verify";

export type Tone = "valid" | "caution" | "danger" | "neutral";

export interface VerdictLook {
  tone: Tone;
  /** A solid status glyph (components/shared/status-glyphs.tsx): its shape carries the status too. */
  icon: StatusIcon;
}

export const VERDICT_LOOK: Record<Verdict, VerdictLook> = {
  valid: { tone: "valid", icon: GlyphValid },
  not_yet_valid: { tone: "caution", icon: GlyphNotYetValid },
  expired: { tone: "caution", icon: GlyphExpired },
  suspended: { tone: "caution", icon: GlyphSuspended },
  revoked: { tone: "danger", icon: GlyphRevoked },
  withdrawn: { tone: "neutral", icon: GlyphWithdrawn },
  tampered: { tone: "danger", icon: GlyphAltered },
  untrusted: { tone: "danger", icon: GlyphUntrusted },
  not_found: { tone: "neutral", icon: GlyphNotFound },
  unverifiable: { tone: "neutral", icon: GlyphUnverifiable },
};

/**
 * Tailwind classes per tone.
 *  solid   white text on the tone: the status tag, the pass strip, the destructive button. It also
 *          sets --glyph-cut to the tone, so a status glyph on it is white with its mark cut through
 *  surface the tinted surface with the tone's ink as text: tags, the pass header strip, alerts
 *  text    the tone as text or icon colour on white or on the page: the verdict word, the seal
 *  ink     the darker tone for body text on white
 *  border  a 1px border in the tone's border colour (decorative; never the only signal). The 2px
 *          card border in a tone is TONE_BORDER in components/shared/layout.tsx
 *  ring    the same as an inset ring, for tags and alerts
 *  dot     a small solid dot
 */
export const TONE_CLASS: Record<Tone, { solid: string; surface: string; text: string; ink: string; border: string; ring: string; dot: string }> = {
  valid: { solid: "bg-valid text-white [--glyph-cut:var(--valid)]", surface: "bg-valid-surface text-valid-ink", text: "text-valid", ink: "text-valid-ink", border: "border-valid-border", ring: "shadow-[inset_0_0_0_1px_var(--valid-border)]", dot: "bg-valid" },
  caution: { solid: "bg-caution text-white [--glyph-cut:var(--caution)]", surface: "bg-caution-surface text-caution-ink", text: "text-caution", ink: "text-caution-ink", border: "border-caution-border", ring: "shadow-[inset_0_0_0_1px_var(--caution-border)]", dot: "bg-caution" },
  danger: { solid: "bg-danger text-white [--glyph-cut:var(--danger)]", surface: "bg-danger-surface text-danger-ink", text: "text-danger", ink: "text-danger-ink", border: "border-danger-border", ring: "shadow-[inset_0_0_0_1px_var(--danger-border)]", dot: "bg-danger" },
  neutral: { solid: "bg-neutral text-white [--glyph-cut:var(--neutral)]", surface: "bg-neutral-surface text-neutral-ink", text: "text-neutral", ink: "text-neutral-ink", border: "border-neutral-border", ring: "shadow-[inset_0_0_0_1px_var(--neutral-border)]", dot: "bg-neutral" },
};

/** The status a licence shows today: its recorded status, or "expired" when active but past its date. */
export type DisplayStatus = LicenceStatus | "expired" | "not_yet_valid";

export function displayStatus(licence: Pick<LicencePayload, "status" | "validUntil"> & Partial<Pick<LicencePayload, "validFrom">>, now: Date = new Date()): DisplayStatus {
  if (licence.status !== "active") return licence.status;
  if (isExpired(licence, now)) return "expired";
  if (licence.validFrom && isNotYetValid({ validFrom: licence.validFrom }, now)) return "not_yet_valid";
  return "active";
}

export const STATUS_LOOK: Record<DisplayStatus, VerdictLook> = {
  active: VERDICT_LOOK.valid,
  expired: VERDICT_LOOK.expired,
  not_yet_valid: VERDICT_LOOK.not_yet_valid,
  suspended: VERDICT_LOOK.suspended,
  revoked: VERDICT_LOOK.revoked,
};

/** Middle truncation: "0x47e508ed…89edd71c". */
export function shortHash(hash: string, head = 10, tail = 8): string {
  return hash.length <= head + tail + 1 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/** The 64 hex characters of a checksum, without 0x, lower case. Null when it is not a checksum. */
export function hexDigits(hash: string | null | undefined): string | null {
  const m = typeof hash === "string" ? /^(?:0x)?([0-9a-fA-F]{64})$/.exec(hash) : null;
  return m ? m[1].toLowerCase() : null;
}
