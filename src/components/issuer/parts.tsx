"use client";

/** Small pieces shared by the office screens: form fields, error notices, the error summary, the segmented filter. */
import { useEffect, useMemo, useRef } from "react";
import { CircleAlert } from "lucide-react";
import { Notice } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import type { Translate } from "@/i18n";
import { useI18n } from "@/i18n/provider";
import type { ApiErrorCode, OfficeErrorCode, RecordErrorCode, StaffErrorCode } from "@/lib/api-types";
import type { Profession, Specialty } from "@/lib/licence/profile";
import { cn } from "@/lib/utils";
import { useTabTitle } from "@/components/shared/tab-title";

/** Scroll an element into view; instantly when the reader asked for reduced motion. */
export function reveal(el: Element | null, block: ScrollLogicalPosition = "nearest") {
  if (!el) return;
  const reduce = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ block, behavior: reduce ? "auto" : "smooth" });
}

/**
 * Sets the tab title of a client page: "<title> · Licenca". It survives a change of the site's
 * language and is given back when the screen goes (see `useTabTitle`).
 */
export function usePageTitle(title: string | null) {
  const { t } = useI18n();
  useTabTitle(title ? `${title} · ${t("common.brand.name")}` : null);
}

/** The office's own codes, translated under `issuer.errors`; every other code is in `common.errors`. */
const STAFF_ERRORS: readonly (StaffErrorCode | RecordErrorCode)[] = [
  "not_in_good_standing", "measures_unreadable",
  "forbidden", "invalid_credentials", "invalid_code", "code_used", "locked", "rate_limited", "password_policy", "wrong_password", "username_taken",
  "pending_exists", "not_pending", "own_proposal", "credentials_recent", "proposer_inactive", "no_approver", "target_account",
  "below_minimum", "not_allowed_now", "own_account", "database_unavailable", "registrar_required",
];

/**
 * A translated sentence in which some values (usernames) are set in monospace and not translated.
 * Translate first WITHOUT those values: `translate` leaves "{username}" in place, and this puts
 * each one back as `<span class="hash" translate="no">`.
 */
export function richText(text: string, mono: Record<string, string>): React.ReactNode {
  return text.split(/(\{\w+\})/).map((part, i) => {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    return name && name in mono
      ? <span key={i} className="hash" translate="no">{mono[name]}</span>
      : part;
  });
}

/** Said whenever something waiting for a second person was proposed or decided: the office band re-reads its counts. */
export const OFFICE_COUNTS_CHANGED = "licenca:office-counts";
export function countsChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OFFICE_COUNTS_CHANGED));
}

/**
 * Said by the gate when the SAME account has signed in again and its kept page is on screen again:
 * whatever failed for want of a session (code `unauthorised`) reads again by itself. Nothing else
 * is reloaded and nothing is remounted, so what was typed in the page stays.
 */
export const OFFICE_RESUMED = "licenca:office-resumed";
export function officeResumed() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OFFICE_RESUMED));
}

/** Calls `retry` when the office is back after a re-sign-in, while `code` is `unauthorised`. */
export function useRetryWhenResumed(code: OfficeErrorCode | null | undefined, retry: (() => void) | undefined) {
  const latest = useRef(retry);
  useEffect(() => {
    latest.current = retry;
  });
  const waiting = code === "unauthorised" && retry !== undefined;
  useEffect(() => {
    if (!waiting) return;
    const again = () => latest.current?.();
    window.addEventListener(OFFICE_RESUMED, again);
    return () => window.removeEventListener(OFFICE_RESUMED, again);
  }, [waiting]);
}

/**
 * Focuses an element now or, while the page around it is inert (a confirm dialog is closing: the
 * page behind a modal stays inert until the dialog has left the DOM), as soon as it is free again.
 * Gives up after two seconds (e.g. the office page is hidden under the sign-in).
 */
export function focusWhenFree(get: () => HTMLElement | null | undefined, options?: FocusOptions) {
  if (typeof window === "undefined") return;
  const until = performance.now() + 2000;
  const attempt = () => {
    const el = get();
    if (el?.isConnected && !el.closest("[inert]")) {
      el.focus(options);
      return;
    }
    if (performance.now() < until) requestAnimationFrame(attempt);
  };
  attempt();
}

/** The page's main heading (its h1), made focusable by script only; for focus that has nowhere better to go. */
export function pageHeading(): HTMLElement | null {
  const heading = document.querySelector<HTMLElement>("#main h1, main h1");
  if (heading && !heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
  return heading;
}

/**
 * For a confirm dialog whose confirmation moves focus itself (to a result, the steps, a notice):
 * `finalFocus` stops the dialog sending focus back to its trigger after a confirmation, which would
 * override that focus or, with the trigger gone, drop it on <body>. Cancel and Escape still return
 * to the trigger. Call `confirmed()` in the confirming handler.
 */
export function useConfirmedFocus() {
  const confirmed = useRef(false);
  const waiting = useRef(false);
  return useMemo(() => ({
    confirmed: () => { confirmed.current = true; },
    /** A slow write runs (seconds): its trigger may keep focus meanwhile; the notice takes it later. */
    waiting: (on: boolean) => { waiting.current = on; },
    finalFocus: () => {
      const was = confirmed.current;
      confirmed.current = false;
      return !was || waiting.current;
    },
  }), []);
}

/**
 * A status notice that takes focus when it appears, so the result of an action is read out and
 * seen where the reader is taken. Give it a new `key` for each new result. A result that is a
 * sentence goes in `children` with no title: the header strip then names the kind ("Done").
 */
export function StatusNotice({ tone = "valid", title, children, className }: {
  tone?: "valid" | "neutral";
  title?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    focusWhenFree(() => ref.current);
  }, []);
  return (
    <div ref={ref} tabIndex={-1} className={cn("outline-none", className)}>
      <Notice tone={tone} role="status" title={title}>{children}</Notice>
    </div>
  );
}

/** The sentence for any office error code: the staff codes from `issuer.errors`, the rest from `common.errors`. */
export function officeErrorText(t: Translate, code: OfficeErrorCode): string {
  return (STAFF_ERRORS as readonly string[]).includes(code)
    ? t(`issuer.errors.${code as StaffErrorCode | RecordErrorCode}`)
    : t(`common.errors.${code as ApiErrorCode}`);
}

/**
 * A failure of the application's API, as a danger notice. It can take focus when it appears.
 * `retry` (a read that failed) adds the "Try again" button, and when the failure was an ended
 * session (`unauthorised`) the read is made again by itself once the same account is back.
 */
export function ErrorNotice({ title, code, actions, retry, focusOnMount = false, className }: {
  title: string;
  code: OfficeErrorCode;
  actions?: React.ReactNode;
  retry?: () => void;
  focusOnMount?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusOnMount) focusWhenFree(() => ref.current);
  }, [focusOnMount]);
  useRetryWhenResumed(code, retry);
  const buttons = retry
    ? <>{actions}<Button variant="secondary" size="sm" onClick={retry}>{t("common.action.retry")}</Button></>
    : actions;
  return (
    <div ref={ref} tabIndex={-1} className={cn("outline-none", className)}>
      <Notice tone="danger" role="alert" title={title} actions={buttons}>{officeErrorText(t, code)}</Notice>
    </div>
  );
}

/**
 * Shown at the top of a refused form: a short title and each problem as a link to its field.
 * It takes focus whenever `attempt` changes, so a second refused submit is announced again.
 */
export function ErrorSummary({ title, problems, message, attempt }: {
  title: string;
  problems: { id: string; text: string }[];
  message?: string;
  attempt: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [attempt]);
  return (
    <div ref={ref} tabIndex={-1} className="outline-none">
      <Notice tone="danger" role="alert" title={title}>
        {message && <p>{message}</p>}
        {problems.length > 0 && (
          <ul role="list" className="flex flex-col gap-0.5">
            {problems.map((p) => (
              <li key={p.id}>
                <a
                  href={`#${p.id}`}
                  className="font-bold text-danger-ink underline decoration-1 underline-offset-[0.15em] hover:decoration-2"
                  onClick={(event) => {
                    const target = document.getElementById(p.id);
                    if (!target) return;
                    event.preventDefault();
                    target.focus();
                    reveal(target, "center");
                  }}
                >
                  {p.text}
                </a>
              </li>
            ))}
          </ul>
        )}
      </Notice>
    </div>
  );
}

/**
 * One form field, as USWDS draws it: the bold label, the hint under it, the error under the hint,
 * then the control. The control is linked to the hint and the error by `describedBy(id, hint, error)`.
 * A field with an error gets the USWDS error mark: a 4px danger bar at its left.
 */
export function FormField({ id, label, hint, error, className, children }: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", error && "border-l-4 border-danger-border pl-3 sm:pl-4", className)}>
      <label htmlFor={id} className="text-base leading-6 font-bold text-ink">{label}</label>
      {hint && <p id={`${id}-hint`} className="max-w-[60ch] text-sm text-ink-2">{hint}</p>}
      {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
      {children}
    </div>
  );
}

/** An error message: 15px bold danger ink with an icon, so colour is not the only signal. */
export function FieldError({ id, children, className }: { id?: string; children: React.ReactNode; className?: string }) {
  const { t } = useI18n();
  return (
    <p id={id} className={cn("flex items-start gap-1.5 text-sm font-bold text-danger-ink", className)}>
      <CircleAlert aria-hidden="true" className="mt-[3px] size-4 shrink-0" strokeWidth={2} />
      <span><span className="sr-only">{t("issuer.form.errorPrefix")} </span>{children}</span>
    </p>
  );
}

/** The ids a control inside a FormField is described by. */
export function describedBy(id: string, hint: boolean, error: boolean): string | undefined {
  const ids = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean);
  return ids.length ? ids.join(" ") : undefined;
}

/** "Nurse", or for a specialist doctor "Specialist doctor · Cardiology". */
export function professionLabel(t: Translate, licence: { profession: Profession; specialty?: Specialty | undefined }): string {
  const profession = t(`common.profession.${licence.profession}`);
  return licence.specialty ? `${profession} · ${t(`common.specialty.${licence.specialty}`)}` : profession;
}

/** Text that says a link opens in a new tab, for screen readers. */
export function NewTab() {
  const { t } = useI18n();
  return <span className="sr-only"> {t("issuer.newTab")}</span>;
}

/**
 * The USWDS segmented button group: joined buttons with a 2px brand outline, the chosen one solid
 * navy with white text. `aria-pressed` carries the choice; the label of the group names what is
 * being chosen.
 */
export function Segmented<V extends string>({ label, value, options, onChange, disabled, className }: {
  label: string;
  value: V;
  options: { value: V; label: string; count?: number }[];
  onChange: (value: V) => void;
  /** Held: the choice shows but cannot change (a record is being written). */
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("inline-flex items-stretch", className)}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            aria-disabled={disabled || undefined}
            onClick={() => { if (!disabled) onChange(o.value); }}
            className={cn(
              "relative -ml-0.5 inline-flex h-10 items-center gap-2 border-2 border-brand px-4 text-sm font-bold whitespace-nowrap transition-colors duration-150 first:ml-0 first:rounded-l-md last:rounded-r-md focus-visible:z-10",
              on ? "z-[1] bg-ink-deep text-white border-ink-deep" : "bg-surface text-brand hover:bg-brand-subtle hover:text-brand-ink",
              disabled && !on && "cursor-not-allowed opacity-50 hover:bg-surface hover:text-brand",
            )}
          >
            {o.label}
            {o.count !== undefined && (
              <span className={cn("min-w-6 rounded-xs px-1.5 text-center text-sm leading-5 tabular-nums", on ? "bg-white/15 text-white" : "bg-sunken text-ink-2")}>{o.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
