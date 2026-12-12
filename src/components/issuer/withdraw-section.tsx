"use client";

/**
 * "Withdraw from public view": the one irreversible step beyond revocation, kept apart from
 * "Record a change" and drawn in the danger tone. Two registrars are needed: this one picks the
 * grounds and PROPOSES it (confirmed in a dialog that says what it will mean); nothing is written
 * until another registrar approves it on the pending card, where the notice is anchored. A waiting
 * correction does not block it: the withdrawal replaces the correction, which the server rejects.
 */
import { useId, useMemo, useRef, useState } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Notice, SectionCard } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { LicenceSummary, OfficeErrorCode } from "@/lib/api-types";
import { officeErrorCode, proposeAction } from "@/lib/client/api";
import { WITHDRAWAL_CATEGORIES } from "@/lib/licence/withdrawal";
import { ChoiceSelect } from "./choice-select";
import { ErrorNotice, FormField, describedBy, useConfirmedFocus } from "./parts";

export function WithdrawSection({ licence, blocked, replacesCorrection = false, onProposed }: {
  licence: LicenceSummary;
  /** Another revocation or withdrawal already waits: nothing can be proposed now. */
  blocked: boolean;
  /** A correction waits: proposing the withdrawal replaces it. */
  replacesCorrection?: boolean;
  /** Called once the proposal is stored: the page shows it as the pending card. */
  onProposed: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const uid = useId();
  const [category, setCategory] = useState("");
  const [missing, setMissing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Confirming moves focus itself (the pending card that replaces the form, or the error).
  const dialogFocus = useConfirmedFocus();

  const options = useMemo(() => WITHDRAWAL_CATEGORIES.map((c) => ({ value: c, label: t(`common.withdrawalCategory.${c}`) })), [t]);
  const picked = WITHDRAWAL_CATEGORIES.find((c) => c === category);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!picked) {
      setMissing(true);
      document.getElementById(`${uid}-category`)?.focus();
      return;
    }
    setConfirming(true);
  }

  async function confirm() {
    dialogFocus.confirmed();
    setConfirming(false);
    if (!picked) return;
    setBusy(true);
    setFailure(null);
    try {
      await proposeAction(licence.id, { kind: "withdraw", category: picked });
      setCategory("");
      await onProposed();
    } catch (err) {
      setFailure(officeErrorCode(err));
    }
    setBusy(false);
  }

  return (
    <SectionCard title={t("issuer.withdraw.title")} id={`${uid}-title`} lead={t("issuer.withdraw.lead")} tone="danger">
      {blocked ? (
        <p className="max-w-[68ch] text-ink-2">{t("issuer.withdraw.pendingNote")}</p>
      ) : (
        <form onSubmit={submit} noValidate className="flex flex-col gap-6">
          <p className="max-w-[68ch] text-ink-2">{t("issuer.withdraw.text")}</p>
          <Notice tone="neutral">{t("issuer.withdraw.twoPerson")}</Notice>
          {replacesCorrection && <Notice tone="caution" title={t("issuer.pending.supersede.title")}>{t("issuer.pending.supersede.withdraw")}</Notice>}
          {failure && <ErrorNotice title={t("issuer.withdraw.errorTitle")} code={failure} focusOnMount />}
          <FormField
            id={`${uid}-category`}
            label={t("issuer.withdraw.categoryField")}
            hint={t("issuer.withdraw.categoryNote")}
            error={missing && !picked ? t("issuer.withdraw.categoryRequired") : undefined}
          >
            <ChoiceSelect
              id={`${uid}-category`}
              value={category}
              onChange={(value) => { setCategory(value); setMissing(false); }}
              options={options}
              placeholder={t("issuer.withdraw.categoryPlaceholder")}
              invalid={missing && !picked}
              describedBy={describedBy(`${uid}-category`, true, missing && !picked)}
              className="sm:max-w-96"
            />
          </FormField>
          <div>
            <Button type="submit" variant="dangerText" className="max-sm:h-11" aria-busy={busy || undefined}>
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
              {t("issuer.withdraw.submit")}
            </Button>
          </div>
        </form>
      )}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent initialFocus={cancelRef} finalFocus={dialogFocus.finalFocus} className="gap-6 rounded-md border-t-8 border-danger p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-lg">
          <AlertDialogHeader className="place-items-start gap-2 text-left">
            <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
              {t("issuer.withdraw.confirmTitle", { number: licence.data.licenceNumber })}
            </AlertDialogTitle>
            <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
              <p className="font-semibold text-ink">{t("issuer.withdraw.confirmFinal", { name: licence.data.holderName })}</p>
              <p>{t("issuer.withdraw.confirmChain")}</p>
              <p>{t("issuer.withdraw.confirmCopies")}</p>
              <p>{t("issuer.withdraw.twoPerson")}</p>
              {replacesCorrection && <p className="font-semibold text-ink">{t("issuer.pending.supersede.withdraw")}</p>}
              {picked && <p>{t("issuer.withdraw.grounds")}: <span className="font-semibold text-ink">{t(`common.withdrawalCategory.${picked}`)}</span></p>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0">
            <AlertDialogCancel ref={cancelRef} variant="secondary">{t("common.action.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void confirm()}>{t("issuer.withdraw.confirm")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SectionCard>
  );
}
