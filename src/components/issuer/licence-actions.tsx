"use client";

/**
 * The changes the office may record on a licence, limited to what its status allows. Choosing one
 * opens a short form in place; recording it adds a version to the same record, and the anchoring
 * steps appear where the form was. A correction and a revocation are not recorded here: they are
 * PROPOSED, and a registrar other than the proposer approves them on the pending card. While a
 * correction waits, a registrar may still propose a revocation: it replaces the correction, which
 * the server rejects.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Notice, SectionCard } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n";
import type { AnchoredLicence, OfficeErrorCode, LicenceSummary } from "@/lib/api-types";
import { officeErrorCode, proposeAction, recordEvent } from "@/lib/client/api";
import {
  ISSUERS, SPECIALTIES, allowedEvents, holderNameSchema, professionsOf, requiresSpecialty, todayDate, type EventInput,
} from "@/lib/licence/types";
import { cn } from "@/lib/utils";
import { AnchorResult, AnchorSteps, hasSteps, useAnchorRun } from "./anchor-steps";
import { ChoiceSelect } from "./choice-select";
import { useHoldChamber, useOffice } from "./chamber";
import { addYears, isProfessionOf, isSpecialty, validUntilFrom } from "./licence-helpers";
import { ErrorNotice, FieldError, FormField, describedBy, focusWhenFree, reveal, useConfirmedFocus } from "./parts";

type ActionType = EventInput["type"];

const SUSPEND_REASONS = ["disciplinary_decision", "administrative", "holder_request"] as const;
const REVOKE_REASONS = ["disciplinary_decision", "administrative", "holder_request", "issued_in_error"] as const;

interface Problem {
  field: "validUntil" | "holderName" | "specialty" | "reason" | "form";
  message: MessageKey;
  vars?: Record<string, string>;
}

export function LicenceActions({ licence, onRecorded, pendingOpen, correctionWaiting = false, onProposed }: {
  licence: LicenceSummary;
  onRecorded: (recorded: AnchoredLicence) => void | Promise<void>;
  /** A revocation, withdrawal or correction waits for a second person: nothing else can be proposed. */
  pendingOpen: boolean;
  /** What waits is a correction not yet being written: a revocation may still be proposed and replaces it. */
  correctionWaiting?: boolean;
  /** Called once a revocation or correction is proposed (nothing written yet): the page shows the pending card. */
  onProposed: () => void | Promise<void>;
}) {
  const { t, date, dateTime, locale } = useI18n();
  const uid = useId();
  const data = licence.data;
  // Only the chamber's own professions; the doctors' chamber can also correct a specialty.
  const issuer = licence.issuer;
  const hasSpecialty = ISSUERS[issuer].specialties.length > 0;
  const { may } = useOffice();
  // What this role may do: officers renew and reinstate and propose a correction; registrars also
  // suspend and propose a revocation. A proposal is recorded only when a registrar other than the
  // proposer approves it, and only one may wait at a time.
  const permitted = allowedEvents(data.status).filter((type) =>
    type === "suspended" ? may("licences.suspend")
      : type === "revoked" ? may("pending.propose")
        : type === "amended" ? may("pending.correct")
          : may("licences.change"));
  const isProposal = (type: ActionType) => type === "revoked" || type === "amended";
  const supersedes = (type: ActionType) => type === "revoked" && pendingOpen && correctionWaiting;
  const allowed = permitted.filter((type) => !(pendingOpen && isProposal(type)) || supersedes(type));
  const heldByPending = pendingOpen && permitted.some(isProposal);
  // A registrar is told that a revocation is still possible and would replace the waiting correction.
  const pendingNote = correctionWaiting && permitted.includes("revoked") ? t("issuer.pending.supersede.note") : t("issuer.actions.pendingNote");
  const [active, setActive] = useState<ActionType | null>(null);
  const [recorded, setRecorded] = useState<AnchoredLicence | null>(null);
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [sending, setSending] = useState(false);
  const { run, execute, reset } = useAnchorRun();
  const busy = run.status === "running";
  useHoldChamber(busy);

  const [validUntil, setValidUntil] = useState("");
  const [holderName, setHolderName] = useState("");
  const [profession, setProfession] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [reason, setReason] = useState("");

  const panelHeading = useRef<HTMLHeadingElement>(null);
  const panelBox = useRef<HTMLDivElement>(null);
  const stepsHeading = useRef<HTMLHeadingElement>(null);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const firstControl = useRef<HTMLInputElement>(null);
  const cancelRevoke = useRef<HTMLButtonElement>(null);
  // Confirming the revocation moves focus itself (the pending card that replaces the form, or the error).
  const revokeFocus = useConfirmedFocus();
  const triggers = useRef<Partial<Record<ActionType, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (active) panelHeading.current?.focus();
  }, [active]);
  useEffect(() => {
    if (recorded) doneHeading.current?.focus();
  }, [recorded]);

  const professions = useMemo(() => professionsOf(issuer).map((p) => ({ value: p, label: t(`common.profession.${p}`) })), [issuer, t]);
  const specialties = useMemo(
    () => SPECIALTIES.map((s) => ({ value: s, label: t(`common.specialty.${s}`) })).sort((a, b) => a.label.localeCompare(b.label, locale)),
    [locale, t],
  );
  const reasons = useMemo(
    () => (active === "revoked" ? REVOKE_REASONS : SUSPEND_REASONS).map((r) => ({ value: r as string, label: t(`common.eventReason.${r}`) })),
    [active, t],
  );

  function choose(type: ActionType) {
    if (busy) return;
    reset();
    setRecorded(null);
    setFailure(null);
    setProblem(null);
    setReason("");
    setHolderName(data.holderName);
    setProfession(data.profession);
    setSpecialty(data.specialty ?? "");
    const today = todayDate();
    setValidUntil(data.validUntil >= today ? addYears(data.validUntil, 5) : validUntilFrom(today));
    setActive(type);
  }

  function close() {
    if (busy) return;
    const was = active;
    setActive(null);
    setRecorded(null);
    setFailure(null);
    setProblem(null);
    reset();
    // Back to the button that opened the form, so focus is not lost with it.
    if (was) requestAnimationFrame(() => triggers.current[was]?.focus());
  }

  /** Build the event from the form, or say what is wrong with it. */
  function build(type: ActionType): EventInput | Problem {
    switch (type) {
      case "renewed":
        if (!/^\d{4}-\d{2}-\d{2}$/.test(validUntil) || validUntil <= data.validUntil || validUntil <= todayDate())
          return { field: "validUntil", message: "issuer.actions.renewed.errorNotLater", vars: { date: date(data.validUntil) } };
        return { type, validUntil };
      case "amended": {
        const name = holderName.trim().replace(/\s+/g, " ");
        if (!holderNameSchema.safeParse(name).success) return { field: "holderName", message: "issuer.form.errors.holderName" };
        const nextProfession = isProfessionOf(issuer, profession) ? profession : data.profession;
        // A specialist needs a specialty; for any other profession the specialty goes with the change.
        const needsSpecialty = requiresSpecialty(nextProfession);
        if (needsSpecialty && !isSpecialty(specialty)) return { field: "specialty", message: "issuer.form.errors.specialty" };
        const nextSpecialty = needsSpecialty && isSpecialty(specialty) ? specialty : undefined;
        const nameChanged = name !== data.holderName;
        const professionChanged = nextProfession !== data.profession;
        const specialtyChanged = nextSpecialty !== data.specialty;
        if (!nameChanged && !professionChanged && !specialtyChanged) {
          return { field: "form", message: hasSpecialty ? "issuer.actions.amended.errorNoChangeSpecialty" : "issuer.actions.amended.errorNoChange" };
        }
        return {
          type,
          ...(nameChanged ? { holderName: name } : {}),
          ...(professionChanged ? { profession: nextProfession } : {}),
          ...(nextSpecialty !== undefined && specialtyChanged ? { specialty: nextSpecialty } : {}),
        };
      }
      case "suspended": {
        const picked = SUSPEND_REASONS.find((r) => r === reason);
        return picked ? { type, reason: picked } : { field: "reason", message: "issuer.actions.reasonRequired" };
      }
      case "revoked": {
        const picked = REVOKE_REASONS.find((r) => r === reason);
        return picked ? { type, reason: picked } : { field: "reason", message: "issuer.actions.reasonRequired" };
      }
      case "reinstated":
        return { type };
    }
  }

  async function record(input: EventInput) {
    setFailure(null);
    // The form gives way to the steps: focus moves to their heading, which stays on screen throughout.
    focusWhenFree(() => stepsHeading.current, { preventScroll: true });
    requestAnimationFrame(() => reveal(panelBox.current));
    const outcome = await execute((onLine) => recordEvent(licence.id, input, onLine));
    if (outcome.ok) {
      setRecorded(outcome.licence);
      await onRecorded(outcome.licence);
    } else {
      setFailure(outcome.error);
    }
  }

  /**
   * A revocation or correction is proposed, not recorded: a registrar other than the proposer
   * approves it on the pending card, which takes the form's place.
   */
  async function propose(input: Parameters<typeof proposeAction>[1]) {
    if (sending) return;
    setFailure(null);
    setSending(true);
    try {
      await proposeAction(licence.id, input);
      setActive(null);
      reset();
      await onProposed();
    } catch (err) {
      setFailure(officeErrorCode(err));
    }
    setSending(false);
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!active || busy) return;
    const built = build(active);
    if ("field" in built) {
      setProblem(built);
      if (built.field === "validUntil" || built.field === "holderName") firstControl.current?.focus();
      else if (built.field === "specialty") document.getElementById(`${uid}-specialty`)?.focus();
      else if (built.field === "reason") document.getElementById(`${uid}-reason`)?.focus();
      return;
    }
    setProblem(null);
    if (built.type === "revoked") setConfirmRevoke(true);
    else if (built.type === "amended") {
      const { type: _type, ...changes } = built;
      void _type;
      void propose({ kind: "amend", ...changes });
    } else void record(built);
  }

  const invalid = (field: Problem["field"]) => problem?.field === field;
  const errorText = (field: Problem["field"]) => (problem && invalid(field) ? t(problem.message, problem.vars) : undefined);
  // Once a change is under way (or done, or stopped after the Registry was reached), the steps replace the form.
  const anchoring = busy || recorded !== null || (run.status === "failed" && hasSteps(run));
  const open = active !== null && (anchoring || allowed.includes(active));

  return (
    <SectionCard
      title={t("issuer.actions.title")}
      id={`${uid}-title`}
      lead={allowed.length > 0 ? t("issuer.actions.intro") : undefined}
    >
      {allowed.length === 0 && !anchoring
        ? <p className="max-w-[68ch] text-ink-2">{data.status === "revoked" ? t("issuer.actions.revokedText", { date: dateTime(data.event.date) }) : heldByPending ? pendingNote : t("issuer.licence.officerNote")}</p>
        : allowed.length > 0 && (
          <div role="group" aria-label={t("issuer.actions.choose")} className="flex flex-wrap gap-2">
            {allowed.map((type) => {
              const expanded = active === type && !anchoring;
              return (
                <Button
                  key={type}
                  ref={(el: HTMLButtonElement | null) => { triggers.current[type] = el; }}
                  type="button"
                  variant={type === "revoked" ? "dangerText" : "secondary"}
                  aria-expanded={expanded}
                  aria-controls={`${uid}-panel`}
                  aria-disabled={busy || undefined}
                  className={cn("max-sm:h-11", expanded && (type === "revoked" ? "bg-danger text-white shadow-none hover:bg-danger hover:text-white" : "bg-ink-deep text-white shadow-none hover:bg-ink-deep hover:text-white"))}
                  onClick={() => (busy ? undefined : expanded ? close() : choose(type))}
                >
                  {t(`issuer.actions.${type}.button`)}
                </Button>
              );
            })}
          </div>
        )}

      {allowed.length > 0 && !anchoring && data.status !== "revoked" && (
        heldByPending
          ? <p className="max-w-[68ch] text-sm text-ink-2">{pendingNote}</p>
          : !may("licences.suspend") && <p className="max-w-[68ch] text-sm text-ink-2">{t("issuer.licence.officerNote")}</p>
      )}

      <div id={`${uid}-panel`} ref={panelBox} className="scroll-mt-6 empty:hidden">
        {open && (
          <div className="border-t border-line pt-6">
            {anchoring
              ? (
                <AnchorSteps
                  ref={stepsHeading}
                  run={run}
                  kind="update"
                  headingLevel={3}
                  result={recorded && (
                    <AnchorResult
                      ref={doneHeading}
                      level={3}
                      checksum={recorded.checksum}
                      title={t("issuer.actions.doneTitle", { event: t(`common.event.${recorded.data.event.type}`), n: recorded.version })}
                      sub={t("issuer.actions.doneText")}
                    >
                      <div><Button variant="secondary" size="sm" onClick={close}>{t("common.action.close")}</Button></div>
                    </AnchorResult>
                  )}
                  failureActions={<Button variant="secondary" size="sm" onClick={close}>{t("common.action.close")}</Button>}
                />
              )
              : active && (
                <form onSubmit={submit} noValidate className="flex flex-col gap-6">
                  <div className="flex flex-col gap-2">
                    <h3 ref={panelHeading} tabIndex={-1} className="outline-none">{t(`issuer.actions.${active}.title`)}</h3>
                    <p className="max-w-[68ch] text-ink-2">
                      {active === "renewed"
                        ? t("issuer.actions.renewed.text", { date: date(data.validUntil) })
                        : active === "amended" && hasSpecialty ? t("issuer.actions.amended.textSpecialty") : t(`issuer.actions.${active}.text`)}
                    </p>
                  </div>

                  {active === "amended" && <Notice tone="neutral">{t("issuer.actions.amended.twoPerson")}</Notice>}
                  {active === "revoked" && supersedes("revoked") && (
                    <Notice tone="caution" title={t("issuer.pending.supersede.title")}>{t("issuer.pending.supersede.revoke")}</Notice>
                  )}
                  {failure && <ErrorNotice title={t("issuer.actions.errorTitle")} code={failure} focusOnMount />}
                  {invalid("form") && <div role="alert"><FieldError>{errorText("form")}</FieldError></div>}

                  {active === "renewed" && (
                    <FormField id={`${uid}-until`} label={t("issuer.actions.renewed.field")} error={errorText("validUntil")}>
                      <Input
                        ref={firstControl}
                        id={`${uid}-until`}
                        type="date"
                        className="sm:max-w-56"
                        value={validUntil}
                        onChange={(e) => { setValidUntil(e.target.value); setProblem(null); }}
                        aria-invalid={invalid("validUntil") || undefined}
                        aria-describedby={describedBy(`${uid}-until`, false, invalid("validUntil"))}
                        required
                      />
                    </FormField>
                  )}

                  {active === "amended" && (
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
                      <FormField id={`${uid}-name`} label={t("common.field.holderName")} error={errorText("holderName")}>
                        <Input
                          ref={firstControl}
                          id={`${uid}-name`}
                          value={holderName}
                          onChange={(e) => { setHolderName(e.target.value); setProblem(null); }}
                          aria-invalid={invalid("holderName") || undefined}
                          aria-describedby={describedBy(`${uid}-name`, false, invalid("holderName"))}
                          autoComplete="off"
                          maxLength={80}
                        />
                      </FormField>
                      <FormField id={`${uid}-profession`} label={t("common.field.profession")}>
                        <ChoiceSelect
                          id={`${uid}-profession`}
                          value={profession}
                          onChange={(value) => {
                            setProfession(value);
                            // Back to the specialist profession: the licence's own specialty, if it had one.
                            if (requiresSpecialty(value) && !isSpecialty(specialty)) setSpecialty(data.specialty ?? "");
                            setProblem(null);
                          }}
                          options={professions}
                          placeholder={t("issuer.form.professionPlaceholder")}
                        />
                      </FormField>
                      {requiresSpecialty(profession) && (
                        <FormField id={`${uid}-specialty`} label={t("common.field.specialty")} error={errorText("specialty")} className="sm:col-start-2">
                          <ChoiceSelect
                            id={`${uid}-specialty`}
                            value={specialty}
                            onChange={(value) => { setSpecialty(value); setProblem(null); }}
                            options={specialties}
                            placeholder={t("issuer.form.specialtyPlaceholder")}
                            invalid={invalid("specialty")}
                            describedBy={describedBy(`${uid}-specialty`, false, invalid("specialty"))}
                          />
                        </FormField>
                      )}
                    </div>
                  )}

                  {(active === "suspended" || active === "revoked") && (
                    <FormField id={`${uid}-reason`} label={t("issuer.actions.reasonField")} hint={t("issuer.actions.reasonNote")} error={errorText("reason")}>
                      <ChoiceSelect
                        id={`${uid}-reason`}
                        value={reason}
                        onChange={(value) => { setReason(value); setProblem(null); }}
                        options={reasons}
                        placeholder={t("issuer.actions.reasonPlaceholder")}
                        invalid={invalid("reason")}
                        describedBy={describedBy(`${uid}-reason`, true, invalid("reason"))}
                        className="sm:max-w-80"
                      />
                    </FormField>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="submit" variant={active === "revoked" ? "dangerText" : "default"} className="max-sm:h-11" aria-busy={sending || undefined}>
                      {sending && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                      {t(`issuer.actions.${active}.submit`)}
                    </Button>
                    <Button type="button" variant="ghost" onClick={close} className="max-sm:h-11">{t("common.action.cancel")}</Button>
                  </div>
                </form>
              )}
          </div>
        )}
      </div>

      <AlertDialog open={confirmRevoke} onOpenChange={setConfirmRevoke}>
        <AlertDialogContent initialFocus={cancelRevoke} finalFocus={revokeFocus.finalFocus} className="gap-6 rounded-md border-t-8 border-danger p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md">
          <AlertDialogHeader className="place-items-start gap-2 text-left">
            <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
              {t("issuer.actions.revoked.confirmTitle", { number: data.licenceNumber })}
            </AlertDialogTitle>
            <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
              <p>{t("issuer.actions.revoked.confirmText", { name: data.holderName })}</p>
              {supersedes("revoked") && <p className="font-semibold text-ink">{t("issuer.pending.supersede.revoke")}</p>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0">
            <AlertDialogCancel ref={cancelRevoke} variant="secondary">{t("common.action.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                revokeFocus.confirmed();
                setConfirmRevoke(false);
                const built = build("revoked");
                if (!("field" in built) && built.type === "revoked") void propose({ kind: "revoke", reason: built.reason });
              }}
            >
              {t("issuer.actions.revoked.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SectionCard>
  );
}
