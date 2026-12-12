import { rgb, type RGB } from "pdf-lib";
import type { Tone } from "@/lib/ui/verdict";

/**
 * The colour tokens of src/app/globals.css that the documents use, as literal RGB. A PDF cannot read
 * CSS custom properties, so this is the one place where the token values are repeated; keep it in
 * step with globals.css (token name beside each).
 */
function hex(value: string): RGB {
  const n = parseInt(value.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

export const COLORS = {
  white: hex("#ffffff"), // --surface
  ink: hex("#1b1b1b"), // --ink
  ink2: hex("#3d4551"), // --ink-2
  ink3: hex("#5c6470"), // --ink-3
  inkDisabled: hex("#a9aeb1"), // --ink-disabled
  inkDeep: hex("#112f4e"), // --ink-deep
  lineStrong: hex("#a9aeb1"), // --line-strong
  brand: hex("#1a4480"), // --brand
  accent: hex("#0081a1"), // --accent
} as const;

/** --{tone} and --{tone}-ink, the two colours the not-in-force band and strip use. */
export const TONE_COLORS: Record<Tone, { tone: RGB; ink: RGB }> = {
  valid: { tone: hex("#146f3d"), ink: hex("#19512e") }, // --valid, --valid-ink
  caution: { tone: hex("#936f38"), ink: hex("#5c410a") }, // --caution, --caution-ink
  danger: { tone: hex("#b50909"), ink: hex("#8b0a03") }, // --danger, --danger-ink
  neutral: { tone: hex("#565c65"), ink: hex("#3d4551") }, // --neutral, --neutral-ink
};
