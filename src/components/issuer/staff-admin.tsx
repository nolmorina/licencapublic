"use client";

/**
 * Staff accounts of the administrator's own chamber. Since 2026-11-26 every change that gives an
 * account power (a new account, enabling one, a new password, an authenticator reset, a role
 * change) is PROPOSED by one administrator and APPROVED by another, with a current authenticator
 * code; neither may be the account concerned. Disabling an ADMINISTRATOR is proposed and approved
 * the same way (nothing happens to the account until then); disabling an officer or a registrar
 * takes one administrator, at once.
 *
 * A new account's or a password reset's initial password comes in two parts (decided 2026-11-26):
 * the proposer sees part 1 in the answer to the proposal, the approver part 2 in the answer to the
 * approval, each once. Each part is shown in a notice that takes focus (its title only, so the part
 * is not read aloud on arrival) and closes only after "Have you handed it over?".
 *
 * The page, top to bottom: the one-time password parts, the result of the last action, team health, the requests waiting for a second administrator (each says who can
 * act), the accounts with what can be proposed for each, the form to propose a new account, and
 * the recent account changes of the chamber.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DetailList, DetailRow, Notice, Page, PageHeader, Panel, Section } from "@/components/shared/layout";
import { CopyButton, MonoValue } from "@/components/shared/mono-value";
import { GlyphWarning } from "@/components/shared/status-glyphs";
import { Tag } from "@/components/site/status-badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type { Translate } from "@/i18n";
import { useI18n } from "@/i18n/provider";
import type {
  AuditEntryDto, OfficeErrorCode, PasswordPart, StaffAccountDto, StaffActionDto, StaffActionKind, StaffOverview, StaffProposed, StaffRole,
} from "@/lib/api-types";
import { STAFF_ROLES } from "@/lib/api-types";
import {
  approveStaffAction, cancelStaffAction, disableStaff, getStaff, getStaffActivity, officeErrorCode, proposeStaff, proposeStaffChange,
  rejectStaffAction,
} from "@/lib/client/api";
import { MINIMUM_FOR_TWO_PERSON, RECOMMENDED_ADMINS, RECOMMENDED_REGISTRARS } from "@/lib/server/auth/roles";
import { cn } from "@/lib/utils";
import { useOffice } from "./chamber";
import { ChoiceSelect } from "./choice-select";
import { withPeople } from "./issue-proposal";
import { CodeInput } from "./sign-in";
import { ErrorNotice, FormField, StatusNotice, countsChanged, describedBy, focusWhenFree, officeErrorText, pageHeading, richText, usePageTitle, useConfirmedFocus, useRetryWhenResumed } from "./parts";

/** What can be done to another person's account from its row. Only `disable` of an officer or registrar happens at once. */
type RowAction = "disable" | "enable" | "reset_password" | "reset_totp" | "role";
type Load = { state: "loading" } | { state: "failed"; error: OfficeErrorCode } | { state: "ready"; data: StaffOverview };
/** One part of an initial password, shown once to the administrator who received it. */
type Issued = { key: string; part: 1 | 2; value: string; username: string; name: string; proposer: string };
/** A refused action; `disabling` names the account when the refusal answered a disable. */
type Failure = { id: number; code: OfficeErrorCode; disabling?: StaffAccountDto };
type Decision = { action: StaffActionDto; step: "approve" | "reject" | "cancel" };

const TH = "h-11 border-b border-line-strong bg-sunken px-4 text-start align-middle text-sm font-bold whitespace-nowrap text-ink";
const TD = "px-4 py-3 align-top";
const DIALOG = "gap-6 rounded-md border-t-8 p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md";
const DIALOG_FOOTER = "m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0";

const ROW_LABEL: Record<RowAction, "disable" | "enable" | "resetPassword" | "resetTotp" | "changeRole"> = {
  disable: "disable", enable: "enable", reset_password: "resetPassword", reset_totp: "resetTotp", role: "changeRole",
};

/** "New password for omk.arta.krasniqi (Arta Krasniqi)", with the username in monospace. */
function actionSentence(t: Translate, a: StaffActionDto): React.ReactNode {
  const text = t(`issuer.staff.waiting.what.${a.kind}`, {
    name: a.target.displayName,
    role: t(`issuer.role.${a.newRole ?? a.target.role}`),
    from: t(`issuer.role.${a.target.role}`),
    to: a.newRole ? t(`issuer.role.${a.newRole}`) : "",
  });
  return richText(text, { username: a.target.username });
}

function activeCounts(accounts: StaffAccountDto[]) {
  const active = accounts.filter((a) => !a.disabled);
  return {
    admin: active.filter((a) => a.role === "admin").length,
    registrar: active.filter((a) => a.role === "registrar").length,
    officer: active.filter((a) => a.role === "officer").length,
  };
}

export function StaffAdmin() {
  const { t } = useI18n();
  const { chamber, account: me } = useOffice();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [issued, setIssued] = useState<Issued[]>([]);
  const [done, setDone] = useState<{ id: number; text: React.ReactNode } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirm, setConfirm] = useState<{ account: StaffAccountDto; action: RowAction } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [activityKey, setActivityKey] = useState(0);
  const chamberName = t(`common.issuer.${chamber}.name`);
  usePageTitle(t("issuer.staff.title"));

  const refresh = useCallback(async () => {
    try {
      setLoad({ state: "ready", data: await getStaff() });
    } catch (err) {
      setLoad((current) => (current.state === "ready" ? current : { state: "failed", error: officeErrorCode(err) }));
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** After any change: the list, the recent changes and the office band's counts are read again. */
  const changed = useCallback(async () => {
    setActivityKey((k) => k + 1);
    countsChanged();
    await refresh();
  }, [refresh]);

  const say = (text: React.ReactNode) => { setFailure(null); setDone({ id: Date.now(), text }); };
  const fail = (code: OfficeErrorCode, disabling?: StaffAccountDto) => { setDone(null); setFailure({ id: Date.now(), code, disabling }); };
  /** Show a password part that came with an answer. False when the answer carried none. */
  const showPart = (action: StaffActionDto, part: PasswordPart | undefined): boolean => {
    if (!part) return false;
    setDone(null);
    setFailure(null);
    const key = `${action.id}:${part.part}`;
    setIssued((list) => [...list.filter((i) => i.key !== key), {
      key, part: part.part, value: part.value, username: action.target.username, name: action.target.displayName, proposer: action.proposedBy.displayName,
    }]);
    return true;
  };

  async function runRow(account: StaffAccountDto, action: RowAction, role?: StaffRole) {
    setConfirm(null);
    setBusyId(account.id);
    setFailure(null);
    setDone(null);
    try {
      if (action === "disable" && account.role !== "admin") {
        await disableStaff(account.id);
        say(richText(t("issuer.staff.done.disable"), { username: account.username }));
      } else {
        const result = await proposeStaffChange(account.id, action === "role" ? { action: "role", role: role! } : { action });
        if (!showPart(result.action, result.passwordPart)) say(t("issuer.staff.sent"));
      }
      await changed();
    } catch (err) {
      fail(officeErrorCode(err), action === "disable" ? account : undefined);
    }
    setBusyId(null);
  }

  const data = load.state === "ready" ? load.data : null;
  const counts = useMemo(() => (data ? activeCounts(data.accounts) : null), [data]);
  const waiting = useMemo(
    () => (data ? data.actions.filter((a) => a.state === "pending").sort((a, b) => a.proposedAt.localeCompare(b.proposedAt)) : []),
    [data],
  );

  return (
    <Page>
      <PageHeader title={t("issuer.staff.title")} lead={t("issuer.staff.lead", { chamber: chamberName })} />

      {(issued.length > 0 || done || failure) && (
        <div className="flex max-w-[68ch] flex-col gap-3">
          {issued.map((i) => <PasswordPartNotice key={i.key} issued={i} onDone={() => setIssued((list) => list.filter((x) => x.key !== i.key))} />)}
          {done && <StatusNotice key={done.id}><p>{done.text}</p></StatusNotice>}
          {failure && (failure.disabling && (failure.code === "below_minimum" || failure.code === "credentials_recent")
            ? <DisableRefused key={failure.id} account={failure.disabling} code={failure.code} />
            : <ErrorNotice key={failure.id} title={t("issuer.actions.errorTitle")} code={failure.code} focusOnMount />)}
        </div>
      )}

      {load.state === "loading" && (
        <div aria-busy="true"><p role="status" className="sr-only">{t("issuer.staff.loading")}</p><Skeleton className="h-48 w-full rounded-xs" /></div>
      )}
      {load.state === "failed" && (
        <ErrorNotice title={t("issuer.staff.loadFailedTitle")} code={load.error} className="max-w-[68ch]"
          retry={() => { setLoad({ state: "loading" }); void refresh(); }} />
      )}

      {data && counts && (
        <>
          <TeamHealth counts={counts} />

          <WaitingList
            actions={waiting}
            onApproved={async (result) => {
              if (!showPart(result.action, result.passwordPart)) {
                say(richText(t(`issuer.staff.waiting.approved.${result.action.kind}`, { role: t(`issuer.role.${result.account.role}`) }), { username: result.account.username }));
              }
              await changed();
            }}
            onClosed={async (how) => { say(t(how === "reject" ? "issuer.staff.waiting.rejected" : "issuer.staff.waiting.cancelled")); await changed(); }}
            onFailed={async (code) => { fail(code); await refresh(); }}
          />

          <Section title={t("issuer.staff.accountsTitle")} id="staff-accounts-title">
            <Panel flush className="overflow-x-auto">
              <table className="w-full min-w-[52rem] border-collapse text-base">
                <caption className="sr-only">{t("issuer.staff.caption", { chamber: chamberName })}</caption>
                <thead>
                  <tr>
                    <th scope="col" className={TH}>{t("issuer.staff.colName")}</th>
                    <th scope="col" className={TH}>{t("issuer.staff.colRole")}</th>
                    <th scope="col" className={TH}>{t("issuer.staff.colState")}</th>
                    <th scope="col" className={TH}>{t("issuer.staff.colTwoFactor")}</th>
                    <th scope="col" className={TH}>{t("issuer.staff.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.accounts.map((a) => (
                    <StaffRow
                      key={a.id}
                      account={a}
                      self={a.username === me.username}
                      waiting={waiting.find((w) => w.target.id === a.id) ?? null}
                      busy={busyId === a.id}
                      onAction={(action) => setConfirm({ account: a, action })}
                    />
                  ))}
                </tbody>
              </table>
            </Panel>
          </Section>
        </>
      )}

      <CreateAccount
        onSent={async (result) => {
          if (!showPart(result.action, result.passwordPart)) say(t("issuer.staff.sent"));
          await changed();
        }}
      />

      <RecentChanges refreshKey={activityKey} />

      <RowDialog
        confirm={confirm}
        counts={counts}
        onClose={() => setConfirm(null)}
        onConfirm={(account, action, role) => void runRow(account, action, role)}
      />
    </Page>
  );
}

/** Active administrators, registrars and officers, and what too few of them means. */
function TeamHealth({ counts }: { counts: { admin: number; registrar: number; officer: number } }) {
  const { t } = useI18n();
  const value = (n: number, recommended?: number) =>
    recommended !== undefined && n < recommended ? t("issuer.staff.health.recommended", { n, r: recommended }) : t("issuer.staff.health.active", { n });
  const adminsStopped = counts.admin < MINIMUM_FOR_TWO_PERSON;
  const adminsLow = !adminsStopped && counts.admin < RECOMMENDED_ADMINS;
  const registrarsStopped = counts.registrar < MINIMUM_FOR_TWO_PERSON;
  const registrarsLow = !registrarsStopped && counts.registrar < RECOMMENDED_REGISTRARS;
  return (
    <Section title={t("issuer.staff.health.title")} id="staff-health-title" lead={t("issuer.staff.health.lead")}>
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <Panel flush>
          <DetailList>
            <DetailRow label={t("issuer.staff.health.admins")}>
              <span className={cn("tabular-nums", counts.admin < RECOMMENDED_ADMINS && "font-bold")}>{value(counts.admin, RECOMMENDED_ADMINS)}</span>
            </DetailRow>
            <DetailRow label={t("issuer.staff.health.registrars")}>
              <span className={cn("tabular-nums", counts.registrar < RECOMMENDED_REGISTRARS && "font-bold")}>{value(counts.registrar, RECOMMENDED_REGISTRARS)}</span>
            </DetailRow>
            <DetailRow label={t("issuer.staff.health.officers")}><span className="tabular-nums">{value(counts.officer)}</span></DetailRow>
          </DetailList>
        </Panel>
        {(adminsStopped || adminsLow || registrarsStopped || registrarsLow) && (
          <div className="flex min-w-0 flex-col gap-3">
            {adminsStopped && (
              <Notice tone="danger" title={t("issuer.staff.health.adminsStoppedTitle")}>
                <p>{t("issuer.staff.health.adminsStoppedText")}</p>
                <dl className="mt-2 flex flex-col gap-2">
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-sm font-bold text-ink">{t("issuer.staff.health.enableCommand")}</dt>
                    <dd><code className="hash text-ink" translate="no">npm run staff:enable -- &lt;username&gt;</code></dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-sm font-bold text-ink">{t("issuer.staff.health.resetCommand")}</dt>
                    <dd><code className="hash text-ink" translate="no">npm run staff:reset -- &lt;username&gt;</code></dd>
                  </div>
                </dl>
              </Notice>
            )}
            {adminsLow && (
              <Notice tone="caution" title={counts.admin === 1 ? t("issuer.staff.health.adminsLowTitleOne") : t("issuer.staff.health.adminsLowTitle", { n: counts.admin })}>
                <p>{t("issuer.staff.health.adminsLowText")}</p>
              </Notice>
            )}
            {registrarsStopped && (
              <Notice tone="danger" title={t("issuer.staff.health.registrarsStoppedTitle")}>
                <p>{t("issuer.staff.health.registrarsStoppedText")}</p>
              </Notice>
            )}
            {registrarsLow && (
              <Notice tone="caution" title={counts.registrar === 1 ? t("issuer.staff.health.registrarsLowTitleOne") : t("issuer.staff.health.registrarsLowTitle", { n: counts.registrar })}>
                <p>{t("issuer.staff.health.registrarsLowText")}</p>
              </Notice>
            )}
          </div>
        )}
      </div>
    </Section>
  );
}

/**
 * The account changes waiting for a second administrator, oldest first. Each says what it is, who
 * proposed it and when, when it expires, and what the reader can do: the proposer may cancel it,
 * the account concerned may reject it, anyone else may approve or reject it.
 */
function WaitingList({ actions, onApproved, onClosed, onFailed }: {
  actions: StaffActionDto[];
  onApproved: (result: Awaited<ReturnType<typeof approveStaffAction>>) => Promise<void>;
  onClosed: (how: "reject" | "cancel") => Promise<void>;
  onFailed: (code: OfficeErrorCode) => Promise<void>;
}) {
  const { t, dateTime } = useI18n();
  const uid = useId();
  const { account: me } = useOffice();
  // The local test setting DEV_NO_AUTHENTICATOR: the server asks no code, so the dialog shows none.
  const noCode = me.authenticatorOff === true;
  const [decision, setDecision] = useState<Decision | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [codeProblem, setCodeProblem] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  // A decision moves focus itself, to the notice that says how it went.
  const dialogFocus = useConfirmedFocus();

  function open(action: StaffActionDto, step: Decision["step"]) {
    if (busyId) return;
    setCode("");
    setCodeProblem(null);
    setDecision({ action, step });
  }

  async function approve(event: React.FormEvent) {
    event.preventDefault();
    if (!decision || approving) return;
    const digits = noCode ? "" : code.replace(/\s/g, "");
    if (!noCode && !/^\d{6}$/.test(digits)) {
      setCodeProblem(t("issuer.code.empty"));
      codeRef.current?.focus();
      return;
    }
    setApproving(true);
    const { action } = decision;
    try {
      const result = await approveStaffAction(action.id, digits);
      dialogFocus.confirmed();
      setDecision(null);
      setCode("");
      await onApproved(result);
    } catch (err) {
      const failed = officeErrorCode(err);
      setCode("");
      if (failed === "invalid_code" || failed === "code_used") {
        // Stay in the dialog: only the code was wrong.
        setCodeProblem(officeErrorText(t, failed));
        requestAnimationFrame(() => codeRef.current?.focus());
      } else {
        dialogFocus.confirmed();
        setDecision(null);
        await onFailed(failed);
      }
    }
    setApproving(false);
  }

  async function close(action: StaffActionDto, how: "reject" | "cancel") {
    dialogFocus.confirmed();
    setDecision(null);
    setBusyId(action.id);
    try {
      await (how === "reject" ? rejectStaffAction(action.id) : cancelStaffAction(action.id));
      await onClosed(how);
    } catch (err) {
      await onFailed(officeErrorCode(err));
    }
    setBusyId(null);
  }

  const current = decision?.action;
  const passwordComes = current && (current.kind === "create" || current.kind === "reset_password");

  return (
    <Section title={t("issuer.staff.waiting.title")} id="staff-waiting-title" lead={t("issuer.staff.waiting.lead")}>
      {actions.length === 0 ? (
        <p className="text-ink-2">{t("issuer.staff.waiting.empty")}</p>
      ) : (
        <Panel flush>
          <ul role="list" aria-label={t("issuer.staff.waiting.listLabel")} className="divide-y divide-line">
            {actions.map((a) => {
              const mine = a.proposedBy.username === me.username;
              const aboutMe = a.target.username === me.username;
              const busy = busyId === a.id;
              return (
                <li key={a.id} className="flex flex-col gap-4 px-4 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6 sm:px-6">
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <Tag tone="caution" icon={GlyphWarning} variant="inline">{t(`issuer.staff.kind.${a.kind}`)}</Tag>
                    </span>
                    <p className="font-bold text-ink [overflow-wrap:anywhere]">{actionSentence(t, a)}</p>
                    <p className="text-sm text-ink-2">
                      {withPeople(t("issuer.staff.waiting.proposed", { date: dateTime(a.proposedAt) }), { name: a.proposedBy })}
                      {" · "}
                      {t("issuer.staff.waiting.expires", { date: dateTime(a.expiresAt) })}
                    </p>
                    <p className="max-w-[68ch] text-sm text-ink-2">
                      {mine ? t("issuer.staff.waiting.yours") : aboutMe ? t(a.kind === "disable" ? "issuer.staff.waiting.aboutYouDisable" : "issuer.staff.waiting.aboutYou") : t("issuer.staff.waiting.yoursCan")}
                    </p>
                    {(a.kind === "create" || a.kind === "reset_password") && (mine || !aboutMe) && (
                      <p className="max-w-[68ch] text-sm text-ink-2">{mine ? t("issuer.staff.waiting.partMine") : t("issuer.staff.waiting.partOther")}</p>
                    )}
                    {(mine || aboutMe) && a.approvers === 0 && (
                      <p className="max-w-[68ch] text-sm font-bold text-caution-ink">{t("issuer.staff.waiting.nobody")}</p>
                    )}
                  </div>
                  <div role="group" aria-label={t("issuer.staff.actionsFor", { username: a.target.username })} className="flex shrink-0 flex-wrap items-center gap-2">
                    {mine ? (
                      <Button variant="secondary" className="max-sm:h-11" aria-busy={busy || undefined} aria-disabled={busy || undefined} aria-label={t("issuer.staff.rowActionFor", { action: t("issuer.staff.waiting.cancel"), username: a.target.username })} onClick={() => open(a, "cancel")}>
                        {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                        {t("issuer.staff.waiting.cancel")}
                      </Button>
                    ) : (
                      <>
                        {!aboutMe && (
                          <Button variant="secondary" className="max-sm:h-11" aria-disabled={busy || undefined} aria-label={t("issuer.staff.rowActionFor", { action: t("issuer.staff.waiting.approve"), username: a.target.username })} onClick={() => open(a, "approve")}>
                            {t("issuer.staff.waiting.approve")}
                          </Button>
                        )}
                        {!(aboutMe && a.kind === "disable") && (
                          <Button variant={aboutMe ? "secondary" : "ghost"} className="max-sm:h-11" aria-busy={busy || undefined} aria-disabled={busy || undefined} aria-label={t("issuer.staff.rowActionFor", { action: t("issuer.staff.waiting.reject"), username: a.target.username })} onClick={() => open(a, "reject")}>
                            {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                            {t("issuer.staff.waiting.reject")}
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Panel>
      )}

      <AlertDialog open={decision !== null} onOpenChange={(isOpen) => { if (!isOpen && !approving) setDecision(null); }}>
        <AlertDialogContent initialFocus={decision?.step === "approve" && !noCode ? codeRef : keepRef} finalFocus={dialogFocus.finalFocus} className={cn(DIALOG, "border-brand")}>
          {decision && current && decision.step === "approve" ? (
            <form onSubmit={approve} noValidate className="flex flex-col gap-6">
              <AlertDialogHeader className="place-items-start gap-2 text-left">
                <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">{t("issuer.staff.waiting.approveTitle")}</AlertDialogTitle>
                <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
                  <p className="font-semibold text-ink [overflow-wrap:anywhere]">{actionSentence(t, current)}</p>
                  <p>{withPeople(t("issuer.staff.waiting.proposed", { date: dateTime(current.proposedAt) }), { name: current.proposedBy })}</p>
                  <p>{t(noCode ? "issuer.staff.waiting.approveTextNoCode" : "issuer.staff.waiting.approveText")}</p>
                  {noCode && <p className="font-semibold text-caution-ink">{t("issuer.testSwitch.approveNoCode")}</p>}
                  {passwordComes && <p>{withPeople(t("issuer.staff.waiting.approvePassword", { target: current.target.displayName }), { name: current.proposedBy })}</p>}
                  {current.kind === "disable" && <p className="font-semibold text-danger-ink">{t("issuer.staff.waiting.approveDisable", { target: current.target.displayName })}</p>}
                </AlertDialogDescription>
              </AlertDialogHeader>
              {!noCode && (
                <FormField id={`${uid}-code`} label={t("issuer.staff.waiting.approveCode")} error={codeProblem ?? undefined}>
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
              <AlertDialogFooter className={DIALOG_FOOTER}>
                <AlertDialogCancel ref={keepRef} variant="secondary" disabled={approving}>{t("issuer.staff.waiting.keep")}</AlertDialogCancel>
                <Button type="submit" aria-busy={approving || undefined} aria-disabled={approving || undefined}>
                  {approving && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                  {t("issuer.staff.waiting.approveSubmit")}
                </Button>
              </AlertDialogFooter>
            </form>
          ) : decision && current && (
            <>
              <AlertDialogHeader className="place-items-start gap-2 text-left">
                <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
                  {t(decision.step === "reject" ? "issuer.staff.waiting.rejectTitle" : "issuer.staff.waiting.cancelTitle")}
                </AlertDialogTitle>
                <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
                  <p className="font-semibold text-ink [overflow-wrap:anywhere]">{actionSentence(t, current)}</p>
                  <p>{t(decision.step === "reject" ? "issuer.staff.waiting.rejectText" : "issuer.staff.waiting.cancelText")}</p>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className={DIALOG_FOOTER}>
                <AlertDialogCancel ref={keepRef} variant="secondary">{t("issuer.staff.waiting.keep")}</AlertDialogCancel>
                <Button variant="default" onClick={() => void close(current, decision.step === "reject" ? "reject" : "cancel")}>
                  {t(decision.step === "reject" ? "issuer.staff.waiting.rejectConfirm" : "issuer.staff.waiting.cancelConfirm")}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}

function StaffRow({ account: a, self, waiting, busy, onAction }: {
  account: StaffAccountDto;
  self: boolean;
  /** The account change waiting for this account, if any: nothing more can be proposed for it. */
  waiting: StaffActionDto | null;
  busy: boolean;
  onAction: (action: RowAction) => void;
}) {
  const { t, dateTime } = useI18n();
  const state = a.disabled ? t("issuer.staff.stateDisabled")
    : a.lockedUntil ? t("issuer.staff.stateLocked", { time: dateTime(a.lockedUntil) })
      : a.mustChangePassword ? t("issuer.staff.stateInitial") : t("issuer.staff.stateActive");
  // Disable stays in view (immediate for an officer or registrar); Enable too, as it is the only thing a
  // disabled account needs. An administrator's disable is a proposal: not while another request waits for it.
  const main: RowAction | null = self ? null : a.disabled ? (waiting ? null : "enable") : waiting && a.role === "admin" ? null : "disable";
  const more: RowAction[] = self || waiting ? [] : ["reset_password", ...(a.totpEnrolled ? ["reset_totp" as const] : []), "role"];
  return (
    <tr className="border-b border-line last:border-0">
      <td className={TD}>
        <span className="block font-bold">{a.displayName}{self && <span className="font-normal text-ink-2"> ({t("issuer.staff.you")})</span>}</span>
        <span className="hash block text-sm text-ink-2" translate="no">{a.username}</span>
      </td>
      <td className={TD}>{t(`issuer.role.${a.role}`)}</td>
      <td className={TD}>
        <span className={cn("block", (a.disabled || a.lockedUntil) && "font-bold text-danger-ink")}>{state}</span>
        {waiting && <Tag tone="caution" icon={GlyphWarning} variant="inline" className="mt-1 whitespace-normal">{t(`issuer.staff.waitingTag.${waiting.kind}`)}</Tag>}
      </td>
      <td className={TD}>{a.totpEnrolled ? t("issuer.staff.totpOn") : t("issuer.staff.totpOff")}</td>
      <td className={TD}>
        {(main || more.length > 0) && (
          <div role="group" aria-label={t("issuer.staff.actionsFor", { username: a.username })} className="flex flex-wrap items-center gap-2">
            {main && (
              <Button variant={main === "enable" ? "secondary" : "ghost"} size="sm" className="max-sm:h-11" aria-busy={busy || undefined} aria-disabled={busy || undefined} aria-label={t("issuer.staff.rowActionFor", { action: t(`issuer.staff.${ROW_LABEL[main]}`), username: a.username })} onClick={() => !busy && onAction(main)}>
                {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                {t(`issuer.staff.${ROW_LABEL[main]}`)}
              </Button>
            )}
            {more.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={(
                    <Button variant="ghost" size="sm" className="max-sm:h-11" aria-label={t("issuer.staff.moreFor", { username: a.username })} disabled={busy}>
                      {t("issuer.staff.more")}
                      <ChevronDown data-icon="inline-end" strokeWidth={1.75} aria-hidden="true" />
                    </Button>
                  )}
                />
                <DropdownMenuContent align="end" className="w-60 rounded-sm bg-surface p-1 text-ink shadow-lg ring-1 ring-line-strong">
                  <DropdownMenuGroup>
                    {more.map((action) => (
                      <DropdownMenuItem key={action} onClick={() => onAction(action)} className="min-h-11 rounded-xs px-3 text-base text-brand">
                        {t(`issuer.staff.${ROW_LABEL[action]}`)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </td>
    </tr>
  );
}

/**
 * The confirmation of a row action. Disabling an officer or registrar happens at once (danger, with a
 * warning when it leaves too few registrars); everything else, disabling an administrator included,
 * is sent for a second administrator. An administrator cannot be disabled here while only two are
 * enabled: the dialog says so and names the operator's command.
 */
function RowDialog({ confirm, counts, onClose, onConfirm }: {
  confirm: { account: StaffAccountDto; action: RowAction } | null;
  counts: { admin: number; registrar: number } | null;
  onClose: () => void;
  onConfirm: (account: StaffAccountDto, action: RowAction, role?: StaffRole) => void;
}) {
  const { t } = useI18n();
  const uid = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  // Confirming moves focus itself, to the notice that says how it went.
  const dialogFocus = useConfirmedFocus();
  const [role, setRole] = useState("");
  const [roleMissing, setRoleMissing] = useState(false);
  const [shown, setShown] = useState(confirm);
  // A new confirmation starts with no role chosen.
  if (confirm !== shown) {
    setShown(confirm);
    setRole("");
    setRoleMissing(false);
  }
  const a = confirm?.account;
  const action = confirm?.action;
  const roles = useMemo(
    () => (a ? STAFF_ROLES.filter((r) => r !== a.role).map((r) => ({ value: r, label: t(`issuer.role.${r}`) })) : []),
    [a, t],
  );
  const picked = STAFF_ROLES.find((r) => r === role && r !== a?.role);
  const disabling = Boolean(a && counts && action === "disable" && !a.disabled);
  // The server refuses it (below_minimum): only the operator's script can disable this administrator.
  const adminBlocked = disabling && a!.role === "admin" && counts!.admin - 1 < MINIMUM_FOR_TWO_PERSON;
  // An administrator is disabled by two: this only sends the request.
  const byTwo = action !== "disable" || (disabling && a!.role === "admin");
  const now = action === "disable" && !byTwo;
  const low = disabling && a!.role === "registrar" && counts!.registrar - 1 < MINIMUM_FOR_TWO_PERSON ? t("issuer.staff.confirm.disableLowRegistrar") : null;
  const key = action ? ({ disable: byTwo ? "disableAdmin" : "disable", enable: "enable", reset_password: "resetPassword", reset_totp: "resetTotp", role: "role" } as const)[action] : null;

  function send(event: React.FormEvent) {
    event.preventDefault();
    if (!a || !action) return;
    if (action === "role" && !picked) {
      setRoleMissing(true);
      document.getElementById(`${uid}-role`)?.focus();
      return;
    }
    dialogFocus.confirmed();
    onConfirm(a, action, picked);
  }

  return (
    <AlertDialog open={confirm !== null} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <AlertDialogContent initialFocus={keepRef} finalFocus={dialogFocus.finalFocus} className={cn(DIALOG, adminBlocked ? "border-caution-border" : now ? "border-danger" : "border-brand")}>
        {a && adminBlocked && (
          <>
            <AlertDialogHeader className="place-items-start gap-2 text-left">
              <AlertDialogTitle className="text-lg leading-6 font-bold text-ink [overflow-wrap:anywhere]">
                {richText(t("issuer.staff.confirm.disableAdminBlockedTitle"), { username: a.username })}
              </AlertDialogTitle>
              <AlertDialogDescription render={<div />} className="flex flex-col gap-3 text-base text-ink-2">
                <p>{t("issuer.staff.confirm.disableAdminBlockedText")}</p>
                <DisableCommand username={a.username} />
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className={DIALOG_FOOTER}>
              <AlertDialogCancel ref={keepRef} variant="secondary">{t("common.action.close")}</AlertDialogCancel>
            </AlertDialogFooter>
          </>
        )}
        {a && action && key && !adminBlocked && (
          <form onSubmit={send} noValidate className="flex flex-col gap-6">
            <AlertDialogHeader className="place-items-start gap-2 text-left">
              <AlertDialogTitle className="text-lg leading-6 font-bold text-ink [overflow-wrap:anywhere]">
                {t(`issuer.staff.confirm.${key === "disableAdmin" ? "disable" : key}Title`, { username: a.username })}
              </AlertDialogTitle>
              <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
                <p>{t(`issuer.staff.confirm.${key}Text`, { name: a.displayName, role: t(`issuer.role.${a.role}`) })}</p>
                {byTwo && <p className="font-semibold text-ink">{t("issuer.staff.confirm.twoPerson")}</p>}
                {low && <p className="font-semibold text-danger-ink">{low}</p>}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {action === "role" && (
              <FormField id={`${uid}-role`} label={t("issuer.staff.confirm.roleLabel")} error={roleMissing && !picked ? t("issuer.staff.confirm.roleError") : undefined}
                hint={picked ? t(`issuer.roleHint.${picked}`) : undefined}>
                <ChoiceSelect id={`${uid}-role`} value={role} onChange={(v) => { setRole(v); setRoleMissing(false); }} options={roles}
                  placeholder={t("issuer.staff.confirm.rolePlaceholder")} invalid={roleMissing && !picked}
                  describedBy={describedBy(`${uid}-role`, Boolean(picked), roleMissing && !picked)} />
              </FormField>
            )}
            <AlertDialogFooter className={DIALOG_FOOTER}>
              <AlertDialogCancel ref={keepRef} variant="secondary">{t("common.action.cancel")}</AlertDialogCancel>
              <Button type="submit" variant={now ? "destructive" : "default"}>
                {now ? t("issuer.staff.disable") : t("issuer.staff.sendForApproval")}
              </Button>
            </AlertDialogFooter>
          </form>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The operator's command that disables an account on the server, with a copy button. */
function DisableCommand({ username }: { username: string }) {
  const { t } = useI18n();
  const command = `npm run staff:disable -- ${username}`;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-sm font-bold text-ink">{t("issuer.staff.confirm.disableCommand")}</span>
      <span className="flex min-w-0 items-start gap-1 rounded-md border border-line-strong bg-surface py-1 pr-1 pl-3">
        <code className="hash min-w-0 flex-1 py-1 break-all text-ink" translate="no">{command}</code>
        <CopyButton value={command} what={t("issuer.staff.confirm.disableCommand")} />
      </span>
    </div>
  );
}

/** A disable the server refused for a reason the reader can act on: too few administrators, or own credentials too new. */
function DisableRefused({ account, code }: { account: StaffAccountDto; code: "below_minimum" | "credentials_recent" }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => focusWhenFree(() => ref.current), []);
  const admin = code === "below_minimum" && account.role === "admin";
  return (
    <div ref={ref} tabIndex={-1} className="outline-none">
      <Notice tone="danger" role="alert" title={richText(t("issuer.staff.disableRefused.title"), { username: account.username })}>
        <div className="flex flex-col gap-3">
          <p>
            {admin ? t("issuer.staff.disableRefused.belowMinimum")
              : code === "credentials_recent" ? t("issuer.staff.disableRefused.credentialsRecent") : officeErrorText(t, code)}
          </p>
          {admin && <DisableCommand username={account.username} />}
        </div>
      </Notice>
    </div>
  );
}

/**
 * One part of an initial password, shown once to the administrator who received it. On arrival the
 * notice's TITLE takes focus (so the part itself is not read aloud); it closes only after the
 * administrator confirms the part was handed over, since it cannot be shown again.
 */
function PasswordPartNotice({ issued, onDone }: { issued: Issued; onDone: () => void }) {
  const { t } = useI18n();
  const titleRef = useRef<HTMLSpanElement>(null);
  const notYetRef = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  useEffect(() => focusWhenFree(() => titleRef.current), []);
  // "Yes, close" removes this notice and the button that opened the dialog: focus goes to the page's heading.
  const closeFocus = useConfirmedFocus();
  const n = issued.part;
  const label = t("issuer.staff.part.label", { n });
  return (
    <>
      <Notice
        tone="caution"
        title={<span ref={titleRef} tabIndex={-1} className="outline-none">{richText(t(`issuer.staff.part.title${n}`), { username: issued.username })}</span>}
        actions={<Button variant="secondary" size="sm" className="max-sm:h-11" onClick={() => setAsking(true)}>{t("issuer.staff.part.done")}</Button>}
      >
        <p>{n === 1 ? t("issuer.staff.part.text1", { name: issued.name }) : t("issuer.staff.part.text2", { name: issued.name, proposer: issued.proposer })}</p>
        <div className="mt-3 flex flex-col gap-1">
          <span className="text-sm font-bold text-ink">{label}</span>
          <MonoValue value={issued.value} what={label} className="[&_.hash]:text-lg [&_.hash]:text-ink" />
        </div>
      </Notice>
      <AlertDialog open={asking} onOpenChange={(isOpen) => { if (!isOpen) setAsking(false); }}>
        <AlertDialogContent initialFocus={notYetRef} finalFocus={() => (closeFocus.finalFocus() ? true : pageHeading() ?? true)} className={cn(DIALOG, "border-caution-border")}>
          <AlertDialogHeader className="place-items-start gap-2 text-left">
            <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">{t("issuer.staff.part.confirmTitle", { n })}</AlertDialogTitle>
            <AlertDialogDescription className="text-base text-ink-2 [overflow-wrap:anywhere]">
              {richText(t("issuer.staff.part.confirmText", { n }), { username: issued.username })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={DIALOG_FOOTER}>
            <AlertDialogCancel ref={notYetRef} variant="secondary">{t("issuer.staff.part.notYet")}</AlertDialogCancel>
            <AlertDialogAction variant="default" onClick={() => { closeFocus.confirmed(); setAsking(false); onDone(); }}>{t("issuer.staff.part.yesClose")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Propose a new account. It exists only once another administrator approves it. */
function CreateAccount({ onSent }: { onSent: (result: StaffProposed) => void | Promise<void> }) {
  const { t } = useI18n();
  const uid = useId();
  const { chamber } = useOffice();
  const prefix = `${chamber}.`;
  const [username, setUsername] = useState(prefix);
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [problems, setProblems] = useState<Set<"username" | "name" | "role">>(new Set());
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const [busy, setBusy] = useState(false);
  const roles = useMemo(() => STAFF_ROLES.map((r) => ({ value: r, label: t(`issuer.role.${r}`) })), [t]);
  const pickedRole = STAFF_ROLES.find((r) => r === role) as StaffRole | undefined;
  const usernameOk = new RegExp(`^${chamber}\\.[a-z0-9][a-z0-9._-]{0,35}$`).test(username.trim().toLowerCase()) && username.trim().length >= 3;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFailure(null);
    // In the form's visual order (name, role, username), so focus goes to the first field that needs correcting.
    const bad = new Set<"username" | "name" | "role">();
    if (!name.trim()) bad.add("name");
    if (!pickedRole) bad.add("role");
    if (!usernameOk) bad.add("username");
    setProblems(bad);
    if (bad.size) {
      document.getElementById(`${uid}-${[...bad][0]}`)?.focus();
      return;
    }
    setBusy(true);
    try {
      const result = await proposeStaff({ username: username.trim().toLowerCase(), displayName: name.trim(), role: pickedRole! });
      setUsername(prefix);
      setName("");
      setRole("");
      await onSent(result);
    } catch (err) {
      const code = officeErrorCode(err);
      if (code === "username_taken" || code === "invalid_input") {
        setProblems(new Set(["username"]));
        if (code === "username_taken") setFailure(code);
        document.getElementById(`${uid}-username`)?.focus();
      } else setFailure(code);
    }
    setBusy(false);
  }

  const has = (f: "username" | "name" | "role") => problems.has(f);
  return (
    <Section title={t("issuer.staff.createTitle")} id={`${uid}-title`} lead={t("issuer.staff.createLead")}>
      <form onSubmit={submit} noValidate className="card-civic flex max-w-3xl flex-col gap-6 p-4 sm:p-6">
        {failure && <ErrorNotice title={t("issuer.actions.errorTitle")} code={failure} focusOnMount />}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          <FormField id={`${uid}-name`} label={t("issuer.staff.displayNameLabel")} error={has("name") ? t("issuer.staff.displayNameError") : undefined}>
            <Input id={`${uid}-name`} value={name} maxLength={80} autoComplete="off" onChange={(e) => setName(e.target.value)}
              aria-invalid={has("name") || undefined} aria-describedby={describedBy(`${uid}-name`, false, has("name"))} className="max-sm:h-11" />
          </FormField>
          <FormField id={`${uid}-role`} label={t("issuer.staff.roleLabel")} error={has("role") ? t("issuer.staff.roleError") : undefined}
            hint={pickedRole ? t(`issuer.roleHint.${pickedRole}`) : undefined}>
            <ChoiceSelect id={`${uid}-role`} value={role} onChange={setRole} options={roles} placeholder={t("issuer.staff.rolePlaceholder")}
              invalid={has("role")} describedBy={describedBy(`${uid}-role`, Boolean(pickedRole), has("role"))} />
          </FormField>
          <FormField id={`${uid}-username`} label={t("issuer.staff.usernameLabel")}
            hint={t("issuer.staff.usernameHint", { prefix, example: `${prefix}arta.krasniqi` })}
            error={has("username") ? t("issuer.staff.usernameError", { prefix }) : undefined}>
            <Input id={`${uid}-username`} value={username} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={40}
              onChange={(e) => setUsername(e.target.value)} translate="no"
              aria-invalid={has("username") || undefined} aria-describedby={describedBy(`${uid}-username`, true, has("username"))} className="hash max-sm:h-11" />
          </FormField>
        </div>
        <div>
          <Button type="submit" aria-busy={busy || undefined} className="max-sm:h-11">
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
            {busy ? t("issuer.staff.creating") : t("issuer.staff.createSubmit")}
          </Button>
        </div>
      </form>
    </Section>
  );
}

/** One audit entry as a sentence: who did what to whom. */
function activityLine(t: Translate, e: AuditEntryDto): React.ReactNode {
  const d = e.details;
  const str = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : undefined);
  const roleName = (r: string | undefined) => (r === "officer" || r === "registrar" || r === "admin" ? t(`issuer.role.${r}`) : r);
  const actorIsScript = !e.username || e.username === "system" || e.username === "staff-script";
  const mono: Record<string, string> = { username: str("targetUsername") ?? "" };
  if (!actorIsScript) mono.actor = e.username!;
  const actor = actorIsScript ? t("issuer.audit.system") : undefined;

  const verb = e.action.startsWith("staff.") ? e.action.slice(6) : "";
  const kind = (["create", "role", "enable", "reset_password", "reset_totp", "disable"].includes(verb) ? verb : str("kind")) as StaffActionKind | undefined;
  const what = (() => {
    const role = roleName(str("role"));
    const from = roleName(str("fromRole"));
    switch (kind) {
      case "create": return role ? t("issuer.staff.activity.what.create", { role }) : t("issuer.staff.activity.what.createPlain");
      case "role": return role && from ? t("issuer.staff.activity.what.role", { from, to: role }) : t("issuer.staff.activity.what.rolePlain");
      case "enable": case "reset_password": case "reset_totp": case "disable": return t(`issuer.staff.activity.what.${kind}`);
      default: return t("issuer.staff.activity.what.unknown");
    }
  })();
  const vars = { ...(actor ? { actor } : {}), what };

  let text: string;
  if (verb === "propose") text = t("issuer.staff.activity.proposed", vars);
  // An officer or registrar disabled at once, or any account by the operator's script; an administrator disabled by two names its proposer.
  else if (verb === "disable" && !str("proposedBy")) text = t("issuer.staff.activity.disabled", vars);
  else if (verb === "reject") text = t("issuer.staff.activity.rejected", vars);
  else if (verb === "cancel") text = t("issuer.staff.activity.cancelled", vars);
  else if (verb === "expire") text = t("issuer.staff.activity.expired", vars);
  else if (kind && verb === kind) {
    const proposer = str("proposedBy");
    if (proposer) {
      mono.proposer = proposer;
      text = t("issuer.staff.activity.approved", vars);
    } else {
      mono.via = str("via") ?? "";
      text = t("issuer.staff.activity.script", vars);
    }
  } else {
    const key = `issuer.audit.action.${e.action}` as Parameters<Translate>[0];
    const label = t(key);
    text = t("issuer.staff.activity.other", { ...vars, action: label === key ? e.action : label });
  }
  return richText(text, mono);
}

/** The chamber's account changes of the last 7 days (successes only: the server lists nothing else). Secondary: a failure here leaves the page working. */
function RecentChanges({ refreshKey }: { refreshKey: number }) {
  const { t, dateTime } = useI18n();
  const [load, setLoad] = useState<{ state: "loading" } | { state: "failed"; error: OfficeErrorCode } | { state: "ready"; entries: AuditEntryDto[] }>({ state: "loading" });
  const read = useCallback(async () => {
    try {
      const entries = await getStaffActivity();
      setLoad({ state: "ready", entries: [...entries].sort((a, b) => b.at.localeCompare(a.at)) });
    } catch (err) {
      setLoad((current) => (current.state === "ready" ? current : { state: "failed", error: officeErrorCode(err) }));
    }
  }, []);
  useEffect(() => {
    // Read on entering the page and after each change.
    void read();
  }, [read, refreshKey]);
  // Failed because the session had ended: read again once the same account is back.
  const failedWith = load.state === "failed" ? load.error : null;
  useRetryWhenResumed(failedWith, () => { setLoad({ state: "loading" }); void read(); });

  return (
    <Section title={t("issuer.staff.activity.title")} id="staff-activity-title" lead={t("issuer.staff.activity.lead")}>
      {load.state === "loading" && (
        <div aria-busy="true"><p role="status" className="sr-only">{t("issuer.staff.activity.loading")}</p><Skeleton className="h-24 w-full rounded-xs" /></div>
      )}
      {load.state === "failed" && (
        <Notice tone="neutral" className="max-w-[68ch]"
          actions={<Button variant="secondary" size="sm" className="max-sm:h-11" onClick={() => { setLoad({ state: "loading" }); void read(); }}>{t("common.action.retry")}</Button>}>
          <p>{t("issuer.staff.activity.loadFailed")}</p>
        </Notice>
      )}
      {load.state === "ready" && load.entries.length === 0 && <p className="text-ink-2">{t("issuer.staff.activity.empty")}</p>}
      {load.state === "ready" && load.entries.length > 0 && (
        <Panel flush>
          <ul role="list" aria-label={t("issuer.staff.activity.listLabel")} className="divide-y divide-line">
            {load.entries.map((e) => (
              <li key={e.id} className="flex flex-col gap-0.5 px-4 py-3 sm:px-6">
                <span className="max-w-[68ch] [overflow-wrap:anywhere]">{activityLine(t, e)}</span>
                <span className="text-sm text-ink-2">{dateTime(e.at)}</span>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </Section>
  );
}
