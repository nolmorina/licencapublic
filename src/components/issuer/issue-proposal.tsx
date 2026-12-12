"use client";

/**
 * New licences under the two-person rule (decided by the owner 2026-11-27). An officer or registrar
 * proposes one licence or a batch; a registrar other than the proposer checks every row and
 * approves with an authenticator code, and only then are the licences issued, one after another.
 * Here: the proposed rows as the approver reads them, the "Sent for approval" result of the forms,
 * the proposal's card on the approvals page (approve, reject, cancel, and the issuing as it runs),
 * and the earlier proposals with what became of each licence.
 */
import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DetailList, DetailRow, Notice, Panel } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { Translate } from "@/i18n";
import { useI18n } from "@/i18n/provider";
import type { IssueResultRow, OfficeErrorCode, PendingActionDto } from "@/lib/api-types";
import { approveAction, cancelAction, issuerLicencePath, officeErrorCode, rejectAction } from "@/lib/client/api";
import type { IssueInput } from "@/lib/licence/types";
import { cn } from "@/lib/utils";
import { AnchorSteps, IDLE_RUN, Indicator, startedRun, withStep, type AnchorRun } from "./anchor-steps";
import { officeHref, useHoldChamber, useOffice } from "./chamber";
import { issueOutcome, resultRows, rowOutcome, type RowOutcome } from "./issue-proposal-logic";
import { ErrorNotice, FormField, StatusNotice, countsChanged, describedBy, focusWhenFree, officeErrorText, professionLabel, useConfirmedFocus } from "./parts";
import { CodeInput } from "./sign-in";

const isOpen = (a: PendingActionDto) => a.state === "pending" || a.state === "executing";

/** "New licence" for one, "New licences (5)" for a batch; any other kind by its own label. */
export function kindLabelOf(t: Translate, a: PendingActionDto): string {
  if (a.kind !== "issue") return t(`issuer.pending.kind.${a.kind}`);
  const n = a.input.licences?.length ?? 0;
  return n > 1 ? t("issuer.proposal.kindMany", { n }) : t("issuer.pending.kind.issue");
}

/** A failed row's or action's reason; `interrupted` (the server stopped mid-write) has its own text. */
export function proposalErrorText(t: Translate, code: string): string {
  return code === "interrupted" ? t("issuer.proposal.interrupted") : officeErrorText(t, code as OfficeErrorCode);
}

/** A person of the trail: the display name, then the username in monospace, so a decision is traceable. */
export function Person({ person, you }: { person: { displayName: string; username: string }; you?: boolean }) {
  const { t } = useI18n();
  return (
    <>
      {person.displayName}{" "}
      <span className="hash text-sm text-ink-2" translate="no">({person.username})</span>
      {you && <span className="text-ink-2"> · {t("issuer.staff.you")}</span>}
    </>
  );
}

/**
 * A translated sentence that names people: translate WITHOUT them (`translate` leaves "{name}" in
 * place), then each placeholder named in `people` becomes a `Person`, display name and username.
 */
export function withPeople(text: string, people: Record<string, { displayName: string; username: string }>): React.ReactNode {
  return text.split(/(\{\w+\})/).map((part, i) => {
    const name = /^\{(\w+)\}$/.exec(part)?.[1];
    return name && name in people ? <Person key={i} person={people[name]} /> : part;
  });
}

/** Six columns: the number, the holder, the profession with any specialty, and the validity. */
const TH = "h-11 border-b border-line-strong bg-sunken px-4 text-start align-middle text-sm font-bold whitespace-nowrap text-ink";
const TD = "px-4 py-3 align-top";

/**
 * The proposed licences in full, as the approver checks them: one licence as label and value rows,
 * a batch as a table that scrolls sideways inside its frame on a phone. The caller's frame brings
 * the edges (a raised card), so the rows run to them.
 */
export function ProposedLicences({ licences, caption }: { licences: readonly IssueInput[]; caption: string }) {
  const { t, date } = useI18n();
  if (licences.length === 1) {
    const l = licences[0];
    return (
      <DetailList>
        <DetailRow label={t("common.field.holderName")}><span className="font-bold">{l.holderName}</span></DetailRow>
        <DetailRow label={t("common.field.licenceNumber")}><MonoValue value={l.licenceNumber} className="[&_.hash]:text-ink" /></DetailRow>
        <DetailRow label={t("common.field.profession")}>{professionLabel(t, l)}</DetailRow>
        <DetailRow label={t("common.field.validFrom")}>{date(l.validFrom)}</DetailRow>
        <DetailRow label={t("common.field.validUntil")}>{date(l.validUntil)}</DetailRow>
      </DetailList>
    );
  }
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={caption}>
      <table className="w-full min-w-[46rem] border-collapse text-base">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col" className={cn(TH, "w-12")}>#</th>
            <th scope="col" className={TH}>{t("common.field.licenceNumber")}</th>
            <th scope="col" className={TH}>{t("common.field.holderName")}</th>
            <th scope="col" className={TH}>{t("common.field.profession")}</th>
            <th scope="col" className={TH}>{t("common.field.validFrom")}</th>
            <th scope="col" className={TH}>{t("common.field.validUntil")}</th>
          </tr>
        </thead>
        <tbody>
          {licences.map((l, i) => (
            <tr key={`${l.licenceNumber}-${i}`} className="border-b border-line last:border-0">
              <td className={cn(TD, "text-sm text-ink-2 tabular-nums")}>{i + 1}</td>
              <td className={TD}><MonoValue value={l.licenceNumber} className="[&_.hash]:text-ink" /></td>
              <th scope="row" className={cn(TD, "text-start font-bold")}>{l.holderName}</th>
              <td className={TD}>{professionLabel(t, l)}</td>
              <td className={cn(TD, "whitespace-nowrap")}>{date(l.validFrom)}</td>
              <td className={cn(TD, "whitespace-nowrap")}>{date(l.validUntil)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * After sending: a success notice (what happens next), then the proposal as it now waits. What was
 * proposed, who may approve it, when it expires, a way to the approvals page and one to propose
 * again. The notice takes focus on mount.
 */
export function SentForApproval({ action, anotherLabel, onAnother }: { action: PendingActionDto; anotherLabel: string; onAnother: () => void }) {
  const { t, dateTime } = useI18n();
  const uid = useId();
  const sent = useRef<HTMLDivElement>(null);
  const licences = action.input.licences ?? [];
  const one = licences.length === 1;
  // The notice takes focus on mount, so a screen reader reads it once (it has no live role).
  useEffect(() => {
    sent.current?.focus();
  }, []);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div ref={sent} tabIndex={-1} className="rise-in outline-none">
        <SentNotice expiresAt={action.expiresAt} lead={one ? t("issuer.proposal.sentLeadOne") : t("issuer.proposal.sentLeadMany", { n: licences.length })} />
      </div>
      <Panel raised flush className="min-w-0">
        <section aria-labelledby={`${uid}-title`}>
          <div className="px-4 pt-4 pb-4 rule-dotted sm:px-6 sm:pt-6">
            <h2 id={`${uid}-title`}>{one ? t("issuer.proposal.captionOne") : t("issuer.proposal.captionMany", { n: licences.length })}</h2>
          </div>
          <ProposedLicences licences={licences} caption={t("issuer.proposal.caption")} />
          <DetailList className="border-t border-line">
            <DetailRow label={t("issuer.proposal.approver")}>{t("issuer.proposal.approverValue")}</DetailRow>
            <DetailRow label={t("issuer.proposal.expires")}>{dateTime(action.expiresAt)}</DetailRow>
          </DetailList>
          <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-4 sm:px-6">
            <Link href={officeHref("/issuer/approvals")} className={cn(buttonVariants({ variant: "secondary" }), "max-sm:h-11")}>{t("issuer.proposal.toApprovals")}</Link>
            <Button variant="ghost" className="max-sm:h-11" onClick={onAnother}>{anotherLabel}</Button>
          </div>
        </section>
      </Panel>
    </div>
  );
}

/**
 * The success notice after proposing anything: what was sent, that nothing is recorded yet, who
 * decides and where, and when it expires. `lead` replaces the first sentence (new licences say
 * "issued"); `role` is passed by a caller that announces it as a live status instead of moving focus.
 */
export function SentNotice({ expiresAt, lead, role }: { expiresAt: string; lead?: string; role?: "status" }) {
  const { t, dateTime } = useI18n();
  return (
    <Notice tone="valid" role={role} title={t("issuer.pending.sentTitle")}>
      <div className="flex max-w-[68ch] flex-col gap-2">
        <p>{lead ?? t("issuer.pending.sentNothing")}</p>
        <p>{t("issuer.pending.sentWho")}</p>
        <p>{t("issuer.pending.sentExpires", { date: dateTime(expiresAt) })}</p>
      </div>
    </Notice>
  );
}

/** The word and mark of a row's outcome. */
function OutcomeMark({ outcome }: { outcome: RowOutcome }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-start gap-2">
      <Indicator state={outcome === "issued" ? "done" : outcome === "failed" ? "failed" : "pending"} className="mt-1" />
      <span className={cn("font-bold", outcome === "failed" ? "text-danger-ink" : outcome === "issued" ? "text-ink" : "text-ink-2")}>
        {t(`issuer.proposal.outcome.${outcome}`)}
      </span>
    </span>
  );
}

/** What became of a row: the link to the new licence, or why it was not issued. */
function OutcomeDetail({ row }: { row: IssueResultRow }) {
  const { t } = useI18n();
  const outcome = rowOutcome(row);
  if (outcome === "issued" && row.id)
    return <Link href={officeHref(issuerLicencePath(row.id))} className="link inline-flex min-h-11 items-center sm:min-h-0">{t("issuer.proposal.openLicence", { number: row.licenceNumber })}</Link>;
  if (outcome === "notAttempted") return <span className="text-sm text-ink-2">{t("issuer.proposal.notAttemptedWhy")}</span>;
  return <span className="text-sm text-danger-ink">{proposalErrorText(t, row.error ?? "unexpected")}</span>;
}

/** Each row's outcome: for a batch a table, for one licence a short block. */
function OutcomeTable({ licences, rows, caption }: { licences: readonly IssueInput[]; rows: IssueResultRow[]; caption: string }) {
  const { t } = useI18n();
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={caption}>
      <table className="w-full min-w-[40rem] border-collapse text-base">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col" className={TH}>{t("common.field.licenceNumber")}</th>
            <th scope="col" className={TH}>{t("common.field.holderName")}</th>
            <th scope="col" className={TH}>{t("issuer.proposal.colOutcome")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.index} className="border-b border-line last:border-0">
              <td className={TD}><MonoValue value={row.licenceNumber} className="[&_.hash]:text-ink" /></td>
              <th scope="row" className={cn(TD, "text-start font-bold")}>{licences[row.index]?.holderName ?? ""}</th>
              <td className={TD}>
                <span className="flex flex-col gap-1">
                  <OutcomeMark outcome={rowOutcome(row)} />
                  <OutcomeDetail row={row} />
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type Streamed = Map<number, { id?: string; error?: OfficeErrorCode }>;

/** Refusals that come before anything is written: the card returns with the reason. */
const REFUSED_FIRST: readonly OfficeErrorCode[] = [
  "invalid_code", "code_used", "own_proposal", "credentials_recent", "proposer_inactive", "not_pending", "locked", "rate_limited", "forbidden", "no_approver",
];

/**
 * An issue proposal on the approvals page: every proposed row, who proposed it and when it expires,
 * and what this account may do. The proposer may cancel; a registrar other than the proposer
 * approves (with a current authenticator code) or rejects; an officer who did not propose it reads it.
 * While an approval runs, the anchoring of the licence being issued shows, "Licence 2 of 5", and
 * nothing is announced until the result, which is announced once (its heading takes focus).
 */
export function IssueProposalCard({ action, onDone }: { action: PendingActionDto; onDone: () => void | Promise<void> }) {
  const { t, dateTime } = useI18n();
  const uid = useId();
  const { account, may } = useOffice();
  const licences = action.input.licences ?? [];
  const total = licences.length;
  const one = total === 1;
  const mine = action.proposedBy.username === account.username;
  const waiting = action.state === "pending";
  const canCancel = waiting && mine && may("pending.issue");
  const canDecide = waiting && !mine && may("pending.propose");
  // The local test setting DEV_NO_AUTHENTICATOR: the server asks no code, so the dialog shows none.
  const noCode = account.authenticatorOff === true;

  const [dialog, setDialog] = useState<"approve" | "reject" | "cancel" | null>(null);
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const [closed, setClosed] = useState<"rejected" | "cancelled" | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState("");
  const [codeProblem, setCodeProblem] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "running" | "finished">("idle");
  const [current, setCurrent] = useState<number | null>(null);
  const [runs, setRuns] = useState<Record<number, AnchorRun>>({});
  const [settled, setSettled] = useState(0);
  const [streamed, setStreamed] = useState<Streamed>(new Map());
  const [recorded, setRecorded] = useState<PendingActionDto | null>(null);
  const [fatal, setFatal] = useState<OfficeErrorCode | null>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const runningHeading = useRef<HTMLHeadingElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  useHoldChamber(phase === "running");
  // The result's heading takes focus once it is on screen: after the commit, not on the next frame,
  // which can come before React has rendered it (focus then fell to <body>).
  useEffect(() => {
    if (phase === "finished") focusWhenFree(() => resultHeading.current);
  }, [phase]);
  // While the dialog closes the page behind it is still inert, so nothing in it can take focus
  // then. After a confirmation the dialog hands focus to the phase's heading once it is gone, or
  // to nothing when a notice takes it itself (rejected, cancelled, refused); never back to its
  // trigger, which is gone or would override that notice.
  const dialogFocus = useConfirmedFocus();
  const finalFocus = () => {
    if (dialogFocus.finalFocus()) return true;
    return phase === "idle" ? false : resultHeading.current ?? runningHeading.current ?? false;
  };

  const kindLabel = kindLabelOf(t, action);
  const title = one ? `${kindLabel}: ${licences[0]?.licenceNumber ?? ""}` : kindLabel;

  async function close(how: "reject" | "cancel") {
    dialogFocus.confirmed();
    setDialog(null);
    setBusy(true);
    setFailure(null);
    try {
      await (how === "reject" ? rejectAction(action.id) : cancelAction(action.id));
      setClosed(how === "reject" ? "rejected" : "cancelled");
      countsChanged();
    } catch (err) {
      setFailure(officeErrorCode(err));
    }
    setBusy(false);
  }

  async function approve(event: React.FormEvent) {
    event.preventDefault();
    const typed = noCode ? "" : code.replace(/\s/g, "");
    if (!noCode && !/^\d{6}$/.test(typed)) {
      setCodeProblem(t("issuer.code.empty"));
      codeRef.current?.focus();
      return;
    }
    dialogFocus.confirmed();
    setDialog(null);
    setFailure(null);
    setRuns({});
    setCurrent(null);
    setSettled(0);
    setPhase("running");
    focusWhenFree(() => runningHeading.current);
    const results: Streamed = new Map();
    let sawRow = false;
    let stopped: OfficeErrorCode | null = null;
    let finishedAction: PendingActionDto | null = null;
    const settle = (index: number, value: { id?: string; error?: OfficeErrorCode }, status: "done" | "failed") => {
      results.set(index, value);
      setSettled(results.size);
      setRuns((r) => ({ ...r, [index]: { ...(r[index] ?? startedRun()), status, error: value.error } }));
    };
    try {
      await approveAction(action.id, typed, (line) => {
        if (line.type === "started") {
          sawRow = true;
          setCurrent(line.index);
          setRuns((r) => ({ ...r, [line.index]: startedRun() }));
        } else if (line.type === "step") {
          if ("index" in line) {
            const { index, step } = line;
            setRuns((r) => ({ ...r, [index]: withStep(r[index] ?? startedRun(), step) }));
          }
        } else if (line.type === "done") {
          if ("index" in line && "licence" in line) settle(line.index, { id: line.licence.id }, "done");
        } else if (line.type === "error") {
          if ("index" in line && typeof line.index === "number") settle(line.index, { error: line.error }, "failed");
          else stopped = line.error;
        } else if (line.type === "finished" && "action" in line) {
          finishedAction = line.action;
        }
      });
    } catch (err) {
      stopped = officeErrorCode(err);
    }
    setCode("");
    const refusedFirst = !sawRow && stopped !== null && REFUSED_FIRST.includes(stopped);
    if (refusedFirst) {
      setPhase("idle");
      setFailure(stopped);
      return;
    }
    setStreamed(new Map(results));
    setRecorded(finishedAction);
    setFatal(stopped);
    setPhase("finished");
    countsChanged();
  }

  if (closed) {
    return <StatusNotice tone="neutral">{t(closed === "rejected" ? "issuer.proposal.closedRejected" : "issuer.proposal.closedCancelled")}</StatusNotice>;
  }

  const rows = phase === "finished" ? resultRows(licences, recorded?.result?.licences, streamed) : [];
  const issued = rows.filter((r) => rowOutcome(r) === "issued").length;
  const outcome = issueOutcome(issued, total);
  const resultTitle = outcome === "all"
    ? (one ? t("issuer.proposal.result.allOne") : t("issuer.proposal.result.all", { n: total }))
    : outcome === "partial" ? t("issuer.proposal.result.partial", { issued, total })
      : one ? t("issuer.proposal.result.noneOne") : t("issuer.proposal.result.none");
  const firstIssued = one && issued === 1 ? rows[0] : null;
  const run = current !== null ? runs[current] ?? IDLE_RUN : IDLE_RUN;

  return (
    <Panel raised flush tone={phase === "finished" ? (outcome === "all" ? "valid" : outcome === "partial" ? "caution" : "danger") : undefined} className="min-w-0">
      <article aria-labelledby={`${uid}-title`}>
        <div className="flex flex-col gap-1 px-4 pt-4 pb-4 rule-dotted sm:px-6 sm:pt-5">
          <h3 id={`${uid}-title`} className="text-lg leading-6">{title}</h3>
          <p className="text-sm text-ink-2">
            {t("issuer.proposal.proposedByLabel")}: <Person person={action.proposedBy} you={mine} />, {dateTime(action.proposedAt)}
          </p>
          {phase === "idle" && <p className="text-sm text-ink-2">{t("issuer.proposal.expiresOn", { date: dateTime(action.expiresAt) })}</p>}
        </div>

        {phase === "idle" && (
          <>
            <ProposedLicences licences={licences} caption={one ? t("issuer.proposal.captionOne") : t("issuer.proposal.captionMany", { n: total })} />
            <div className="flex flex-col gap-4 border-t border-line px-4 py-4 sm:px-6">
              <p className="max-w-[68ch] text-ink-2">{t("issuer.proposal.nothingYet")}</p>
              {action.state === "executing" && <p className="font-bold">{t("issuer.pending.executing")}</p>}
              {waiting && !canDecide && (
                <p className="max-w-[68ch] text-ink-2">{mine ? t("issuer.proposal.yours") : t("issuer.proposal.readOnly")}</p>
              )}
              {failure && <ErrorNotice title={t("issuer.proposal.notApprovedTitle")} code={failure} focusOnMount />}
              {(canCancel || canDecide) && (
                <div className="flex flex-wrap items-center gap-2">
                  {canCancel ? (
                    <Button variant="secondary" className="max-sm:h-11" aria-disabled={busy || undefined} onClick={() => !busy && setDialog("cancel")}>
                      {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                      {t("issuer.pending.cancel")}
                    </Button>
                  ) : (
                    <>
                      <Button variant="secondary" className="max-sm:h-11" aria-disabled={busy || undefined} onClick={() => { if (!busy) { setCodeProblem(null); setDialog("approve"); } }}>
                        {t("issuer.pending.approve")}
                      </Button>
                      <Button variant="ghost" className="max-sm:h-11" aria-disabled={busy || undefined} onClick={() => !busy && setDialog("reject")}>
                        {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                        {t("issuer.pending.reject")}
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {phase === "running" && (
          <div className="flex flex-col gap-6 p-4 sm:p-6">
            <div className="flex flex-col gap-2">
              <h4 ref={runningHeading} tabIndex={-1} className="text-base font-bold outline-none">
                {one ? t("issuer.proposal.runningOne") : t("issuer.proposal.running", { n: total })}
              </h4>
              {!one && current !== null && (
                <p className="font-bold text-ink tabular-nums">
                  {t("issuer.proposal.rowOf", { n: current + 1, total, number: licences[current]?.licenceNumber ?? "" })}
                </p>
              )}
              {!one && (
                <div
                  role="progressbar"
                  aria-label={t("issuer.proposal.progressLabel")}
                  aria-valuemin={0}
                  aria-valuemax={total}
                  aria-valuenow={settled}
                  aria-valuetext={t("issuer.proposal.progress", { done: settled, total })}
                  className="h-2 max-w-md overflow-hidden rounded-xs bg-sunken shadow-[inset_0_0_0_1px_var(--line-strong)]"
                >
                  <div className="h-full origin-left bg-ink-deep transition-transform duration-300 ease-out" style={{ transform: `scaleX(${total ? settled / total : 0})` }} />
                </div>
              )}
            </div>
            {current !== null ? <AnchorSteps run={run} kind="create" headingLevel={4} quiet /> : <p className="text-ink-2">{t("issuer.proposal.starting")}</p>}
          </div>
        )}

        {phase === "finished" && (
          <div className="flex flex-col gap-6 pt-4 sm:pt-6">
            <div className="flex flex-col gap-2 px-4 sm:px-6">
              <h4 ref={resultHeading} tabIndex={-1} className="rise-in text-lg leading-6 font-bold outline-none">{resultTitle}</h4>
              {fatal && rows.every((r) => rowOutcome(r) !== "issued") && <p className="max-w-[68ch] text-danger-ink">{proposalErrorText(t, fatal)}</p>}
              {outcome === "partial" && <p className="max-w-[68ch] text-ink-2">{t("issuer.proposal.resultPartialLead")}</p>}
              {outcome === "none" && rows.some((r) => rowOutcome(r) === "notAttempted") && (
                <p className="max-w-[68ch] text-ink-2">{t("issuer.proposal.resultNoneLead")}</p>
              )}
            </div>
            {one ? (
              <div className="flex flex-col gap-3 px-4 sm:px-6">
                <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <MonoValue value={licences[0]?.licenceNumber ?? ""} className="[&_.hash]:text-ink" />
                  <span className="font-bold">{licences[0]?.holderName}</span>
                </p>
                {rows[0] && <OutcomeMark outcome={rowOutcome(rows[0])} />}
                {rows[0] && rowOutcome(rows[0]) !== "issued" && <OutcomeDetail row={rows[0]} />}
                {firstIssued?.id && (
                  <div className="flex flex-wrap items-center gap-2">
                    {may("holder.letter") && (
                      <Link href={officeHref(`/issuer/letter/${encodeURIComponent(firstIssued.id)}`)} className={cn(buttonVariants(), "max-sm:h-11")}>
                        {t("issuer.proposal.makeLetter")}
                      </Link>
                    )}
                    <Link href={officeHref(issuerLicencePath(firstIssued.id))} className={cn(buttonVariants({ variant: "secondary" }), "max-sm:h-11")}>
                      {t("issuer.links.record")}
                    </Link>
                  </div>
                )}
              </div>
            ) : (
              <div className="border-y border-line">
                <OutcomeTable licences={licences} rows={rows} caption={t("issuer.proposal.outcomeCaption")} />
              </div>
            )}
            <div className={cn("px-4 pb-4 sm:px-6 sm:pb-6", one && "border-t border-line pt-4")}>
              <Button variant="secondary" className="max-sm:h-11" onClick={() => void onDone()}>{t("common.action.close")}</Button>
            </div>
          </div>
        )}
      </article>

      <AlertDialog open={dialog !== null} onOpenChange={(open) => { if (!open) setDialog(null); }}>
        <AlertDialogContent initialFocus={dialog === "approve" && !noCode ? codeRef : keepRef} finalFocus={finalFocus} className="gap-6 rounded-md border-t-8 border-brand p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md">
          {dialog === "approve" ? (
            <form onSubmit={approve} noValidate className="flex flex-col gap-6">
              <AlertDialogHeader className="place-items-start gap-2 text-left">
                <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
                  {one ? t("issuer.proposal.approveTitleOne", { number: licences[0]?.licenceNumber ?? "" }) : t("issuer.proposal.approveTitleMany", { n: total })}
                </AlertDialogTitle>
                <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
                  {one && <p className="font-semibold text-ink">{licences[0]?.holderName}</p>}
                  <p>{t("issuer.proposal.approveChecked")}</p>
                  <p>{noCode
                    ? (one ? t("issuer.proposal.approveTextOneNoCode") : t("issuer.proposal.approveTextNoCode"))
                    : (one ? t("issuer.proposal.approveTextOne") : t("issuer.proposal.approveText"))}</p>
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
                <Button type="submit">{t("issuer.proposal.approveSubmit")}</Button>
              </AlertDialogFooter>
            </form>
          ) : dialog && (
            <>
              <AlertDialogHeader className="place-items-start gap-2 text-left">
                <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
                  {t(dialog === "reject" ? "issuer.pending.rejectTitle" : "issuer.pending.cancelTitle")}
                </AlertDialogTitle>
                <AlertDialogDescription className="text-base text-ink-2">
                  {t(dialog === "reject" ? "issuer.proposal.rejectText" : "issuer.proposal.cancelText")}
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
    </Panel>
  );
}

/**
 * The chamber's decided issue proposals, newest first: who proposed and who decided (with
 * usernames), and what became of each licence, with a link to every licence issued. A proposer finds
 * here the licence that was issued from their proposal.
 */
export function IssueProposalHistory({ actions }: { actions: PendingActionDto[] }) {
  const { t, dateTime } = useI18n();
  const { account } = useOffice();
  const decided = actions.filter((a) => a.kind === "issue" && !isOpen(a));
  if (decided.length === 0) return <p className="text-ink-2">{t("issuer.proposal.historyEmpty")}</p>;
  return (
    <Panel flush>
      <ul role="list" className="divide-y divide-line">
        {decided.map((a) => {
          const licences = a.input.licences ?? [];
          const recorded = a.result?.licences;
          const rows = recorded ? resultRows(licences, recorded) : null;
          return (
            <li key={a.id} className="flex flex-col gap-2 px-4 py-4 sm:px-6">
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-bold">{kindLabelOf(t, a)}</span>
                <span aria-hidden="true" className="text-ink-3">·</span>
                <span className={cn("font-bold", a.state === "failed" ? "text-danger-ink" : a.state === "approved" ? "text-ink" : "text-ink-2")}>
                  {t(`issuer.pending.state.${a.state}`)}
                </span>
              </p>
              <div className="flex flex-col gap-0.5 text-sm text-ink-2">
                <span>{t("issuer.proposal.proposedByLabel")}: <Person person={a.proposedBy} you={a.proposedBy.username === account.username} />, {dateTime(a.proposedAt)}</span>
                {a.decidedBy && a.decidedAt && (
                  <span>
                    {t(`issuer.proposal.decidedLabel.${a.state === "approved" || a.state === "failed" ? "approved" : a.state === "cancelled" ? "cancelled" : "rejected"}`)}:{" "}
                    <Person person={a.decidedBy} you={a.decidedBy.username === account.username} />, {dateTime(a.decidedAt)}
                  </span>
                )}
                {a.state === "expired" && <span>{t("issuer.proposal.expiredNote")}</span>}
              </div>
              <ul role="list" className="flex flex-col gap-1.5">
                {licences.map((l, i) => {
                  const row = rows?.[i];
                  return (
                    <li key={`${l.licenceNumber}-${i}`} className="flex flex-col gap-0.5 sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-3">
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        <MonoValue value={l.licenceNumber} className="[&_.hash]:text-ink" />
                        <span>{l.holderName}</span>
                      </span>
                      {row && (
                        <span className="flex flex-wrap items-baseline gap-x-2 text-sm">
                          <span className="font-semibold">{t(`issuer.proposal.outcome.${rowOutcome(row)}`)}</span>
                          <OutcomeDetail row={row} />
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
              {a.state === "failed" && !rows && a.result?.error && (
                <p className="text-sm text-danger-ink">{proposalErrorText(t, a.result.error)}</p>
              )}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
