"use client";

/**
 * The two-person rule on screen. A revocation or withdrawal proposed by one registrar, or a
 * correction proposed by an officer or registrar, waits here for a second person, always a
 * registrar other than the proposer: on the licence page (approve with a current authenticator
 * code, reject, or, for the proposer, cancel), in the approvals list, and as a notice on the register.
 * New licences (kind `issue`, proposed by an officer or registrar) have no licence page yet: they are
 * checked and decided on the approvals page itself (issue-proposal.tsx).
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Notice, Page, PageHeader, Panel, Section, SectionCard } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { OfficeErrorCode, PendingActionDto } from "@/lib/api-types";
import { approveAction, cancelAction, issuerLicencePath, listIssueProposals, listPending, officeErrorCode, rejectAction } from "@/lib/client/api";
import { requiresSpecialty } from "@/lib/licence/profile";
import { cn } from "@/lib/utils";
import { AnchorResult, AnchorSteps, IDLE_RUN, startedRun, withStep, type AnchorRun } from "./anchor-steps";
import { useHoldChamber, useOffice } from "./chamber";
import { IssueProposalCard, IssueProposalHistory, Person, SentNotice, kindLabelOf, withPeople } from "./issue-proposal";
import { openIssueCount } from "./issue-proposal-logic";
import { pendingCardTitleKey } from "./licence-page-logic";
import { ErrorNotice, FormField, StatusNotice, countsChanged, describedBy, focusWhenFree, officeErrorText, usePageTitle, useConfirmedFocus, useRetryWhenResumed } from "./parts";
import { CodeInput } from "./sign-in";

type Translate = ReturnType<typeof useI18n>["t"];

const isOpen = (a: PendingActionDto) => a.state === "pending" || a.state === "executing";

function grounds(t: Translate, a: PendingActionDto): string {
  if (a.kind === "revoke" && a.input.reason)
    return t(`common.eventReason.${a.input.reason as "disciplinary_decision" | "administrative" | "holder_request" | "issued_in_error"}`);
  if (a.kind === "withdraw" && a.input.category) return t(`common.withdrawalCategory.${a.input.category}`);
  if (a.kind === "amend") return correctionRows(t, a).map((r) => r.label).join(", ");
  return "";
}

/**
 * A proposed measure in one line: what is to be done, the measure or how it ended, and the date of
 * the council's decision. Only registrars ever receive a measure's proposal, so its category may be
 * named; nothing more of it is shown.
 */
export function measureGrounds(t: Translate, a: PendingActionDto, formatDate: (isoDate: string) => string): string {
  const { action, measure, closedAs, decided } = a.input;
  const day = decided ? formatDate(decided) : "";
  if (action === "open") return t("issuer.pending.measure.open", { decided: day });
  if (action === "impose") return t("issuer.pending.measure.impose", { category: measure ? t(`issuer.measures.category.${measure}`) : "", decided: day });
  if (action === "close") return t("issuer.pending.measure.close", { closing: closedAs ? t(`issuer.measures.closing.${closedAs}`) : "", decided: day });
  return "";
}

/** One row per corrected field: its label, the entry now, the entry after the correction. */
function correctionRows(t: Translate, a: PendingActionDto): { key: string; label: string; before: string; after: string }[] {
  const changes = a.input.changes ?? {};
  const before = a.input.before;
  const none = t("issuer.pending.compare.none");
  const rows: { key: string; label: string; before: string; after: string }[] = [];
  if (changes.holderName !== undefined) {
    rows.push({ key: "holderName", label: t("common.field.holderName"), before: before?.holderName ?? "", after: changes.holderName });
  }
  if (changes.profession !== undefined) {
    rows.push({
      key: "profession",
      label: t("common.field.profession"),
      before: before ? t(`common.profession.${before.profession}`) : "",
      after: t(`common.profession.${changes.profession}`),
    });
  }
  // The specialty changes when it is named, or goes with a change to a profession that has none.
  const nextProfession = changes.profession ?? before?.profession;
  const specialtyAfter = changes.specialty ?? (requiresSpecialty(nextProfession) ? before?.specialty : undefined);
  if (specialtyAfter !== before?.specialty) {
    rows.push({
      key: "specialty",
      label: t("common.field.specialty"),
      before: before?.specialty ? t(`common.specialty.${before.specialty}`) : none,
      after: specialtyAfter ? t(`common.specialty.${specialtyAfter}`) : none,
    });
  }
  return rows;
}

/**
 * A proposed correction as words: for each field, what it says now and what it will say after the
 * correction. Labelled in words, so it never relies on colour or on an arrow.
 */
export function CorrectionCompare({ action, compact }: { action: PendingActionDto; compact?: boolean }) {
  const { t } = useI18n();
  const rows = correctionRows(t, action);
  if (rows.length === 0) return null;
  return (
    <dl aria-label={t("issuer.pending.compare.label")} className={cn("flex flex-col divide-y divide-line border-y border-line", compact && "border-0 divide-y-0 gap-1")}>
      {rows.map((r) => (
        <div key={r.key} className={cn("flex flex-col gap-0.5", compact ? "text-sm" : "py-3")}>
          <dt className={cn("font-bold text-ink", !compact && "text-sm")}>{r.label}</dt>
          <dd className={cn("flex flex-col gap-0.5", compact ? "text-ink-2" : "")}>
            <span className="text-ink-2"><span className="font-semibold">{t("issuer.pending.compare.now")}:</span> {r.before}</span>
            <span className={compact ? "text-ink-2" : "text-ink"}><span className="font-semibold">{t("issuer.pending.compare.after")}:</span> <span className={cn(!compact && "font-bold")}>{r.after}</span></span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The actions on one licence, newest first; `open` is the one waiting (at most one). */
export function usePending(licenceId: string | null) {
  const { may } = useOffice();
  const [actions, setActions] = useState<PendingActionDto[] | null>(null);
  const [error, setError] = useState<OfficeErrorCode | null>(null);
  const allowed = may("pending.read");
  const reload = useCallback(async () => {
    if (!licenceId || !allowed) return;
    try {
      setActions(await listPending(licenceId));
      setError(null);
    } catch (err) {
      setError(officeErrorCode(err));
    }
  }, [licenceId, allowed]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read on entering the licence page
    void reload();
  }, [reload]);
  // Failed because the session had ended: read again once the same account is back.
  useRetryWhenResumed(error, () => void reload());
  return { actions, open: actions?.find(isOpen) ?? null, error, reload };
}

/**
 * The waiting action on the licence page, in the caution tone: who proposed what and when, that
 * nothing is recorded yet, and what this account may do about it.
 */
export function PendingCard({ action, holderName, onChanged, onApproved, onDismissed, justProposed = false }: {
  action: PendingActionDto;
  holderName: string;
  /**
   * After a rejection or cancellation (`closed` says which): everything on the page may need
   * reading again. The card then usually leaves, so the page says what happened in its place.
   */
  onChanged: (closed?: "rejected" | "cancelled") => void | Promise<void>;
  /**
   * Called once an approval has ended, written or failed part-way, while its result is still on
   * screen: the page reads its records again now (licence, history, certificates, measures).
   */
  onApproved?: () => void | Promise<void>;
  /** The approval's result is closed. Without it, closing calls `onChanged`. */
  onDismissed?: () => void | Promise<void>;
  /** This account has just proposed it: the card says so and takes focus. */
  justProposed?: boolean;
}) {
  const { t, date, dateTime } = useI18n();
  const uid = useId();
  const { account, may } = useOffice();
  const mine = action.proposedBy.username === account.username;
  const waiting = action.state === "pending";
  // The proposer may cancel their own (an officer their correction); another registrar decides.
  const canCancel = waiting && mine && (may("pending.propose") || (action.kind === "amend" && may("pending.correct")));
  const canDecide = waiting && !mine && may("pending.propose");
  // The local test setting DEV_NO_AUTHENTICATOR: the server asks no code, so the dialog shows none.
  const noCode = account.authenticatorOff === true;
  const [dialog, setDialog] = useState<"approve" | "reject" | "cancel" | null>(null);
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const [closed, setClosed] = useState<"rejected" | "cancelled" | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [codeProblem, setCodeProblem] = useState<string | null>(null);
  const [run, setRun] = useState<AnchorRun>(IDLE_RUN);
  const [checksum, setChecksum] = useState<string | null>(null);
  // An approved measure that cancelled good-standing certificates says how many.
  const [cancelledCount, setCancelledCount] = useState(0);
  const keepRef = useRef<HTMLButtonElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const stepsHeading = useRef<HTMLHeadingElement>(null);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const firstLine = useRef<HTMLDivElement>(null);
  const dialogFocus = useConfirmedFocus();
  const writing = run.status === "running";
  useHoldChamber(writing);
  useEffect(() => {
    if (justProposed) focusWhenFree(() => firstLine.current);
  }, [justProposed]);

  const kindLabel = kindLabelOf(t, action);
  // The proposer is named as everywhere in the office: display name and username ("{name}" is filled by withPeople).
  const by = { date: dateTime(action.proposedAt) };
  const text = withPeople(
    action.kind === "revoke" ? t("issuer.pending.panelRevoke", { ...by, reason: grounds(t, action) })
      : action.kind === "amend" ? t("issuer.pending.panelAmend", by)
        : action.kind === "measure" ? t("issuer.pending.panelMeasure", { ...by, what: measureGrounds(t, action, date) })
          : t("issuer.pending.panelWithdraw", { ...by, category: grounds(t, action) }),
    { name: action.proposedBy },
  );

  async function close(how: "reject" | "cancel") {
    dialogFocus.confirmed();
    setDialog(null);
    setBusy(true);
    setFailure(null);
    try {
      await (how === "reject" ? rejectAction(action.id) : cancelAction(action.id));
      setClosed(how === "reject" ? "rejected" : "cancelled");
      countsChanged();
      await onChanged(how === "reject" ? "rejected" : "cancelled");
    } catch (err) {
      setFailure(officeErrorCode(err));
    }
    setBusy(false);
  }

  async function approve(event: React.FormEvent) {
    event.preventDefault();
    if (!noCode && !/^\d{6}$/.test(code.replace(/\s/g, ""))) {
      setCodeProblem(t("issuer.code.empty"));
      codeRef.current?.focus();
      return;
    }
    dialogFocus.confirmed();
    setDialog(null);
    setFailure(null);
    setRun(startedRun());
    // The page is inert until the dialog has gone: focus moves to the steps once it is free.
    focusWhenFree(() => stepsHeading.current);
    let outcome: { ok: true } | { ok: false; error: OfficeErrorCode } = { ok: false, error: "unexpected" };
    let sawStep = false;
    try {
      await approveAction(action.id, noCode ? "" : code.replace(/\s/g, ""), (line) => {
        if (line.type === "step") {
          sawStep = true;
          setRun((r) => withStep(r, line.step));
        } else if (line.type === "done") {
          if ("licence" in line) setChecksum(line.licence.checksum);
          else if ("notice" in line) setChecksum(line.notice.checksum);
          else {
            setChecksum(line.measure.checksum);
            setCancelledCount(line.measure.cancelledCertificates.length);
          }
          outcome = { ok: true };
        } else if (line.type === "error") outcome = { ok: false, error: line.error };
      });
    } catch (err) {
      outcome = { ok: false, error: officeErrorCode(err) };
    }
    setCode("");
    const final = outcome;
    if (!final.ok && !sawStep && (final.error === "invalid_code" || final.error === "code_used" || final.error === "own_proposal" || final.error === "credentials_recent" || final.error === "proposer_inactive" || final.error === "not_pending" || final.error === "locked" || final.error === "rate_limited")) {
      // Refused before anything was written: back to the card with the reason.
      setRun(IDLE_RUN);
      setFailure(final.error);
      return;
    }
    setRun((r) => (final.ok ? { ...r, status: "done" } : { ...r, status: "failed", error: final.error }));
    countsChanged();
    if (final.ok) focusWhenFree(() => doneHeading.current);
    // Something may have been written: the page's records are read again now, under the result.
    void onApproved?.();
  }

  const dismiss = () => void (onDismissed ?? onChanged)();

  if (closed) {
    return <StatusNotice tone="neutral">{t(closed === "rejected" ? "issuer.pending.closedRejected" : "issuer.pending.closedCancelled")}</StatusNotice>;
  }

  return (
    <SectionCard title={t(pendingCardTitleKey(run.status))} id={`${uid}-title`} tone="caution">
      {run.status !== "idle" ? (
        <AnchorSteps
          ref={stepsHeading}
          run={run}
          kind={action.kind === "withdraw" || (action.kind === "measure" && !action.input.measureId) ? "create" : "update"}
          headingLevel={3}
          result={run.status === "done" && checksum && (
            <AnchorResult
              ref={doneHeading}
              level={3}
              checksum={checksum}
              title={t("issuer.pending.approvedTitle")}
              sub={cancelledCount > 0
                ? `${kindLabel}. ${cancelledCount === 1 ? t("issuer.pending.measure.cancelledOne") : t("issuer.pending.measure.cancelled", { n: cancelledCount })}`
                : kindLabel}
            >
              <div><Button variant="secondary" size="sm" onClick={dismiss}>{t("common.action.close")}</Button></div>
            </AnchorResult>
          )}
          failureActions={<Button variant="secondary" size="sm" onClick={dismiss}>{t("common.action.close")}</Button>}
        />
      ) : (
        <>
          <div ref={firstLine} tabIndex={-1} className="flex max-w-[68ch] flex-col gap-4 outline-none">
            {justProposed && <SentNotice role="status" expiresAt={action.expiresAt} />}
            <div className="flex flex-col gap-2">
              <p className="font-bold text-ink">{kindLabel}</p>
              <p>{text}</p>
              {action.kind === "amend" && <CorrectionCompare action={action} />}
              {/* Said in the notice above while it shows. */}
              {!justProposed && <p className="text-ink-2">{t("issuer.pending.panelNothingYet", { date: dateTime(action.expiresAt) })}</p>}
              {action.state === "executing" && <p className="font-bold">{t("issuer.pending.executing")}</p>}
              {waiting && (mine || !may("pending.propose")) && (
                <p className="text-ink-2">{mine ? t("issuer.pending.panelYours") : t("issuer.pending.panelOfficer")}</p>
              )}
            </div>
          </div>
          {failure && <ErrorNotice title={t("issuer.actions.errorTitle")} code={failure} focusOnMount />}
          {(canCancel || canDecide) && (
            <div className="flex flex-wrap items-center gap-2">
              {canCancel ? (
                <Button variant="secondary" className="max-sm:h-11" aria-disabled={busy || undefined} onClick={() => !busy && setDialog("cancel")}>
                  {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                  {t("issuer.pending.cancel")}
                </Button>
              ) : (
                <>
                  <Button variant="dangerText" className="max-sm:h-11" aria-disabled={busy || undefined} onClick={() => { if (!busy) { setCodeProblem(null); setDialog("approve"); } }}>
                    {t("issuer.pending.approve")}
                  </Button>
                  <Button variant="secondary" className="max-sm:h-11" aria-disabled={busy || undefined} onClick={() => !busy && setDialog("reject")}>
                    {t("issuer.pending.reject")}
                  </Button>
                </>
              )}
            </div>
          )}
        </>
      )}

      <AlertDialog open={dialog !== null} onOpenChange={(open) => { if (!open) setDialog(null); }}>
        <AlertDialogContent initialFocus={dialog === "approve" && !noCode ? codeRef : keepRef} finalFocus={dialogFocus.finalFocus} className="gap-6 rounded-md border-t-8 border-danger p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md">
          {dialog === "approve" ? (
            <form onSubmit={approve} noValidate className="flex flex-col gap-6">
              <AlertDialogHeader className="place-items-start gap-2 text-left">
                <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
                  {t("issuer.pending.approveTitle", { kind: kindLabel, number: action.licenceNumber ?? "" })}
                </AlertDialogTitle>
                <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
                  <p className="font-semibold text-ink">{holderName}</p>
                  <p>{text}</p>
                  {action.kind === "amend" && <CorrectionCompare action={action} />}
                  <p>{t(noCode ? "issuer.pending.approveTextNoCode" : "issuer.pending.approveText")}</p>
                  {noCode && <p className="font-semibold text-caution-ink">{t("issuer.testSwitch.approveNoCode")}</p>}
                </AlertDialogDescription>
              </AlertDialogHeader>
              {!noCode && (
                <FormField id={`${uid}-code`} label={t("issuer.pending.approveCode")} error={codeProblem ?? undefined}>
                  <CodeInput
                    id={`${uid}-code`}
                    inputRef={codeRef}
                    value={code}
                    onChange={(v) => { setCode(v); setCodeProblem(null); }}
                    invalid={codeProblem !== null}
                    describedBy={describedBy(`${uid}-code`, false, codeProblem !== null)}
                  />
                </FormField>
              )}
              <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0">
                <AlertDialogCancel ref={keepRef} variant="secondary">{t("issuer.pending.keep")}</AlertDialogCancel>
                <Button type="submit" variant="destructive">{t("issuer.pending.approveSubmit")}</Button>
              </AlertDialogFooter>
            </form>
          ) : dialog && (
            <>
              <AlertDialogHeader className="place-items-start gap-2 text-left">
                <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
                  {t(dialog === "reject" ? "issuer.pending.rejectTitle" : "issuer.pending.cancelTitle")}
                </AlertDialogTitle>
                <AlertDialogDescription className="text-base text-ink-2">
                  {t(dialog === "reject" ? "issuer.pending.rejectText" : "issuer.pending.cancelText")}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0">
                <AlertDialogCancel ref={keepRef} variant="secondary">{t("issuer.pending.keep")}</AlertDialogCancel>
                <Button variant="default" onClick={() => void close(dialog === "reject" ? "reject" : "cancel")}>
                  {t(dialog === "reject" ? "issuer.pending.rejectConfirm" : "issuer.pending.cancelConfirm")}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </SectionCard>
  );
}

/**
 * The id of the later revocation or withdrawal that replaced a correction. The server records it as
 * `result.superseded`, which the DTO's `result` type does not name, so it is read as an unknown key.
 */
function supersededBy(a: PendingActionDto): string | null {
  const value = (a.result as Record<string, unknown> | null)?.superseded;
  return typeof value === "string" ? value : null;
}

/** Earlier decided actions on a licence: one line each. */
export function PendingHistory({ actions }: { actions: PendingActionDto[] }) {
  const { t, date, dateTime } = useI18n();
  const decided = actions.filter((a) => !isOpen(a));
  if (decided.length === 0) return null;
  return (
    <SectionCard title={t("issuer.pending.recentTitle")} id="pending-history-title" flush>
      <ul role="list" className="divide-y divide-line">
        {decided.map((a) => (
          <li key={a.id} className="flex flex-col gap-0.5 px-4 py-3 sm:px-6">
            <span className="font-bold">{kindLabelOf(t, a)} · {t(`issuer.pending.state.${a.state}`)}</span>
            {a.kind === "amend" && <CorrectionCompare action={a} compact />}
            {a.kind === "measure" && <span className="text-sm text-ink-2">{measureGrounds(t, a, date)}</span>}
            <span className="text-sm text-ink-2">{withPeople(t("issuer.pending.proposedBy", { date: dateTime(a.proposedAt) }), { name: a.proposedBy })}</span>
            {a.decidedBy && a.decidedAt && (
              <span className="text-sm text-ink-2">{withPeople(t("issuer.pending.decidedBy", { state: t(`issuer.pending.state.${a.state}`), date: dateTime(a.decidedAt) }), { name: a.decidedBy })}</span>
            )}
            {(() => {
              const by = supersededBy(a);
              if (!by) return null;
              const later = actions.find((x) => x.id === by);
              return (
                <span className="text-sm text-ink-2">
                  {later ? t("issuer.pending.supersededBy", { kind: kindLabelOf(t, later) }) : t("issuer.pending.supersededPlain")}
                </span>
              );
            })()}
            {a.state === "failed" && a.result?.error && (
              <span className="text-sm text-danger-ink">{officeErrorText(t, a.result.error as OfficeErrorCode)}</span>
            )}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

/**
 * On the register: how many proposals wait for a second registrar (registrars and officers), and how
 * many of them are new licences, with the way to the approvals page.
 */
export function PendingHomeNotice() {
  const { t } = useI18n();
  const { may } = useOffice();
  const [counts, setCounts] = useState({ all: 0, issue: 0 });
  useEffect(() => {
    if (!may("pending.read")) return;
    let alive = true;
    listPending().then((a) => {
      if (!alive) return;
      const waiting = a.filter((x) => x.state === "pending");
      setCounts({ all: waiting.length, issue: openIssueCount(waiting) });
    }, () => undefined);
    return () => { alive = false; };
  }, [may]);
  if (counts.all === 0) return null;
  const onlyIssues = counts.issue === counts.all;
  const title = onlyIssues
    ? (counts.issue === 1 ? t("issuer.proposal.homeTitleOne") : t("issuer.proposal.homeTitle", { n: counts.issue }))
    : counts.all === 1 ? t("issuer.pending.homeTitleOne") : t("issuer.pending.homeTitle", { n: counts.all });
  return (
    <Notice
      tone="caution"
      title={title}
      className="max-w-[68ch]"
      actions={(
        <Link href="/issuer/approvals" className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "max-sm:h-11")}>
          {counts.all === 1 ? t("issuer.pending.homeActionOne") : t("issuer.pending.homeAction")}
        </Link>
      )}
    >
      <p>{t("issuer.pending.homeText")}</p>
      {!onlyIssues && counts.issue > 0 && (
        <p>{counts.issue === 1 ? t("issuer.proposal.homeIssuesOne") : t("issuer.proposal.homeIssues", { n: counts.issue })}</p>
      )}
    </Notice>
  );
}

const TH = "h-11 border-b border-line-strong bg-sunken px-4 text-start align-middle text-sm font-bold whitespace-nowrap text-ink";
const TD = "px-4 py-3 align-top";

type Load<T> = { state: "loading" } | { state: "failed"; error: OfficeErrorCode } | { state: "ready"; data: T };

/**
 * The approvals page. Under "Waiting for a second person": every open issue proposal as a card with
 * its rows in full (decided here, since the licences do not exist yet), then the open actions on
 * existing licences, oldest first, each linking to its licence page where it is decided. Under
 * "Earlier proposals": the chamber's decided issue proposals and what became of each licence.
 * Officers see it too: their own proposals (to cancel) and the others' (to read).
 */
export function ApprovalsList() {
  const { t, date, dateTime } = useI18n();
  const { account } = useOffice();
  const [open, setOpen] = useState<Load<PendingActionDto[]>>({ state: "loading" });
  const [issues, setIssues] = useState<Load<PendingActionDto[]>>({ state: "loading" });
  usePageTitle(t("issuer.pending.title"));
  const refresh = useCallback(async () => {
    const [a, b] = await Promise.allSettled([listPending(), listIssueProposals()]);
    setOpen(a.status === "fulfilled" ? { state: "ready", data: a.value } : { state: "failed", error: officeErrorCode(a.reason) });
    setIssues(b.status === "fulfilled" ? { state: "ready", data: b.value } : { state: "failed", error: officeErrorCode(b.reason) });
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once on entering the page
    void refresh();
  }, [refresh]);

  const openIssues = open.state === "ready" ? open.data.filter((a) => a.kind === "issue") : [];
  const openChanges = open.state === "ready" ? open.data.filter((a) => a.kind !== "issue" && a.licenceId !== null) : [];

  return (
    <Page>
      <PageHeader title={t("issuer.pending.title")} lead={t("issuer.pending.lead")} />
      <Section title={t("issuer.pending.panelTitle")} id="approvals-waiting-title">
        {open.state === "loading" && (
          <div aria-busy="true" className="flex flex-col gap-3">
            <p role="status" className="sr-only">{t("issuer.pending.loading")}</p>
            <Skeleton className="h-24 w-full rounded-xs" />
          </div>
        )}
        {open.state === "failed" && (
          <ErrorNotice title={t("issuer.pending.loadFailedTitle")} code={open.error} className="max-w-[68ch]"
            retry={() => { setOpen({ state: "loading" }); void refresh(); }} />
        )}
        {open.state === "ready" && openIssues.length === 0 && openChanges.length === 0 && <p className="text-ink-2">{t("issuer.pending.empty")}</p>}
        {openIssues.length > 0 && (
          <div className="flex flex-col gap-6">
            {openIssues.map((a) => <IssueProposalCard key={a.id} action={a} onDone={refresh} />)}
          </div>
        )}
        {openChanges.length > 0 && (
          <div className="flex flex-col gap-4">
            {openIssues.length > 0 && <h3>{t("issuer.proposal.changesTitle")}</h3>}
            <Panel flush className="overflow-x-auto">
              <table className="w-full min-w-[40rem] border-collapse text-base">
                <caption className="sr-only">{t("issuer.pending.caption")}</caption>
                <thead>
                  <tr>
                    <th scope="col" className={TH}>{t("issuer.pending.colLicence")}</th>
                    <th scope="col" className={TH}>{t("issuer.pending.colAction")}</th>
                    <th scope="col" className={TH}>{t("issuer.pending.colBy")}</th>
                    <th scope="col" className={TH}>{t("issuer.pending.colExpires")}</th>
                  </tr>
                </thead>
                <tbody>
                  {openChanges.map((a) => (
                    <tr key={a.id} className="border-b border-line last:border-0">
                      <td className={TD}>
                        {a.licenceId && (
                          <Link href={issuerLicencePath(a.licenceId)} className="link inline-flex min-h-11 items-center sm:min-h-0" aria-label={`${t("issuer.pending.open")}: ${a.licenceNumber ?? ""}`}>
                            <MonoValue value={a.licenceNumber ?? a.licenceId} className="[&_.hash]:text-inherit" />
                          </Link>
                        )}
                      </td>
                      <td className={TD}>
                        <span className="block font-bold">{kindLabelOf(t, a)}</span>
                        <span className="block text-sm text-ink-2">{a.kind === "measure" ? measureGrounds(t, a, date) : grounds(t, a)}</span>
                        {a.state === "executing" && <span className="block text-sm font-bold">{t("issuer.pending.executing")}</span>}
                      </td>
                      <td className={TD}>
                        <span className="block"><Person person={a.proposedBy} you={a.proposedBy.username === account.username} /></span>
                        <span className="block text-sm text-ink-2">{dateTime(a.proposedAt)}</span>
                      </td>
                      <td className={TD}>{dateTime(a.expiresAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          </div>
        )}
      </Section>

      <Section title={t("issuer.proposal.historyTitle")} id="approvals-history-title" lead={t("issuer.proposal.historyLead")}>
        {issues.state === "loading" && <Skeleton aria-hidden="true" className="h-16 w-full rounded-xs" />}
        {issues.state === "failed" && (
          <ErrorNotice title={t("issuer.proposal.historyLoadFailed")} code={issues.error} className="max-w-[68ch]"
            retry={() => { setIssues({ state: "loading" }); void refresh(); }} />
        )}
        {issues.state === "ready" && <IssueProposalHistory actions={issues.data} />}
      </Section>
    </Page>
  );
}
