"use client";

/**
 * The anchoring of one record, step by step as the server reports it: canonical form, SHA-256,
 * sent to the Registry, registered, confirmed on-chain. One component for the issuing form, the
 * batch queue and the licence page, so the three tell the same story with the same indicators.
 */
import { forwardRef, useCallback, useId, useState } from "react";
import { Check, X } from "lucide-react";
import { GlyphAlert, GlyphCheck, GlyphCross, GlyphWarning } from "@/components/shared/status-glyphs";
import { FingerprintCompare } from "@/components/shared/fingerprint-compare";
import { HashSeal } from "@/components/shared/hash-seal";
import { MonoValue } from "@/components/shared/mono-value";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import type { AnchorStep, AnchorStreamLine, AnchoredLicence, OfficeErrorCode } from "@/lib/api-types";
import { OfficeError, officeErrorCode } from "@/lib/client/api";
import { cn } from "@/lib/utils";
import { officeErrorText } from "./parts";

export const STEP_ORDER = ["canonicalised", "hashed", "submitted", "registered", "confirmed"] as const;
export type StepName = (typeof STEP_ORDER)[number];

type StepData = { [K in StepName]?: Extract<AnchorStep, { step: K }> };

export interface AnchorRun {
  status: "idle" | "running" | "done" | "failed";
  steps: StepData;
  /** When the run started and when each step arrived (ms, this browser's clock), for the elapsed times. */
  startedAt?: number;
  times?: Partial<Record<StepName, number>>;
  error?: OfficeErrorCode;
  fields?: string[];
  licence?: AnchoredLicence;
}

export const IDLE_RUN: AnchorRun = { status: "idle", steps: {} };

export function startedRun(): AnchorRun {
  return { status: "running", steps: {}, startedAt: Date.now(), times: {} };
}

export function withStep(run: AnchorRun, step: AnchorStep): AnchorRun {
  return {
    ...run,
    steps: { ...run.steps, [step.step]: step } as StepData,
    times: { ...run.times, [step.step]: Date.now() },
  };
}

export type AnchorOutcome =
  | { ok: true; licence: AnchoredLicence }
  | { ok: false; error: OfficeErrorCode; fields?: string[] };

type AnchorCall = (onLine: (line: AnchorStreamLine) => void) => Promise<void>;

/** Runs one issuing or event call and keeps its steps as they arrive. */
export function useAnchorRun() {
  const [run, setRun] = useState<AnchorRun>(IDLE_RUN);

  const execute = useCallback(async (call: AnchorCall): Promise<AnchorOutcome> => {
    setRun(startedRun());
    const box: { outcome: AnchorOutcome | null } = { outcome: null };
    try {
      await call((line) => {
        if (line.type === "step") setRun((r) => withStep(r, line.step));
        else if (line.type === "done") box.outcome = { ok: true, licence: line.licence };
        else box.outcome = { ok: false, error: line.error, fields: line.fields };
      });
    } catch (err) {
      box.outcome = { ok: false, error: officeErrorCode(err), fields: err instanceof OfficeError ? err.fields : undefined };
    }
    const outcome: AnchorOutcome = box.outcome ?? { ok: false, error: "unexpected" };
    setRun((r) => (outcome.ok
      ? { ...r, status: "done", licence: outcome.licence }
      : { ...r, status: "failed", error: outcome.error, fields: outcome.fields }));
    return outcome;
  }, []);

  const reset = useCallback(() => setRun(IDLE_RUN), []);
  return { run, execute, reset };
}

export type StepState = "done" | "active" | "pending" | "failed";

export function stepStates(run: AnchorRun): StepState[] {
  const firstMissing = STEP_ORDER.findIndex((name) => !run.steps[name]);
  return STEP_ORDER.map((name, i) => {
    if (run.steps[name]) return "done";
    if (i !== firstMissing) return "pending";
    return run.status === "running" ? "active" : run.status === "failed" ? "failed" : "pending";
  });
}

/** True once the run has reported at least one step: a request refused at once has nothing to show. */
export function hasSteps(run: AnchorRun): boolean {
  return Object.keys(run.steps).length > 0;
}

/**
 * The 16px state mark used wherever a record is being anchored: a ring (waiting), a blue arc
 * (working), a filled ink circle with a check (done), a red circle with a cross (failed), and a
 * caution mark for a batch row that needs correcting. The word beside it always says the same.
 */
export function Indicator({ state, className }: { state: StepState | "attention"; className?: string }) {
  const base = cn("relative inline-flex size-4 shrink-0 items-center justify-center rounded-full", className);
  if (state === "done") return <span aria-hidden="true" className={cn(base, "text-ink-deep")}><GlyphCheck className="size-4" /></span>;
  if (state === "failed") return <span aria-hidden="true" className={cn(base, "text-danger")}><GlyphCross className="size-4" /></span>;
  if (state === "attention") return <span aria-hidden="true" className={cn(base, "text-caution")}><GlyphWarning className="size-4" /></span>;
  if (state === "active")
    return (
      <span aria-hidden="true" className={base}>
        <svg viewBox="0 0 16 16" className="size-4 animate-spin [animation-duration:900ms]">
          <circle cx="8" cy="8" r="6.75" fill="none" stroke="var(--line-strong)" strokeWidth="1.5" />
          <path d="M8 1.25a6.75 6.75 0 0 1 6.75 6.75" fill="none" stroke="var(--brand)" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </span>
    );
  return <span aria-hidden="true" className={cn(base, "border-2 border-line-strong")} />;
}

/**
 * The 40px numbered circle of the process list, as on the home page's "How the check works": a
 * navy ring with the number (working: brand ring turning), filled navy with a check (done), a grey
 * ring (waiting), filled danger with a cross (failed).
 */
function StepMarker({ state, n }: { state: StepState; n: number }) {
  const base = "absolute top-0 left-0 flex size-10 items-center justify-center rounded-full font-bold";
  if (state === "done") return <span aria-hidden="true" className={cn(base, "bg-ink-deep text-white")}><Check className="size-5" strokeWidth={3} /></span>;
  if (state === "failed") return <span aria-hidden="true" className={cn(base, "bg-danger text-white")}><X className="size-5" strokeWidth={3} /></span>;
  if (state === "active")
    return (
      <span aria-hidden="true" className={cn(base, "bg-surface text-ink-deep")}>
        <svg viewBox="0 0 40 40" className="absolute inset-0 size-10 animate-spin [animation-duration:1100ms]">
          <circle cx="20" cy="20" r="18" fill="none" stroke="var(--line)" strokeWidth="4" />
          <path d="M20 2a18 18 0 0 1 18 18" fill="none" stroke="var(--brand)" strokeWidth="4" strokeLinecap="round" />
        </svg>
        <span className="relative">{n}</span>
      </span>
    );
  return <span aria-hidden="true" className={cn(base, "border-4 border-line-strong bg-surface text-ink-3")}>{n}</span>;
}

/** "4.2 s" or "18 ms": how long a step took, from the previous step's arrival. */
function elapsed(run: AnchorRun, name: StepName): string | null {
  const at = run.times?.[name];
  if (at === undefined) return null;
  const i = STEP_ORDER.indexOf(name);
  const before = i === 0 ? run.startedAt : run.times?.[STEP_ORDER[i - 1]];
  if (before === undefined) return null;
  const ms = Math.max(0, at - before);
  if (ms < 10) return null; // steps reported in the same instant: a time would be noise
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** What a screen reader hears as the run moves on: a handful of short messages. */
function useAnnouncement(run: AnchorRun): string {
  const { t } = useI18n();
  if (run.status === "idle") return "";
  if (run.status === "done") return t("issuer.steps.announce.done");
  if (run.status === "failed") return t("issuer.steps.announce.failed", { message: officeErrorText(t, run.error ?? "unexpected") });
  if (run.steps.registered) return t("issuer.steps.announce.registered");
  if (run.steps.submitted) return t("issuer.steps.announce.submitted");
  return t("issuer.steps.announce.started");
}

export interface AnchorStepsProps {
  run: AnchorRun;
  /** A new record (POST, a contract is deployed) or a new version of an existing one (PUT). */
  kind: "create" | "update";
  /** The level of the list's heading in the page around it. */
  headingLevel?: 2 | 3 | 4;
  /**
   * No live region of its own: for a run that is one of several (an approved batch), where the
   * caller announces the final result once instead of every step of every row.
   */
  quiet?: boolean;
  /** Shown above the steps once the run is done: the result. */
  result?: React.ReactNode;
  /** Offered when the run stopped: "Try again" and the like. */
  failureActions?: React.ReactNode;
  className?: string;
}

/**
 * The steps as a vertical list: 44px rows with the indicator, the label and the step's fact at the
 * right in monospace, joined by a thin rail. The last step shows the two fingerprints aligned:
 * the one computed here and the one the contract returns. The heading takes focus when the
 * caller asks (pass a ref), so a screen reader starts at the anchoring.
 */
export const AnchorSteps = forwardRef<HTMLHeadingElement, AnchorStepsProps>(function AnchorSteps(
  { run, kind, headingLevel = 2, quiet = false, result, failureActions, className },
  headingRef,
) {
  const { t } = useI18n();
  const uid = useId();
  const announcement = useAnnouncement(run);
  const states = stepStates(run);
  const [showCanonical, setShowCanonical] = useState(false);
  const { canonicalised, hashed, registered, confirmed } = run.steps;
  const Heading = headingLevel === 2 ? "h2" : headingLevel === 3 ? "h3" : "h4";
  const title = run.status === "done" ? t("issuer.steps.titleDone") : run.status === "failed" ? t("issuer.steps.titleFailed") : t("issuer.steps.title");

  const detail: Record<StepName, React.ReactNode> = {
    canonicalised: canonicalised && <span className="hash text-ink-3">{t("issuer.steps.canonicalised.fact", { bytes: canonicalised.bytes })}</span>,
    hashed: hashed && <MonoValue value={hashed.checksum} truncate={[10, 8]} what={t("issuer.steps.hashed.what")} />,
    submitted: run.steps.submitted && <span translate="no" className="hash text-ink-3">{kind === "create" ? "POST /api/v1/TAR" : "PUT /api/v1/TAR/{id}"}</span>,
    registered: registered && <span className="hash text-ink-3">{t("issuer.steps.registered.version", { n: registered.version })}</span>,
    confirmed: confirmed && registered && <span translate="no" className="hash text-ink-3">getChecksum({registered.version - 1})</span>,
  };

  const visible = run.status === "running" || (run.status !== "idle" && hasSteps(run));

  return (
    <div className={className}>
      {!quiet && <p role="status" aria-live="polite" className="sr-only">{announcement}</p>}
      {visible && (
        <section aria-labelledby={`${uid}-title`} className="flex flex-col gap-6">
          {result}
          <div className="flex flex-col gap-6">
            <Heading ref={headingRef} id={`${uid}-title`} tabIndex={-1} className="pb-4 outline-none rule-dotted">{title}</Heading>
            <ol role="list" className="flex flex-col">
              {STEP_ORDER.map((name, i) => {
                const state = states[i];
                const time = state === "done" ? elapsed(run, name) : null;
                const last = i === STEP_ORDER.length - 1;
                return (
                  <li key={name} className="relative flex min-w-0 flex-col gap-1 pb-6 pl-14 last:pb-0">
                    {!last && (
                      <span aria-hidden="true" className={cn("absolute top-10 bottom-0 left-[1.1875rem] w-0.5", state === "done" ? "bg-ink-deep" : "bg-line-strong")} />
                    )}
                    <StepMarker state={state} n={i + 1} />
                    <div className="flex min-h-10 min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-0.5">
                      <span className={cn(
                        "text-base leading-6 font-bold",
                        state === "pending" ? "text-ink-3" : state === "failed" ? "text-danger-ink" : "text-ink",
                      )}
                      >
                        {t(`issuer.steps.${name}.label`)}
                        <span className="sr-only">: {t(`issuer.steps.state.${state}`)}</span>
                      </span>
                      {time && <span className="hash shrink-0 text-ink-2">{time}</span>}
                    </div>
                    {detail[name] && <div className="flex min-w-0 items-center text-ink-2">{detail[name]}</div>}
                    {name === "canonicalised" && canonicalised && (
                      <div className="min-w-0">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="-ml-2 px-2 max-sm:h-11"
                          aria-expanded={showCanonical}
                          aria-controls={`${uid}-canonical`}
                          onClick={() => setShowCanonical((v) => !v)}
                        >
                          {showCanonical ? t("issuer.steps.canonicalised.hide") : t("issuer.steps.canonicalised.show")}
                        </Button>
                        {showCanonical && (
                          <pre
                            id={`${uid}-canonical`}
                            tabIndex={0}
                            role="region"
                            aria-label={t("issuer.steps.canonicalised.region")}
                            translate="no"
                            className="hash mt-2 max-h-48 overflow-auto rounded-md border border-line-strong bg-sunken p-3 whitespace-pre-wrap text-ink"
                          >
                            {canonicalised.canonical}
                          </pre>
                        )}
                      </div>
                    )}
                    {name === "registered" && registered && (
                      <div className="min-w-0">
                        <MonoValue value={registered.id} truncate={[6, 6]} what={t("common.proof.tarId")} />
                      </div>
                    )}
                    {name === "confirmed" && confirmed && hashed && registered && (
                      // Full width under the number on a phone; beside the rail from 640px.
                      <div className="-ml-14 min-w-0 pt-2 sm:ml-0">
                        {/* Kept to two stacked lines of eight groups: the list is narrower than the viewport breakpoint the compare uses. */}
                        <FingerprintCompare compact computedBy="server" computed={hashed.checksum} onChain={confirmed.onChain} version={registered.version} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
          {run.status === "failed" && (
            <div className="flex flex-col items-start gap-3">
              <p role={quiet ? undefined : "alert"} className="flex items-start gap-2 border-l-4 border-danger-border pl-3 font-bold text-danger-ink">
                <GlyphAlert aria-hidden="true" className="mt-1 size-4 shrink-0 text-danger" />
                {officeErrorText(t, run.error ?? "unexpected")}
              </p>
              {failureActions && <div className="flex flex-wrap gap-2">{failureActions}</div>}
            </div>
          )}
        </section>
      )}
    </div>
  );
});

/**
 * The moment a record is anchored: its seal draws in beside the result line. `title` is a heading
 * that takes focus; the caller adds the links.
 */
export const AnchorResult = forwardRef<HTMLHeadingElement, { checksum: string; title: string; sub?: React.ReactNode; level?: 2 | 3; children?: React.ReactNode }>(
  function AnchorResult({ checksum, title, sub, level = 2, children }, ref) {
    const Heading = level === 2 ? "h2" : "h3";
    return (
      <div className="flex flex-col gap-4 border-b border-line pb-6 sm:flex-row sm:items-start sm:gap-6">
        <HashSeal hash={checksum} tone="valid" size={72} animate decorative className="shrink-0" />
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-col gap-1">
            <Heading ref={ref} tabIndex={-1} className="rise-in outline-none">{title}</Heading>
            {sub && <p className="text-ink-2">{sub}</p>}
          </div>
          {children}
        </div>
      </div>
    );
  },
);
