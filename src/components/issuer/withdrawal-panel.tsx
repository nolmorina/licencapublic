"use client";

/**
 * A withdrawn record as the office sees it: the notice (date, grounds, its TAR id), and the state
 * of the stored copies. Erasing them is an operator's step on the machine that hosts the chamber's
 * Registry (`npm run erase -- <id>`); the app has no access to the store, so it shows the command.
 */
import { DetailList, DetailRow, Notice, SectionCard } from "@/components/shared/layout";
import { CopyButton, MonoValue } from "@/components/shared/mono-value";
import { GlyphCheck } from "@/components/shared/status-glyphs";
import { useI18n } from "@/i18n/provider";
import type { IssuerId, WithdrawalSummary } from "@/lib/api-types";

/** The operator's command, exactly as it is run. */
export const eraseCommand = (tarId: string) => `npm run erase -- ${tarId}`;

export function WithdrawalPanel({ tarId, issuer, withdrawal, erased }: {
  tarId: string;
  issuer: IssuerId;
  withdrawal: WithdrawalSummary;
  erased: boolean | null;
}) {
  const { t, dateTime } = useI18n();
  const command = eraseCommand(tarId);
  return (
    <SectionCard title={t("issuer.withdraw.noticeTitle")} id="withdrawal-title" lead={t("issuer.withdraw.noticeLead")} tone="neutral" flush>
      <DetailList>
        <DetailRow label={t("issuer.withdraw.withdrawnOn")}>{dateTime(withdrawal.date)}</DetailRow>
        <DetailRow label={t("issuer.withdraw.grounds")}>{t(`common.withdrawalCategory.${withdrawal.category}`)}</DetailRow>
        <DetailRow label={t("issuer.withdraw.noticeId")}>
          <MonoValue value={withdrawal.notice} truncate={[6, 7]} what={t("issuer.withdraw.noticeId")} />
        </DetailRow>
        <DetailRow label={t("common.proof.tarId")}>
          <MonoValue value={tarId} truncate={[6, 7]} what={t("common.proof.tarId")} />
        </DetailRow>
      </DetailList>
      <section aria-labelledby="erasure-title" className="flex flex-col gap-4 border-t border-line p-4 sm:p-6">
        <h3 id="erasure-title">{t("issuer.withdraw.erasureTitle")}</h3>
        {erased === true && (
          <Notice tone="valid" icon={GlyphCheck} title={t("issuer.withdraw.erased")}>{t("issuer.withdraw.erasedText")}</Notice>
        )}
        {erased === false && (
          <Notice tone="caution" title={t("issuer.withdraw.notErased")}>
            <div className="flex flex-col gap-3">
              <p>{t("issuer.withdraw.notErasedText", { chamberOf: t(`verify.chamberOf.${issuer}`) })}</p>
              <div className="flex min-w-0 items-start gap-1 rounded-md border border-line-strong bg-surface py-1 pr-1 pl-3">
                <code
                  role="region"
                  tabIndex={0}
                  aria-label={t("issuer.withdraw.commandLabel")}
                  translate="no"
                  className="hash min-w-0 flex-1 py-1 break-all text-ink"
                >
                  {command}
                </code>
                <CopyButton value={command} what={t("issuer.withdraw.command")} />
              </div>
              <p className="text-sm">{t("issuer.withdraw.commandNote")}</p>
            </div>
          </Notice>
        )}
        {erased === null && <Notice tone="neutral">{t("issuer.withdraw.erasureUnknown")}</Notice>}
      </section>
    </SectionCard>
  );
}
