"use client";

/**
 * Good-standing certificates of one licence, on the office's licence page. Officers and registrars
 * issue one for a receiving authority; the server answers with the certificate's KEY once, and this
 * card shows the link (with a QR code) once: the key is kept nowhere, so leaving the page loses it.
 * The office's list shows only what the server can read: id, stage and version. A registrar may
 * cancel an issued certificate, alone.
 *
 * A certificate states every measure of the Ethical Council in force (decided 2026-11-27, the NMC
 * model). Refusals: `not_in_good_standing` (the licence is not valid today) and, for an officer while
 * a measure is in force, `registrar_required`. A registrar, who reads the measures card, is told
 * before issuing what the certificate will state (`statedMeasures`); an officer gets no hint before
 * submitting. After issuing, the result lists what the certificate states.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Copy } from "lucide-react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { QrCode } from "@/components/certificate/document-parts";
import { GlyphValid, GlyphWithdrawn } from "@/components/shared/status-glyphs";
import { Field, Notice, SectionCard } from "@/components/shared/layout";
import { MonoValue, copyText } from "@/components/shared/mono-value";
import { Tag } from "@/components/site/status-badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { LicenceSummary, OfficeErrorCode } from "@/lib/api-types";
import { cancelStanding, getConfig, issueStanding, listStanding, officeErrorCode } from "@/lib/client/api";
import { RECIPIENTS, recipientAccepts, standingLink, type IssuedStanding, type Recipient, type StandingDto } from "@/lib/standing-types";
import { cn } from "@/lib/utils";
import { statedMeasures as ordered, type StatedMeasure } from "@/components/standing/standing-model";
import { AnchorResult, AnchorSteps, IDLE_RUN, hasSteps, startedRun, withStep, type AnchorRun } from "./anchor-steps";
import { useHoldChamber, useOffice } from "./chamber";
import { standingIssuable } from "./licence-page-logic";
import { ErrorNotice, FormField, NewTab, StatusNotice, describedBy, focusWhenFree, reveal, useConfirmedFocus } from "./parts";

type Translate = ReturnType<typeof useI18n>["t"];

/** Marks the extra history entry that stands between the page and the browser's back button. */
const GUARD_KEY = "__licencaKeepLink";

/**
 * Where a click on a link would take the app, when that is another page of this app opened in this
 * tab; otherwise null. Not guarded here: a new tab or window (modifier keys, `target`), a download,
 * another origin (a full page load, which `beforeunload` covers), and a link to the same page that
 * changes only the fragment.
 */
export function inAppLeaveTarget(
  link: { href: string; target: string; download: boolean },
  click: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  here: string,
): string | null {
  if (click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return null;
  if (link.download) return null;
  if (link.target && link.target !== "_self") return null;
  let from: URL;
  let to: URL;
  try {
    from = new URL(here);
    to = new URL(link.href, from);
  } catch {
    return null;
  }
  if (to.origin !== from.origin) return null;
  if (to.pathname === from.pathname && to.search === from.search) return null;
  return `${to.pathname}${to.search}${to.hash}`;
}

type LeaveAsk = { kind: "link"; href: string } | { kind: "back" };

/**
 * While `active`, leaving the page is confirmed first:
 *   - closing or reloading the tab, or a full page load: the browser's own `beforeunload` question;
 *   - a click (or Enter) on a link to another page of the app, anywhere on the page: caught in the
 *     capture phase before Next's `<Link>` sees it, and asked in the app's dialog;
 *   - the browser's back button (and a back gesture): an extra history entry for this same address
 *     is pushed when the guard starts; going back lands on the real entry of this page (nothing
 *     changes on screen), the dialog asks, and "Stay" pushes the extra entry again.
 * Not covered: navigation started by code (`router.push`), the forward button, a long-press on back
 * that jumps several entries, and the session ending. After the guard stops (the link was saved),
 * the extra entry stays in the history: one press of back then leaves nothing visible behind.
 */
function useLeaveGuard(active: boolean) {
  const router = useRouter();
  const [ask, setAsk] = useState<LeaveAsk | null>(null);
  const leaving = useRef(false);
  // True while the current history entry is the extra one this hook pushed. Kept here rather than
  // read from `history.state`, which Next may rewrite on its own updates.
  const onGuardEntry = useRef(false);

  const pushGuardEntry = useCallback(() => {
    // Next's internal state is copied along, so the extra entry restores exactly this page.
    window.history.pushState({ ...window.history.state, [GUARD_KEY]: true }, "", window.location.href);
    onGuardEntry.current = true;
  }, []);

  useEffect(() => {
    if (!active) return;
    leaving.current = false;
    // The extra entry may still be current from an earlier certificate on this page; the browser
    // may also have left it while the guard was off (then its mark is gone from `history.state`).
    if (!onGuardEntry.current || !window.history.state?.[GUARD_KEY]) pushGuardEntry();
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!leaving.current) e.preventDefault();
    };
    const onClick = (e: MouseEvent) => {
      if (leaving.current || e.defaultPrevented) return;
      const anchor = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = inAppLeaveTarget({ href: anchor.href, target: anchor.target, download: anchor.hasAttribute("download") }, e, window.location.href);
      if (!href) return;
      e.preventDefault();
      e.stopPropagation();
      setAsk({ kind: "link", href });
    };
    const onPopState = () => {
      if (leaving.current || !onGuardEntry.current) return;
      // Back from the extra entry: the browser now shows the real entry of this same page.
      onGuardEntry.current = false;
      setAsk({ kind: "back" });
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
    };
  }, [active, pushGuardEntry]);

  /** Stay on the page: after a back press, the extra history entry goes back in place. */
  const stay = useCallback(() => {
    if (!ask) return;
    if (ask.kind === "back" && !onGuardEntry.current) pushGuardEntry();
    setAsk(null);
  }, [ask, pushGuardEntry]);

  /** Leave as asked: the link's page replaces the extra entry (so history reads as one step), or back goes one entry further. */
  const leave = useCallback(() => {
    if (!ask) return;
    leaving.current = true;
    setAsk(null);
    if (ask.kind === "back") window.history.back();
    else if (onGuardEntry.current) {
      onGuardEntry.current = false;
      router.replace(ask.href);
    } else router.push(ask.href);
  }, [ask, router]);

  return { ask, stay, leave };
}

/** An authority's name as the office shows it: its own name and country; "Other authority" translated. */
function recipientLabel(t: Translate, r: Recipient): string {
  return r.country === null ? t("issuer.standing.recipientOther") : `${r.name} (${r.country})`;
}

type Load = { state: "loading" } | { state: "failed"; error: OfficeErrorCode } | { state: "ready"; certificates: StandingDto[] };

type IssueOutcome = { ok: true; certificate: IssuedStanding } | { ok: false; error: OfficeErrorCode };

/** The certificate just issued, with its link: held in this component's memory only. */
interface Issued {
  certificate: IssuedStanding;
  link: string;
}

/** "Critique, decided on 3 November 2026", one per line. */
function MeasureList({ measures }: { measures: StatedMeasure[] }) {
  const { t, date } = useI18n();
  return (
    <ul role="list" className="flex list-disc flex-col gap-1 pl-6 text-ink marker:text-ink-3">
      {measures.map((m, i) => (
        <li key={i}>{t("issuer.standing.measureItem", { measure: t(`issuer.measures.category.${m.measure}`), date: date(m.decided) })}</li>
      ))}
    </ul>
  );
}

type Refusal = "not_in_good_standing" | "registrar_required";

export function StandingSection({ licence, refreshKey = 0, statedMeasures }: {
  licence: LicenceSummary;
  /** Changes when something on the page may have cancelled certificates (an approved measure): the list is read again. */
  refreshKey?: number;
  /**
   * The measures in force as the measures card read them, for a role that reads measures
   * (registrars): what a new certificate will state. Null while not known; undefined for a role
   * that does not read measures (officers), who are told nothing before submitting.
   */
  statedMeasures?: StatedMeasure[] | null;
}) {
  const { t } = useI18n();
  const uid = useId();
  const { may } = useOffice();
  const mayIssue = may("standing.issue");
  const mayCancel = may("standing.cancel");

  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [recipient, setRecipient] = useState("");
  const [missing, setMissing] = useState(false);
  const [run, setRun] = useState<AnchorRun>(IDLE_RUN);
  const [issued, setIssued] = useState<Issued | null>(null);
  // The link was copied, or the certificate opened in a new tab (which holds the link and can print
  // or download it): the link is no longer only on this page, so leaving no longer asks.
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const [cancelTarget, setCancelTarget] = useState<StandingDto | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [cancelFailure, setCancelFailure] = useState<OfficeErrorCode | null>(null);
  const [cancelDone, setCancelDone] = useState(0);
  const stepsHeading = useRef<HTMLHeadingElement>(null);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  // Confirming a cancellation moves focus to the notice that says how it went; while the write runs
  // (seconds) the row's "Cancelling…" button keeps it.
  const cancelFocus = useConfirmedFocus();
  const issueBox = useRef<HTMLDivElement>(null);
  const stayRef = useRef<HTMLButtonElement>(null);
  const writing = run.status === "running" || cancelling !== null;
  const unsaved = issued !== null && !saved;
  // Signing out while the link is unsaved would lose it too: the office's sign-out waits, as during a write.
  useHoldChamber(writing || unsaved);
  const guard = useLeaveGuard(unsaved);

  const refresh = useCallback(async () => {
    try {
      const certificates = await listStanding(licence.id);
      // Newest first: a later certificate was deployed by a later transaction of the chamber's wallet.
      setLoad({ state: "ready", certificates: [...certificates].sort((a, b) => b.deployedAtNonce - a.deployedAtNonce) });
    } catch (err) {
      setLoad((current) => (current.state === "ready" ? current : { state: "failed", error: officeErrorCode(err) }));
    }
  }, [licence.id]);

  useEffect(() => {
    // Read on entering the page and after a change elsewhere on it.
    void refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copyLink() {
    if (!issued || !(await copyText(issued.link))) return;
    setSaved(true);
    setCopied(true);
  }

  const options = useMemo(
    () => RECIPIENTS.filter((r) => recipientAccepts(r, licence.issuer)).map((r) => ({ value: r.id, label: recipientLabel(t, r) })),
    [licence.issuer, t],
  );
  const picked = options.find((o) => o.value === recipient)?.value;

  async function issue(event: React.FormEvent) {
    event.preventDefault();
    if (writing) return;
    if (!picked) {
      setMissing(true);
      document.getElementById(`${uid}-recipient`)?.focus();
      return;
    }
    setFailure(null);
    setRefusal(null);
    setIssued(null);
    setSaved(false);
    setCopied(false);
    setRun(startedRun());
    focusWhenFree(() => stepsHeading.current, { preventScroll: true });
    requestAnimationFrame(() => reveal(issueBox.current));
    let outcome = { ok: false, error: "unexpected" } as IssueOutcome;
    let sawStep = false;
    try {
      await issueStanding(licence.id, picked, (line) => {
        if (line.type === "step") {
          sawStep = true;
          setRun((r) => withStep(r, line.step));
        } else if (line.type === "done") outcome = { ok: true, certificate: line.certificate };
        else outcome = { ok: false, error: line.error };
      });
    } catch (err) {
      outcome = { ok: false, error: officeErrorCode(err) };
    }
    const final = outcome as IssueOutcome;
    if (!final.ok) {
      if (final.error === "not_in_good_standing" || final.error === "registrar_required") {
        // Refused before anything was written: one sentence above the form.
        setRun(IDLE_RUN);
        setRefusal(final.error);
      } else if (!sawStep) {
        setRun(IDLE_RUN);
        setFailure(final.error);
      } else setRun((r) => ({ ...r, status: "failed", error: final.error }));
      return;
    }
    const cfg = await getConfig().catch(() => null);
    const base = cfg?.publicBaseUrl || window.location.origin;
    setIssued({ certificate: final.certificate, link: standingLink(base, final.certificate.id, final.certificate.key) });
    setRecipient("");
    setRun((r) => ({ ...r, status: "done" }));
    focusWhenFree(() => doneHeading.current);
    void refresh();
  }

  function closeResult() {
    setIssued(null);
    setRun(IDLE_RUN);
    focusWhenFree(() => document.getElementById(`${uid}-recipient`));
  }

  async function cancel(certificate: StandingDto) {
    cancelFocus.confirmed();
    cancelFocus.waiting(true);
    setCancelTarget(null);
    setCancelling(certificate.id);
    setCancelFailure(null);
    let outcome: { ok: true } | { ok: false; error: OfficeErrorCode } = { ok: false, error: "unexpected" };
    try {
      await cancelStanding(certificate.id, (line) => {
        if (line.type === "done") outcome = { ok: true };
        else if (line.type === "error") outcome = { ok: false, error: line.error };
      });
    } catch (err) {
      outcome = { ok: false, error: officeErrorCode(err) };
    }
    cancelFocus.waiting(false);
    const final = outcome;
    if (final.ok) setCancelDone((n) => n + 1);
    else setCancelFailure(final.error);
    await refresh();
    setCancelling(null);
  }

  const issuedRecipient = issued ? RECIPIENTS.find((r) => r.id === issued.certificate.recipient) : undefined;
  const issuedMeasures = issued ? ordered(issued.certificate.measures) : [];
  const willState = statedMeasures ? ordered(statedMeasures) : null;
  const issuable = standingIssuable(licence.data);
  const anchoring = run.status === "running" || issued !== null || (run.status === "failed" && hasSteps(run));

  return (
    <SectionCard title={t("issuer.standing.title")} id={`${uid}-title`} lead={t("issuer.standing.lead")}>
      {load.state === "loading" && (
        <div aria-busy="true" className="flex flex-col gap-3">
          <p role="status" className="sr-only">{t("issuer.standing.loading")}</p>
          <Skeleton className="h-12 w-full rounded-xs" />
        </div>
      )}
      {load.state === "failed" && (
        <ErrorNotice title={t("issuer.standing.loadFailedTitle")} code={load.error}
          retry={() => { setLoad({ state: "loading" }); void refresh(); }} />
      )}
      {load.state === "ready" && (
        load.certificates.length === 0
          ? <p className="max-w-[68ch] text-ink-2">{t("issuer.standing.empty")}</p>
          : (
            <ul role="list" aria-label={t("issuer.standing.listLabel")} className="flex flex-col divide-y divide-line border-y border-line">
              {load.certificates.map((c) => {
                const live = c.stage === "issued";
                const busy = cancelling === c.id;
                return (
                  <li key={c.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <MonoValue value={c.id} truncate={[6, 6]} what={t("issuer.standing.certificate")} />
                        <Tag variant="inline" tone={live ? "valid" : "neutral"} icon={live ? GlyphValid : GlyphWithdrawn}>
                          {t(`issuer.standing.stage.${c.stage}`)}
                        </Tag>
                      </div>
                      <span className="text-sm text-ink-2 tabular-nums">{t("issuer.standing.version", { n: c.version })}</span>
                    </div>
                    {live && mayCancel && (
                      <div className="shrink-0">
                        <Button
                          variant="secondary"
                          size="sm"
                          className="max-sm:h-11"
                          aria-label={t("issuer.standing.cancelLabel", { id: c.id.slice(-6) })}
                          aria-disabled={writing || undefined}
                          onClick={() => { if (!writing) setCancelTarget(c); }}
                        >
                          {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                          {busy ? t("issuer.standing.cancelling") : t("issuer.standing.cancel")}
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )
      )}
      {cancelFailure && <ErrorNotice title={t("issuer.standing.cancelErrorTitle")} code={cancelFailure} focusOnMount />}
      {cancelDone > 0 && !cancelFailure && <StatusNotice key={cancelDone} tone="neutral">{t("issuer.standing.cancelled")}</StatusNotice>}

      {mayIssue && (
        <div ref={issueBox} className="flex scroll-mt-6 flex-col gap-6 border-t border-line pt-6">
          {anchoring ? (
            <AnchorSteps
              ref={stepsHeading}
              run={run}
              kind="create"
              headingLevel={3}
              result={issued && (
                <AnchorResult
                  ref={doneHeading}
                  level={3}
                  checksum={issued.certificate.checksum}
                  title={t("issuer.standing.result.title")}
                  sub={issuedRecipient ? t("issuer.standing.result.sub", { recipient: recipientLabel(t, issuedRecipient) }) : undefined}
                >
                  {issuedMeasures.length === 0 ? (
                    <p className="max-w-[68ch] text-ink-2">{t("issuer.standing.result.statesNone")}</p>
                  ) : (
                    <div className="flex max-w-[68ch] flex-col gap-2">
                      <p className="text-ink-2">{t("issuer.standing.result.statesSome")}</p>
                      <MeasureList measures={issuedMeasures} />
                    </div>
                  )}
                  <Notice tone="caution" title={t("issuer.standing.result.onceTitle")}>
                    <p className="max-w-[68ch]">{t("issuer.standing.result.onceText")}</p>
                  </Notice>
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                    <QrCode value={issued.link} label={t("issuer.standing.result.qrLabel")} className="size-40 shrink-0 rounded-xs border border-line" />
                    <Field label={t("issuer.standing.result.linkLabel")} className="min-w-0">
                      <MonoValue value={issued.link} truncate={[28, 10]} />
                    </Field>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <a href={issued.certificate.path} target="_blank" rel="noreferrer" onClick={() => setSaved(true)} className={cn(buttonVariants({ variant: "default" }), "max-sm:h-11")}>
                      {t("issuer.standing.result.open")}<NewTab />
                    </a>
                    <Button
                      variant="secondary"
                      className="max-sm:h-11"
                      aria-label={t("common.proof.copyValue", { what: t("issuer.standing.result.linkWhat") })}
                      onClick={() => void copyLink()}
                    >
                      {copied
                        ? <Check data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />
                        : <Copy data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />}
                      {t("common.action.copy")}
                    </Button>
                    <Button variant="ghost" className="max-sm:h-11" onClick={closeResult}>{t("issuer.standing.result.close")}</Button>
                  </div>
                  <span aria-live="polite" className="sr-only">{copied ? t("common.action.copied") : ""}</span>
                </AnchorResult>
              )}
              failureActions={<Button variant="secondary" size="sm" onClick={() => setRun(IDLE_RUN)}>{t("common.action.close")}</Button>}
            />
          ) : !issuable ? (
            // The licence's status is public and shown on this page: saying so reveals nothing. Never decided from measures.
            <div className="flex flex-col gap-2">
              <h3>{t("issuer.standing.issueTitle")}</h3>
              <p className="max-w-[68ch] text-ink-2">{t("issuer.standing.notValidNote")}</p>
            </div>
          ) : (
            <form onSubmit={issue} noValidate className="flex flex-col gap-6">
              <h3 className="outline-none">{t("issuer.standing.issueTitle")}</h3>
              {refusal && (
                <Notice tone={refusal === "registrar_required" ? "caution" : "neutral"} role="status" title={t("issuer.standing.errorTitle")}>
                  <p className="max-w-[68ch]">{t(`issuer.errors.${refusal}`)}</p>
                </Notice>
              )}
              {failure && <ErrorNotice title={t("issuer.standing.errorTitle")} code={failure} focusOnMount />}
              <FormField
                id={`${uid}-recipient`}
                label={t("issuer.standing.recipientField")}
                hint={t("issuer.standing.recipientHint")}
                error={missing && !picked ? t("issuer.standing.recipientRequired") : undefined}
              >
                {/*
                  The shared Select, restyled here only: authority names are long ("Landesamt für Soziales,
                  Jugend und Versorgung Rheinland-Pfalz"), so the chosen name and every option wrap onto
                  more lines instead of running out of the card at phone width.
                */}
                <Select
                  items={options}
                  value={recipient || null}
                  onValueChange={(next) => {
                    setRecipient(typeof next === "string" ? next : "");
                    setMissing(false);
                    setRefusal(null);
                  }}
                >
                  <SelectTrigger
                    id={`${uid}-recipient`}
                    aria-invalid={(missing && !picked) || undefined}
                    aria-describedby={describedBy(`${uid}-recipient`, true, missing && !picked)}
                    className="h-auto min-h-10 w-full min-w-0 whitespace-normal text-left data-[size=default]:h-auto sm:max-w-[28rem] *:data-[slot=select-value]:line-clamp-none *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:[overflow-wrap:anywhere]"
                  >
                    <SelectValue placeholder={t("issuer.standing.recipientPlaceholder")} />
                  </SelectTrigger>
                  <SelectContent alignItemWithTrigger={false} className="max-w-[calc(100vw-2rem)]">
                    <SelectGroup>
                      {options.map((option) => (
                        <SelectItem
                          key={option.value}
                          value={option.value}
                          className="min-h-10 py-2 text-sm *:first:min-w-0 *:first:whitespace-normal *:first:[overflow-wrap:anywhere]"
                        >
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </FormField>
              {willState && (
                willState.length === 0 ? (
                  <Notice tone="neutral" title={t("issuer.standing.statesTitle")}>
                    <p className="max-w-[68ch]">{t("issuer.standing.statesNone")}</p>
                  </Notice>
                ) : (
                  <Notice tone="caution" title={t("issuer.standing.statesTitle")}>
                    <div className="flex max-w-[68ch] flex-col gap-2">
                      <p>{t("issuer.standing.statesSome")}</p>
                      <MeasureList measures={willState} />
                    </div>
                  </Notice>
                )
              )}
              <div>
                <Button type="submit" className="max-sm:h-11">{t("issuer.standing.issue")}</Button>
              </div>
            </form>
          )}
        </div>
      )}

      <AlertDialog open={cancelTarget !== null} onOpenChange={(open) => { if (!open) setCancelTarget(null); }}>
        <AlertDialogContent initialFocus={keepRef} finalFocus={cancelFocus.finalFocus} className="gap-6 rounded-md border-t-8 border-danger p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md">
          <AlertDialogHeader className="place-items-start gap-2 text-left">
            <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">{t("issuer.standing.cancelTitle")}</AlertDialogTitle>
            <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
              {cancelTarget && <MonoValue value={cancelTarget.id} truncate={[6, 6]} />}
              <p>{t("issuer.standing.cancelText")}</p>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0">
            <AlertDialogCancel ref={keepRef} variant="secondary">{t("issuer.standing.keep")}</AlertDialogCancel>
            <Button variant="destructive" onClick={() => { if (cancelTarget) void cancel(cancelTarget); }}>{t("issuer.standing.cancelConfirm")}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Leaving while the link is shown and not yet copied or opened: the dialog starts on "Stay". */}
      <AlertDialog open={guard.ask !== null} onOpenChange={(open) => { if (!open) guard.stay(); }}>
        <AlertDialogContent initialFocus={stayRef} className="gap-6 rounded-md border-t-8 border-danger p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md">
          <AlertDialogHeader className="place-items-start gap-2 text-left">
            <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">{t("issuer.standing.leave.title")}</AlertDialogTitle>
            <AlertDialogDescription className="text-base text-ink-2">{t("issuer.standing.leave.text")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0">
            <AlertDialogCancel ref={stayRef} variant="secondary">{t("issuer.standing.leave.stay")}</AlertDialogCancel>
            <Button variant="destructive" onClick={guard.leave}>{t("issuer.standing.leave.leave")}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SectionCard>
  );
}
