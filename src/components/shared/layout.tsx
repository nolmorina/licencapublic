/**
 * The page skeleton every screen shares, so margins, spacing and heading sizes are decided once.
 *
 *   <Page>                       frame: max width, gutters, vertical padding, gap between sections
 *     <PageHeader title lead />  the h1 and one sentence
 *     <Section title>            an h2 block; 24px between its heading and content
 *       <Panel>                  a white surface: tables, detail lists, the evidence
 *         <DetailList><DetailRow label>value</DetailRow></DetailList>
 *
 * Rhythm: 56px between sections on desktop and 40px on a phone; 24px inside
 * a section; 16px or 24px padding inside a panel. Do not add outer margins of your own to these.
 *
 * The card recipe ("Civic", from usa.gov): white, 2px teal border, 4px radius, a small shadow
 * (`card-civic`). `Panel raised`, `SectionCard` and `ServiceCard` use it; a plain `Panel` is the
 * calm data surface (1px grey border, no shadow).
 */
import type { ReactNode } from "react";
import Link from "next/link";
import { type LucideIcon } from "lucide-react";
import { GlyphAlert, GlyphCheck, GlyphInfo, GlyphWarning, type StatusIcon } from "@/components/shared/status-glyphs";
import type { Tone } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import { NoticeKind } from "./notice-kind";

/** The frame's horizontal part alone, for a band that must line up with the header. */
export const FRAME = "mx-auto w-full max-w-[75rem] px-4 sm:px-6 lg:px-8";

export function Page({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn(FRAME, "flex flex-1 flex-col gap-10 py-8 sm:gap-14 sm:py-12", className)}>{children}</div>;
}

/** The page title. `display` is for the home page only. `aside` sits at the right on desktop (one primary action). */
export function PageHeader({ title, lead, back, aside, display, className }: {
  title: ReactNode; lead?: ReactNode; back?: ReactNode; aside?: ReactNode; display?: boolean; className?: string;
}) {
  return (
    <header className={cn("flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between", className)}>
      <div className="flex min-w-0 flex-col gap-2">
        {back && <div className="text-sm">{back}</div>}
        <h1 className={display ? "type-display" : undefined}>{title}</h1>
        {lead && <p className="type-body-lg max-w-[68ch] text-ink-2">{lead}</p>}
      </div>
      {aside && <div className="flex shrink-0 flex-wrap items-center gap-2">{aside}</div>}
    </header>
  );
}

/**
 * A titled block of a page. The heading is an h2 unless `level` says otherwise. Civic (from
 * colorado.gov): the heading at the left, a 1px rule running to the right edge, then the `aside`
 * (one small link or button) at the far right. `rule={false}` drops the rule. Under 480px the rule
 * is dropped when there is an aside, and the aside goes under the heading.
 */
export function Section({ title, lead, aside, id, level = 2, rule = true, children, className }: {
  title?: ReactNode; lead?: ReactNode; aside?: ReactNode; id?: string; level?: 2 | 3; rule?: boolean; children: ReactNode; className?: string;
}) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-6", className)}>
      {(title || aside) && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-2 min-[30rem]:flex-row min-[30rem]:items-center min-[30rem]:gap-4">
            {title && <Heading id={id} className="min-w-0 max-w-[40ch]">{title}</Heading>}
            {rule && <span aria-hidden="true" className={cn("h-px min-w-6 flex-1 bg-line-strong", aside && "max-[29.99rem]:hidden")} />}
            {aside && <div className="flex shrink-0 flex-wrap items-center gap-2">{aside}</div>}
          </div>
          {lead && <p className="max-w-[68ch] text-ink-2">{lead}</p>}
        </div>
      )}
      {children}
    </section>
  );
}

/** The small uppercase link at the end of a section rule ("View all"). Pass it as `Section`'s `aside`. */
export function SectionLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="inline-flex min-h-11 items-center type-kicker text-brand underline decoration-1 underline-offset-[0.15em] hover:text-brand-ink hover:decoration-2 sm:min-h-6">
      {children}
    </Link>
  );
}

/**
 * A section drawn as its own card: the teal card, the heading (bold 19px sans h2) in a header strip,
 * a dotted teal rule inset by the card padding, then the content. For a page made of several
 * distinct blocks side by side (the office's licence page). `flush` removes the body padding, for a
 * DetailList or a table. `tone` replaces the teal border with a status tone (a status block only).
 * Never put a Panel inside it.
 */
export function SectionCard({ title, lead, aside, id, flush, tone, children, className }: {
  title: ReactNode; lead?: ReactNode; aside?: ReactNode; id?: string; flush?: boolean; tone?: Tone; children: ReactNode; className?: string;
}) {
  return (
    <section aria-labelledby={id} className={cn("card-civic min-w-0 overflow-hidden", tone && TONE_BORDER[tone], className)}>
      <div className="px-4 pt-4 sm:px-6 sm:pt-5">
        <div className="flex flex-col gap-3 pb-4 rule-dotted sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-col gap-1">
            <h2 id={id} className="text-lg leading-6 sm:text-[1.1875rem] sm:leading-[1.625rem]">{title}</h2>
            {lead && <p className="max-w-[68ch] text-sm text-ink-2">{lead}</p>}
          </div>
          {aside && <div className="flex shrink-0 flex-wrap items-center gap-2">{aside}</div>}
        </div>
      </div>
      <div className={cn(!flush && "flex flex-col gap-6 p-4 sm:p-6")}>{children}</div>
    </section>
  );
}

/** The 2px card border in a status tone, for the verdict pass and a status card. The only place a card border changes colour. */
export const TONE_BORDER: Record<Tone, string> = {
  valid: "border-valid",
  caution: "border-caution",
  danger: "border-danger",
  neutral: "border-neutral",
};

/**
 * The usa.gov service card: an optional icon at the top left (a civic pictogram from
 * `civic-icons.tsx`, about 56px wide; a lucide icon is drawn at 32px in accent ink), a dotted teal
 * rule, a Merriweather title (brand blue when it is a link, ink when static), then plain text. With `href` the whole card is one
 * link (hover: brand border, underlined title); without it the card is a static block. Put several
 * in a grid on the `band` background (`<Band>`), gap 24px. `titleAs` sets the heading level (h3 by
 * default, under a Section's h2). `icon` may be any node (a Tag, for example) instead of a lucide icon.
 */
export function ServiceCard({ title, children, href, icon, iconClassName, titleAs = "h3", footer, className }: {
  title: ReactNode; children?: ReactNode; href?: string; icon?: LucideIcon | ReactNode; iconClassName?: string;
  titleAs?: "h2" | "h3" | "h4"; footer?: ReactNode; className?: string;
}) {
  const Title = titleAs;
  const iconNode = isLucide(icon)
    ? (() => {
        const Icon = icon;
        return <Icon aria-hidden="true" className={cn("size-8 text-accent-ink", iconClassName)} strokeWidth={1.5} />;
      })()
    : icon;
  const body = (
    <>
      <div className={cn("flex min-h-8 items-end justify-center pb-3 rule-dotted", !iconNode && "min-h-0 pb-0")}>{iconNode}</div>
      <Title className={cn("font-serif text-lg leading-[1.625rem]", href ? "text-brand group-hover/card:underline group-hover/card:decoration-1 group-hover/card:underline-offset-[0.15em]" : "text-ink")}>
        {title}
      </Title>
      {children && <div className="flex flex-col gap-3 text-base text-ink">{children}</div>}
      {footer && <div className="mt-auto pt-2">{footer}</div>}
    </>
  );
  const shape = cn("card-civic flex h-full min-w-0 flex-col gap-3 px-4 pt-5 pb-7 sm:px-5", className);
  return href ? (
    <Link href={href} className={cn(shape, "group/card transition-colors duration-150 hover:border-brand")}>
      {body}
    </Link>
  ) : (
    <div className={shape}>{body}</div>
  );
}

function isLucide(icon: unknown): icon is LucideIcon {
  return typeof icon === "function" || (typeof icon === "object" && icon !== null && "$$typeof" in icon && "render" in icon);
}

/**
 * A full-width band (pale teal by default, usa.gov's card background; `tone="sunken"` for grey),
 * with its content back on the frame. Place it OUTSIDE a `Page` (as a sibling, between two Pages),
 * never inside one. `className` goes on the inner frame.
 */
export function Band({ children, className, tone = "band" }: { children: ReactNode; className?: string; tone?: "band" | "sunken" }) {
  return (
    <div className={cn("w-full", tone === "band" ? "bg-band" : "bg-sunken")}>
      <div className={cn(FRAME, "py-10 sm:py-14", className)}>{children}</div>
    </div>
  );
}

/**
 * usa.gov's call-out: a pale teal box, an icon, a serif title, a sentence, and one navy button
 * at the right (stacked on a phone). `action` is the button (a `Link` with `buttonVariants()`).
 * `icon` is a civic pictogram element (`<IconChamberOffice className="w-20" />`) or a lucide icon.
 */
export function Callout({ title, children, icon, action, id, className }: {
  title: ReactNode; children?: ReactNode; icon?: LucideIcon | ReactNode; action?: ReactNode; id?: string; className?: string;
}) {
  const iconNode = isLucide(icon)
    ? (() => {
        const Icon = icon;
        return <Icon aria-hidden="true" className="size-12 shrink-0 text-accent-ink" strokeWidth={1.25} />;
      })()
    : icon;
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-5 rounded-md bg-band px-5 py-6 sm:px-8 sm:py-8 md:flex-row md:items-center md:gap-8", className)}>
      {iconNode}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <h2 id={id} className="font-serif text-[1.375rem] leading-8 sm:text-[1.625rem] sm:leading-9">{title}</h2>
        {children && <div className="max-w-[68ch] text-ink-2">{children}</div>}
      </div>
      {action && <div className="flex shrink-0 flex-wrap gap-2">{action}</div>}
    </section>
  );
}

/**
 * A white surface. `raised` is the full teal card, for an object that sits above the page (the
 * evidence, a form's result); the default is the calm data surface (1px grey border, no shadow) for
 * tables and lists. `tone` (with `raised`) swaps the teal border for a status tone. `flush` removes
 * the padding, for a table or a detail list that brings its own rows. Never put a Panel inside a Panel.
 */
export function Panel({ children, raised, flush, tone, className }: { children: ReactNode; raised?: boolean; flush?: boolean; tone?: Tone; className?: string }) {
  return (
    <div className={cn(raised || tone ? "card-civic" : "rounded-md border border-line-strong bg-surface", tone && TONE_BORDER[tone], !flush && "p-4 sm:p-6", className)}>
      {children}
    </div>
  );
}

/** Label and value rows: label 15px bold ink-2 in a 180px column, value 17px ink; stacked on a phone. Put it in a flush Panel. */
export function DetailList({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn("divide-y divide-line", className)}>{children}</dl>;
}

export function DetailRow({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-h-12 flex-col gap-0.5 px-4 py-3 sm:flex-row sm:items-baseline sm:gap-4 sm:px-6", className)}>
      <dt className="shrink-0 text-sm font-semibold text-ink-2 sm:w-[11.25rem]">{label}</dt>
      <dd className="min-w-0 flex-1 text-base text-ink">{children}</dd>
    </div>
  );
}

/** The default mark of each tone: a solid status glyph, in the tone (status-glyphs.tsx). */
const NOTICE_ICON: Record<Tone, StatusIcon> = { valid: GlyphCheck, neutral: GlyphInfo, caution: GlyphWarning, danger: GlyphAlert };
/**
 * A notice is a notification, drawn as one: a solid header strip in the tone that carries the glyph
 * and the title, over a white body, the whole framed by a 2px line in the same colour (decided
 * 2026-11-26, replacing the USWDS left bar). Caution is the warning yellow with ink text; the
 * others carry white text (each at least 6:1 on its colour).
 */
const NOTICE_HEAD: Record<Tone, string> = {
  valid: "bg-valid text-white [--glyph-cut:var(--valid)]",
  danger: "bg-danger text-white [--glyph-cut:var(--danger)]",
  caution: "bg-caution-border text-ink [--glyph-cut:var(--caution-border)]",
  neutral: "bg-brand text-white [--glyph-cut:var(--brand)]",
};
const NOTICE_EDGE: Record<Tone, string> = { valid: "border-valid", danger: "border-danger", caution: "border-caution-border", neutral: "border-brand" };

/**
 * An inline notification: a header strip in the tone with the status glyph and the bold title,
 * then the text and any actions on white. Without a title the strip names the kind of notice
 * ("Note", "Important", "Done", "Problem").
 * Use it rarely: for something the reader must not miss. `role` defaults to none; pass "alert" for
 * an error that just happened, "status" for a notice that appeared.
 */
export function Notice({ tone = "neutral", title, children, actions, icon, role, className }: {
  tone?: Tone; title?: ReactNode; children?: ReactNode; actions?: ReactNode; icon?: StatusIcon; role?: "alert" | "status"; className?: string;
}) {
  const Icon = icon ?? NOTICE_ICON[tone];
  const body = children || actions;
  return (
    <div role={role} className={cn("overflow-hidden rounded-sm border-2 bg-surface", NOTICE_EDGE[tone], className)}>
      <div className={cn("flex items-start gap-2.5 px-4 py-2.5 [&_.hash]:text-inherit", NOTICE_HEAD[tone], !body && "py-3")}>
        <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0" strokeWidth={2} />
        <p className="min-w-0 font-bold">{title ?? <NoticeKind tone={tone} />}</p>
      </div>
      {body && (
        <div className="flex flex-col gap-3 px-4 pt-3 pb-4 text-ink-2">
          {children && <div>{children}</div>}
          {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
        </div>
      )}
    </div>
  );
}

/** A caption label over a value, as on the pass and the certificate: 14px ink-3 over 17px semibold ink. */
export function Field({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-0.5", className)}>
      <span className="type-caption font-normal text-ink-3">{label}</span>
      <span className="text-base font-semibold text-ink">{children}</span>
    </div>
  );
}
