"use client";

/**
 * Propose one new licence for the signed-in account's chamber (decided by the owner 2026-11-27: a
 * new licence takes two people). A short form beside the certificate it would print; sending it
 * records a PROPOSAL only, and a registrar other than the proposer approves it on the approvals
 * page, where the licence is then issued and anchored. Nothing reaches the Registry from here.
 */
import { useEffect, useMemo, useState } from "react";
import { Page, PageHeader, SectionCard } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { MessageKey, Vars } from "@/i18n";
import type { OfficeErrorCode, PendingActionDto } from "@/lib/api-types";
import { OfficeError, listLicences, listPending, officeErrorCode, proposeLicence } from "@/lib/client/api";
import {
  ISSUERS, SPECIALTIES, issueInputSchema, professionsOf, requiresSpecialty,
  type IssueInput, type IssuerId,
} from "@/lib/licence/types";
import { cn } from "@/lib/utils";
import { CertificatePreview } from "./certificate-preview";
import { useChamber, useHoldChamber } from "./chamber";
import { ChoiceSelect } from "./choice-select";
import { SentForApproval } from "./issue-proposal";
import { explainedByFields, numbersInOpenProposals, problemFor, rowFields, type RowProblem } from "./issue-proposal-logic";
import { emptyDraft, isProfessionOf, isSpecialty, nextLicenceNumber, validUntilFrom, type IssueDraft } from "./licence-helpers";
import { ErrorSummary, FormField, countsChanged, describedBy, officeErrorText, useRetryWhenResumed } from "./parts";

export type FieldName = keyof IssueDraft;
export type FieldErrors = Partial<Record<FieldName, MessageKey>>;

/** The order of the problems in the error summary: the chamber, then the form from top to bottom. */
export const FIELD_ORDER: FieldName[] = ["issuer", "holderName", "licenceNumber", "profession", "specialty", "validFrom", "validUntil"];

export const isFieldName = (value: unknown): value is FieldName => typeof value === "string" && (FIELD_ORDER as string[]).includes(value);

/** Which message a schema problem on a field shows. */
function messageFor(field: FieldName, code: string): MessageKey {
  if (code === "validity") return "issuer.form.errors.validity";
  if (field === "specialty") return code === "specialty_forbidden" ? "issuer.form.errors.specialtyForbidden" : "issuer.form.errors.specialty";
  return `issuer.form.errors.${field}`;
}

/** The message a refused proposal puts on one field of a row (see problemFor). */
export function refusalMessage(problem: RowProblem, field: FieldName): MessageKey {
  if (problem === "duplicate") return "issuer.form.errors.duplicate";
  if (problem === "inProposal") return "issuer.form.errors.inProposal";
  if (problem === "schema") return messageFor(field, "");
  return "issuer.form.errors.fromServer";
}

/** What the messages of a chamber's form fill in: its number prefix and an example number. */
export function errorVars(issuer: IssuerId): Vars {
  const prefix = ISSUERS[issuer].numberPrefix;
  return { prefix, example: `${prefix}-204518` };
}

/**
 * Check a draft with the same schema the server uses. Returns the input when it is valid. A
 * specialty is sent only when one was given; the schema says whether the profession needs one.
 */
export function checkDraft(draft: IssueDraft): { input: IssueInput | null; errors: FieldErrors } {
  const { specialty, ...rest } = draft;
  const parsed = issueInputSchema.safeParse({
    ...rest,
    licenceNumber: draft.licenceNumber.trim().toUpperCase(),
    ...(specialty ? { specialty } : {}),
  });
  if (parsed.success) return { input: parsed.data, errors: {} };
  const errors: FieldErrors = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0];
    if (!isFieldName(field) || errors[field]) continue;
    errors[field] = messageFor(field, issue.message);
  }
  return { input: null, errors };
}

/** Where a problem's link in the error summary goes: the field, or the chamber choice in the band. */
const targetId = (field: FieldName) => (field === "issuer" ? "office-chamber" : `issue-${field}`);

/** The form is keyed by the chamber of the signed-in account. */
export function IssueForm() {
  const { chamber } = useChamber();
  return <ChamberIssueForm key={chamber} issuer={chamber} />;
}

function ChamberIssueForm({ issuer }: { issuer: IssuerId }) {
  const { t, locale } = useI18n();
  const firstProfession = professionsOf(issuer)[0];
  const [draft, setDraft] = useState<IssueDraft>(() => emptyDraft(issuer, "", firstProfession));
  const [suggested, setSuggested] = useState<string | null>(null);
  const [untilEdited, setUntilEdited] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [checked, setChecked] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{ code: OfficeErrorCode; fields?: string[] } | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<PendingActionDto | null>(null);
  useHoldChamber(sending);

  // Suggest the next free number (not in the register, not in a proposal waiting), unless one is typed.
  // A read that failed because the session had ended is made again once the same account is back.
  const [readFailed, setReadFailed] = useState<OfficeErrorCode | null>(null);
  const [readAgain, setReadAgain] = useState(0);
  useRetryWhenResumed(readFailed, () => { setReadFailed(null); setReadAgain((n) => n + 1); });
  useEffect(() => {
    let alive = true;
    Promise.all([listLicences(), listPending().catch(() => [])]).then(([licences, open]) => {
      if (!alive) return;
      const next = nextLicenceNumber(issuer, licences.map((l) => l.data.licenceNumber), numbersInOpenProposals(open));
      setSuggested(next);
      setDraft((d) => (d.licenceNumber ? d : { ...d, licenceNumber: next }));
    }, (err) => { if (alive) setReadFailed(officeErrorCode(err)); });
    return () => { alive = false; };
  }, [sent, issuer, readAgain]);

  function set(field: FieldName, value: string) {
    const next: IssueDraft = { ...draft, [field]: value };
    if (field === "validFrom" && !untilEdited) next.validUntil = validUntilFrom(value) || draft.validUntil;
    if (field === "validUntil") setUntilEdited(true);
    // A specialty belongs only to the profession that requires one.
    if (field === "profession" && !requiresSpecialty(value)) next.specialty = "";
    setDraft(next);
    if (checked) setErrors(checkDraft(next).errors);
  }

  async function send(input: IssueInput) {
    setSending(true);
    setFailure(null);
    try {
      const action = await proposeLicence(input);
      setSent(action);
      countsChanged();
    } catch (err) {
      const code = officeErrorCode(err);
      const fields = err instanceof OfficeError ? err.fields : undefined;
      setFailure({ code, fields });
      const fromServer: FieldErrors = {};
      for (const field of rowFields(fields).rows.get(0) ?? []) {
        if (isFieldName(field)) fromServer[field] = refusalMessage(problemFor(code, field), field);
      }
      setErrors(fromServer);
      setAttempt((n) => n + 1);
    }
    setSending(false);
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sending) return;
    setChecked(true);
    setFailure(null);
    const { input, errors: found } = checkDraft(draft);
    setErrors(found);
    if (!input) {
      setAttempt((n) => n + 1);
      return;
    }
    void send(input);
  }

  function proposeAnother() {
    setSent(null);
    setDraft(emptyDraft(issuer, "", firstProfession));
    setErrors({});
    setChecked(false);
    setUntilEdited(false);
    setFailure(null);
  }

  const professions = useMemo(() => professionsOf(issuer).map((p) => ({ value: p, label: t(`common.profession.${p}`) })), [issuer, t]);
  // Specialties in the reader's alphabetical order.
  const specialties = useMemo(
    () => SPECIALTIES.map((s) => ({ value: s, label: t(`common.specialty.${s}`) })).sort((a, b) => a.label.localeCompare(b.label, locale)),
    [locale, t],
  );
  const needsSpecialty = requiresSpecialty(draft.profession);
  const prefix = ISSUERS[issuer].numberPrefix;
  const vars = errorVars(issuer);

  // The certificate's chamber follows from the licence's type; its number is typed in the form. It
  // stays a preview: no TAR id, so no seal and no verification link, also after sending.
  const previewLicence = {
    "@type": ISSUERS[issuer].recordType,
    licenceNumber: draft.licenceNumber.trim().toUpperCase(),
    holderName: draft.holderName,
    profession: isProfessionOf(issuer, draft.profession) ? draft.profession : firstProfession,
    ...(needsSpecialty && isSpecialty(draft.specialty) ? { specialty: draft.specialty } : {}),
    status: "active" as const,
    validFrom: draft.validFrom,
    validUntil: draft.validUntil,
  };

  const id = (field: FieldName) => `issue-${field}`;
  const message = (field: FieldName) => (errors[field] ? t(errors[field], vars) : undefined);
  const problems = FIELD_ORDER.filter((f) => errors[f]).map((f) => ({ id: targetId(f), text: t(errors[f] as MessageKey, vars) }));
  const showSummary = problems.length > 0 || failure !== null;
  const summaryTitle = failure
    ? t("issuer.form.errorTitle")
    : problems.length === 1 ? t("issuer.form.errorSummaryOne") : t("issuer.form.errorSummary", { n: problems.length });

  return (
    <Page>
      <PageHeader title={t("issuer.form.title")} lead={t("issuer.form.intro")} />

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:gap-8">
        {sent
          ? <SentForApproval action={sent} anotherLabel={t("issuer.proposal.another")} onAnother={proposeAnother} />
          : (
            <SectionCard title={t("issuer.form.detailsTitle")} id="issue-details-title" lead={t("issuer.form.requiredNote")}>
              <form onSubmit={submit} noValidate className="flex flex-col gap-6">
                {showSummary && (
                  <ErrorSummary
                    title={summaryTitle}
                    message={failure && !(problems.length > 0 && explainedByFields(failure.code, failure.fields)) ? officeErrorText(t, failure.code) : undefined}
                    problems={problems}
                    attempt={attempt}
                  />
                )}

                <fieldset className="flex min-w-0 flex-col gap-6">
                  <legend className="mb-4 w-full border-b border-line pb-2"><h3>{t("issuer.form.groupHolder")}</h3></legend>
                  <FormField id={id("holderName")} label={t("issuer.form.nameLabel")} hint={t("issuer.form.nameHint")} error={message("holderName")}>
                    <Input
                      id={id("holderName")}
                      value={draft.holderName}
                      onChange={(e) => set("holderName", e.target.value)}
                      aria-invalid={errors.holderName ? true : undefined}
                      aria-describedby={describedBy(id("holderName"), true, Boolean(errors.holderName))}
                      autoComplete="off"
                      maxLength={80}
                      required
                    />
                  </FormField>
                </fieldset>

                <fieldset className="flex min-w-0 flex-col gap-6">
                  <legend className="mb-4 w-full border-b border-line pb-2"><h3>{t("issuer.form.groupLicence")}</h3></legend>
                  <FormField
                    id={id("licenceNumber")}
                    label={t("common.field.licenceNumber")}
                    hint={suggested ? t("issuer.form.numberHint", { prefix, number: suggested }) : t("issuer.form.numberHintPlain", { prefix })}
                    error={message("licenceNumber")}
                  >
                    <Input
                      id={id("licenceNumber")}
                      className="max-w-48 font-mono tracking-[0.02em] uppercase tabular-nums placeholder:text-ink-3"
                      value={draft.licenceNumber}
                      placeholder={`${prefix}-000001`}
                      onChange={(e) => set("licenceNumber", e.target.value.toUpperCase())}
                      aria-invalid={errors.licenceNumber ? true : undefined}
                      aria-describedby={describedBy(id("licenceNumber"), true, Boolean(errors.licenceNumber))}
                      autoComplete="off"
                      autoCapitalize="characters"
                      spellCheck={false}
                      translate="no"
                      maxLength={10}
                      required
                    />
                  </FormField>
                  <FormField id={id("profession")} label={t("common.field.profession")} error={message("profession")}>
                    <ChoiceSelect
                      id={id("profession")}
                      value={draft.profession}
                      onChange={(value) => set("profession", value)}
                      options={professions}
                      placeholder={t("issuer.form.professionPlaceholder")}
                      invalid={Boolean(errors.profession)}
                      describedBy={describedBy(id("profession"), false, Boolean(errors.profession))}
                      className="sm:max-w-64"
                    />
                  </FormField>
                  {needsSpecialty && (
                    <FormField id={id("specialty")} label={t("common.field.specialty")} error={message("specialty")}>
                      <ChoiceSelect
                        id={id("specialty")}
                        value={draft.specialty}
                        onChange={(value) => set("specialty", value)}
                        options={specialties}
                        placeholder={t("issuer.form.specialtyPlaceholder")}
                        invalid={Boolean(errors.specialty)}
                        describedBy={describedBy(id("specialty"), false, Boolean(errors.specialty))}
                        className="sm:max-w-80"
                      />
                    </FormField>
                  )}
                </fieldset>

                <fieldset className="flex min-w-0 flex-col gap-6">
                  <legend className="mb-4 w-full border-b border-line pb-2"><h3>{t("issuer.form.groupValidity")}</h3></legend>
                  <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 sm:gap-4">
                    <FormField id={id("validFrom")} label={t("common.field.validFrom")} error={message("validFrom")}>
                      <Input
                        id={id("validFrom")}
                        type="date"
                        value={draft.validFrom}
                        onChange={(e) => set("validFrom", e.target.value)}
                        aria-invalid={errors.validFrom ? true : undefined}
                        aria-describedby={describedBy(id("validFrom"), false, Boolean(errors.validFrom))}
                        required
                      />
                    </FormField>
                    <FormField id={id("validUntil")} label={t("common.field.validUntil")} error={message("validUntil")}>
                      <Input
                        id={id("validUntil")}
                        type="date"
                        value={draft.validUntil}
                        onChange={(e) => set("validUntil", e.target.value)}
                        aria-invalid={errors.validUntil ? true : undefined}
                        aria-describedby={describedBy(id("validUntil"), true, Boolean(errors.validUntil))}
                        required
                      />
                    </FormField>
                  </div>
                  <p id={`${id("validUntil")}-hint`} className="-mt-3 text-sm text-ink-2">{t("issuer.form.untilHint")}</p>
                </fieldset>

                <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-surface px-4 py-3 sm:static sm:mx-0 sm:px-0 sm:pt-6 sm:pb-0">
                  <Button type="submit" size="lg" className="max-sm:w-full" aria-busy={sending || undefined} aria-disabled={sending || undefined}>
                    {sending && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
                    {sending ? t("issuer.form.sending") : t("issuer.form.submit")}
                  </Button>
                  <p className="text-sm text-ink-2">{t("issuer.form.submitNote")}</p>
                </div>
              </form>
            </SectionCard>
          )}

        <div className="min-w-0 lg:sticky lg:top-6">
          <SectionCard title={t("issuer.form.preview")} id="issue-preview-title" lead={t("issuer.form.previewNote")}>
            <div className="flex justify-center rounded-md bg-sunken p-3 sm:p-6">
              <div className={cn("w-full max-w-[32rem] border border-line-strong bg-surface")}>
                <CertificatePreview licence={previewLicence} />
              </div>
            </div>
          </SectionCard>
        </div>
      </div>

    </Page>
  );
}
