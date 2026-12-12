/**
 * Civic pictograms: the large decorative icons of the home page, drawn for
 * Licenca in the visual language of usa.gov's topic icons, not copied from them. Two-tone filled
 * objects with a navy outline, a pale teal inset, a teal main fill and, where the icon stands for an
 * answer, one small mark in that answer's status tone.
 *
 * Rules for every icon here:
 *  - viewBox 0 0 72 64 (wider than tall), objects resting on the same baseline (y 58 to 60);
 *  - outline 2.5 units in `--ink-deep` (about 2px at the default 56px width), round caps and joins;
 *  - fills only from tokens through the classes below; never a raw colour value;
 *  - whole-number or one-decimal coordinates; card corners 4, small parts 1.5.
 *
 * Decorative by default (`aria-hidden`). Pass `title` when the icon carries meaning on its own.
 * Small functional icons (buttons, tags, notices) stay lucide.
 */
import type { ReactNode, SVGProps } from "react";
import { cn } from "@/lib/utils";

/** Fills and strokes, from the design tokens. */
const C = {
  line: "stroke-ink-deep",
  noLine: "stroke-none",
  paper: "fill-surface",
  pale: "fill-band",
  /** The main object fill: the accent teal lifted toward white so the navy outline stays legible. */
  teal: "fill-[color-mix(in_srgb,var(--accent)_72%,var(--surface))]",
  deep: "fill-ink-deep",
  /** Text lines and small details inside an object. */
  rule: "stroke-accent",
  white: "stroke-surface",
  valid: "fill-valid",
  caution: "fill-caution",
  danger: "fill-danger",
  neutral: "fill-neutral",
} as const;

export type CivicIconProps = Omit<SVGProps<SVGSVGElement>, "children"> & {
  /** Makes the icon meaningful: `role="img"` with this accessible name. Without it the icon is hidden. */
  title?: string;
};

function CivicSvg({ title, className, children, ...rest }: CivicIconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 72 64"
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      {...(title ? { role: "img", "aria-label": title } : { "aria-hidden": true })}
      className={cn("h-auto w-14 shrink-0 overflow-visible", className)}
      {...rest}
    >
      {title && <title>{title}</title>}
      {children}
    </svg>
  );
}

/**
 * The licence card every answer icon starts from: a landscape card with a teal header band, a
 * photo with a holder silhouette, and three text lines. The status mark overlaps its lower right.
 */
function LicenceCard() {
  return (
    <g>
      <path className={cn(C.teal, C.line)} d="M4 20v-6a4 4 0 0 1 4-4h48a4 4 0 0 1 4 4v6Z" />
      <path className={cn(C.pale, C.line)} d="M4 20h56v24a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4Z" />
      <rect className={cn(C.paper, C.line)} x="10" y="25" width="13" height="16" rx="1.5" />
      <circle className={cn(C.teal, C.line)} cx="16.5" cy="31" r="3" />
      <path className={cn(C.teal, C.line)} d="M11.5 41a5 5 0 0 1 10 0Z" />
      <path className={C.rule} strokeWidth={2.5} d="M29 27h18M29 32.5h14M29 38h9" />
      <path className={C.white} strokeWidth={2} d="M10 15h8" />
    </g>
  );
}

/** The round status mark at the card's lower right. */
function StatusDisc({ tone }: { tone: "valid" | "caution" | "danger" | "neutral" }) {
  return <circle className={cn(C[tone], C.line)} cx="56" cy="47" r="13" />;
}

/** Valid: the licence card with a rosette seal and a tick. */
export function IconLicenceValid(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <LicenceCard />
      <path className={cn(C.valid, C.line)} d="M48.5 50.5 45 61l4-1.5 2.5 3.5 3-9.5M61.5 50.5 65 61l-4-1.5-2.5 3.5-3-9.5" />
      <path
        className={cn(C.valid, C.line)}
        d="M55 33A2.6 2.6 0 0 1 59.8 34.1A2.6 2.6 0 0 1 63.6 37.1A2.6 2.6 0 0 1 65.7 41.6A2.6 2.6 0 0 1 65.7 46.4A2.6 2.6 0 0 1 63.6 50.9A2.6 2.6 0 0 1 59.8 53.9A2.6 2.6 0 0 1 55 55A2.6 2.6 0 0 1 50.2 53.9A2.6 2.6 0 0 1 46.4 50.9A2.6 2.6 0 0 1 44.3 46.4A2.6 2.6 0 0 1 44.3 41.6A2.6 2.6 0 0 1 46.4 37.1A2.6 2.6 0 0 1 50.2 34.1A2.6 2.6 0 0 1 55 33Z"
      />
      <path className={C.white} strokeWidth={3} d="m50 44.2 3.5 3.5 6.5-7" />
    </CivicSvg>
  );
}

/** Suspended: the licence card with a pause mark. */
export function IconLicenceSuspended(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <LicenceCard />
      <StatusDisc tone="caution" />
      <path className={C.white} strokeWidth={3.5} strokeLinecap="butt" d="M52.5 41v12M59.5 41v12" />
    </CivicSvg>
  );
}

/** Revoked: the licence card struck through, with a cancel mark. */
export function IconLicenceRevoked(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <LicenceCard />
      <path className="stroke-danger" strokeWidth={3.5} d="M8 44 50 14" />
      <StatusDisc tone="danger" />
      <path className={C.white} strokeWidth={3} d="m51.5 42.5 9 9m0-9-9 9" />
    </CivicSvg>
  );
}

/** Expired: the licence card with a calendar whose last day is crossed out. */
export function IconLicenceExpired(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <LicenceCard />
      <path className={cn(C.caution, C.line)} d="M38 39v-5a3 3 0 0 1 3-3h24a3 3 0 0 1 3 3v5Z" />
      <path className={cn(C.paper, C.line)} d="M38 39h30v18a3 3 0 0 1-3 3H41a3 3 0 0 1-3-3Z" />
      <path className={C.line} d="M45 27v7M61 27v7" />
      <path className="stroke-ink-deep" strokeWidth={3} d="M44 45h.01M50 45h.01M56 45h.01M62 45h.01M44 52h.01M50 52h.01" />
      <path className="stroke-caution" strokeWidth={3} d="m56.5 49.5 6 6m0-6-6 6" />
    </CivicSvg>
  );
}

/** Altered document: a page with one line changed and its corner torn away. */
export function IconDocumentAltered(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <path className={cn(C.teal, C.line)} d="M20 10h28l10 10v36H20Z" />
      <path className={cn(C.pale, C.line)} d="M8 4h30l10 10v22l-5 3 2 5-6 3 1 5-5 6H8Z" />
      <path className={cn(C.paper, C.line)} d="M38 4v10h10Z" />
      <path className={C.rule} d="M14 16h14M14 22h26M14 34h24M14 40h18" />
      <path className="stroke-danger" strokeWidth={3} d="m14 28 3.5-2.5 3.5 4 3.5-4 3.5 4 3.5-4 3.5 4 3.5-4 3.5 4" />
      <path className={cn(C.pale, C.line)} d="M59 39l-5 3 2 5-6 3 1 5-5 6h13Z" />
    </CivicSvg>
  );
}

/** No such licence: an open, empty register folder under a magnifier. */
export function IconRegisterEmpty(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <path className={cn(C.teal, C.line)} d="M4 56V12a3 3 0 0 1 3-3h13l5 5h22a3 3 0 0 1 3 3v39Z" />
      <path className={cn(C.paper, C.line)} d="M9 56V20h33v36" />
      <path className={cn(C.pale, C.line)} d="M4 56l5-26h44l-5 26Z" />
      <path className={cn(C.neutral, C.line)} d="m55 45 11.5 11.5a2.5 2.5 0 0 1-3.5 3.5L51.5 48.5Z" />
      <circle className={cn(C.paper, C.line)} cx="46" cy="39" r="12" />
      <circle className={cn(C.pale, C.noLine)} cx="46" cy="39" r="8" />
      <path className="stroke-neutral" strokeWidth={2} d="M40.5 36.5a6 6 0 0 1 4-4" />
    </CivicSvg>
  );
}

/** Employers and authorities abroad: a hospital with a globe. */
export function IconHospitalAbroad(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <path className={cn(C.pale, C.line)} d="M8 58V18h34v40" />
      <rect className={cn(C.teal, C.line)} x="17" y="5" width="16" height="13" rx="1.5" />
      <path className={C.white} strokeWidth={3} d="M25 8.5v6M22 11.5h6" />
      <path className={cn(C.teal, C.noLine)} d="M13 25h5v5h-5zM22.5 25h5v5h-5zM32 25h5v5h-5zM13 35h5v5h-5zM32 35h5v5h-5z" />
      <path className={cn(C.paper, C.line)} d="M20 58V45h10v13" />
      <path className={C.line} d="M2 58h22" />
      <circle className={cn(C.teal, C.line)} cx="52" cy="42" r="15" />
      <ellipse className={C.line} cx="52" cy="42" rx="6.5" ry="15" />
      <path className={C.line} d="M37 42h30M39.5 34h25M39.5 50h25M52 27v30" />
    </CivicSvg>
  );
}

/** Clinics, inspectors and patients in Kosovo: a staff badge on a lanyard and an inspection clipboard. */
export function IconBadgeClipboard(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <rect className={cn(C.teal, C.line)} x="38" y="10" width="28" height="48" rx="3" />
      <rect className={cn(C.paper, C.line)} x="42" y="17" width="20" height="37" rx="1" />
      <rect className={cn(C.pale, C.line)} x="45.5" y="6" width="13" height="7" rx="1.5" />
      <path className="stroke-valid" strokeWidth={2.5} d="m45 25 2 2 3.5-3.5M45 34l2 2 3.5-3.5M45 43l2 2 3.5-3.5" />
      <path className={C.rule} d="M54 25.5h5M54 34.5h5M54 43.5h5" />
      <path className={cn(C.teal, C.line)} d="M11 2l9 16h5L16 2ZM31 2l-9 16h-5l9-16Z" />
      <path className={cn(C.pale, C.line)} d="M6 22a3 3 0 0 1 3-3h24a3 3 0 0 1 3 3v35a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3Z" />
      <rect className={cn(C.deep, C.line)} x="17" y="16" width="8" height="6" rx="1.5" />
      <circle className={cn(C.teal, C.line)} cx="21" cy="33" r="5" />
      <path className={cn(C.teal, C.line)} d="M13.5 47a7.5 7.5 0 0 1 15 0Z" />
      <path className={C.rule} d="M13 53h16" />
    </CivicSvg>
  );
}

/** The Chamber office: a public building with columns and a seal in its pediment. */
export function IconChamberOffice(props: CivicIconProps) {
  return (
    <CivicSvg {...props}>
      <path className={cn(C.teal, C.line)} d="M6 22 36 6l30 16Z" />
      <circle className={cn(C.paper, C.line)} cx="36" cy="16" r="3.5" />
      <rect className={cn(C.pale, C.line)} x="8" y="22" width="56" height="6" rx="1" />
      <path className={cn(C.paper, C.line)} d="M12 28h6v20h-6zM24 28h6v20h-6zM42 28h6v20h-6zM54 28h6v20h-6z" />
      <path className={C.rule} strokeWidth={2} d="M15 32v12M27 32v12M45 32v12M57 32v12" />
      <rect className={cn(C.pale, C.line)} x="8" y="48" width="56" height="5" rx="1" />
      <rect className={cn(C.teal, C.line)} x="3" y="53" width="66" height="6" rx="1" />
    </CivicSvg>
  );
}

/** The six answers of a check, by verdict, for the answer cards on the home page. */
export const ANSWER_ICON = {
  valid: IconLicenceValid,
  suspended: IconLicenceSuspended,
  revoked: IconLicenceRevoked,
  expired: IconLicenceExpired,
  tampered: IconDocumentAltered,
  not_found: IconRegisterEmpty,
} as const;
