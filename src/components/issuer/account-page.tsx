"use client";

/** The signed-in person's own account: who they are signed in as, and changing their password. */
import { useId, useRef, useState } from "react";
import { DetailList, DetailRow, Notice, Page, PageHeader, Panel, Section } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { OfficeErrorCode } from "@/lib/api-types";
import { OfficeError, changePassword, officeErrorCode } from "@/lib/client/api";
import { useOffice } from "./chamber";
import { ErrorNotice, FormField, describedBy, usePageTitle } from "./parts";
import { NewPasswordFields, policyMessage } from "./sign-in";

export function AccountPage() {
  const { t, dateTime } = useI18n();
  const { account } = useOffice();
  const uid = useId();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [currentProblem, setCurrentProblem] = useState<string | null>(null);
  const [fieldProblem, setFieldProblem] = useState<{ field: "next" | "again"; message: string } | null>(null);
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  usePageTitle(t("issuer.account.title"));

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setDone(false);
    setFailure(null);
    if (!current) {
      setCurrentProblem(t("issuer.errors.wrong_password"));
      currentRef.current?.focus();
      return;
    }
    if ([...next].length < 12) {
      setFieldProblem({ field: "next", message: t("issuer.policy.too_short") });
      nextRef.current?.focus();
      return;
    }
    if (next !== again) {
      setFieldProblem({ field: "again", message: t("issuer.firstPassword.mismatch") });
      document.getElementById(`${uid}-again`)?.focus();
      return;
    }
    setBusy(true);
    try {
      await changePassword(next, current);
      setCurrent("");
      setNext("");
      setAgain("");
      setDone(true);
    } catch (err) {
      const code = officeErrorCode(err);
      const policy = err instanceof OfficeError ? policyMessage(t, { code, fields: err.fields }) : null;
      if (code === "wrong_password") {
        setCurrentProblem(t("issuer.errors.wrong_password"));
        setCurrent("");
        currentRef.current?.focus();
      } else if (policy) {
        setFieldProblem({ field: "next", message: policy });
        nextRef.current?.focus();
      } else setFailure(code);
    }
    setBusy(false);
  }

  return (
    <Page>
      <PageHeader title={t("issuer.account.title")} lead={t("issuer.account.lead")} />
      <Section title={t("issuer.account.detailsTitle")} id={`${uid}-details`}>
        {account.authenticatorOff && (
          <Notice tone="caution" title={t("issuer.testSwitch.title")} className="max-w-3xl">{t("issuer.testSwitch.accountNote")}</Notice>
        )}
        <Panel flush className="max-w-3xl">
          <DetailList>
            <DetailRow label={t("issuer.account.name")}>{account.displayName}</DetailRow>
            <DetailRow label={t("issuer.account.username")}><MonoValue value={account.username} /></DetailRow>
            <DetailRow label={t("issuer.account.chamber")}>{t(`common.issuer.${account.chamber}.name`)}</DetailRow>
            <DetailRow label={t("issuer.account.role")}>
              {t(`issuer.role.${account.role}`)}
              <span className="block text-sm text-ink-2">{t(`issuer.roleHint.${account.role}`)}</span>
            </DetailRow>
            {account.expiresAt && <DetailRow label={t("issuer.account.sessionEnds")}>{dateTime(account.expiresAt)}</DetailRow>}
          </DetailList>
        </Panel>
      </Section>

      <Section title={t("issuer.account.passwordTitle")} id={`${uid}-password`} lead={t("issuer.account.passwordLead")}>
        <form onSubmit={submit} noValidate className="card-civic flex max-w-xl flex-col gap-6 p-4 sm:p-6">
          {done && <Notice tone="valid" role="status">{t("issuer.account.done")}</Notice>}
          {failure && <ErrorNotice title={t("issuer.actions.errorTitle")} code={failure} focusOnMount />}
          <FormField id={`${uid}-current`} label={t("issuer.account.current")} error={currentProblem ?? undefined}>
            <Input ref={currentRef} id={`${uid}-current`} type="password" autoComplete="current-password" value={current}
              onChange={(e) => { setCurrent(e.target.value); setCurrentProblem(null); }} readOnly={busy}
              aria-invalid={currentProblem !== null || undefined} aria-describedby={describedBy(`${uid}-current`, false, currentProblem !== null)} className="max-sm:h-11" />
          </FormField>
          <NewPasswordFields
            uid={uid} next={next} again={again} readOnly={busy} problem={fieldProblem} firstRef={nextRef}
            setNext={(v) => { setNext(v); setFieldProblem(null); }} setAgain={(v) => { setAgain(v); setFieldProblem(null); }}
          />
          <div>
            <Button type="submit" aria-busy={busy || undefined} className="max-sm:h-11">
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
              {t("issuer.account.submit")}
            </Button>
          </div>
        </form>
      </Section>
    </Page>
  );
}
