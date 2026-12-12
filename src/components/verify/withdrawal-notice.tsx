"use client";

/**
 * The answer for a record its Chamber withdrew from public view: who withdrew it, when and on what
 * grounds, and nothing about the person. One click deeper, the evidence: the withdrawal notice was
 * checked in this browser like a licence (same Chamber wallet, unchanged, names this entry).
 */
import { FingerprintCompare } from "@/components/shared/fingerprint-compare";
import { DetailList, DetailRow, Notice, Panel } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { GlyphCheck } from "@/components/shared/status-glyphs";
import { useI18n } from "@/i18n/provider";
import { todayDate } from "@/lib/licence/types";
import type { VerificationResult } from "@/lib/licence/verify";
import { VERDICT_LOOK, TONE_CLASS } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";

/** Under the verdict word: the withdrawal in plain words. */
export function WithdrawalNotice({ result }: { result: VerificationResult }) {
  const { t, date } = useI18n();
  const w = result.withdrawal;
  if (!w || !result.trust.issuer) return null;
  return (
    <Notice
      tone="neutral"
      icon={VERDICT_LOOK.withdrawn.icon}
      title={t("verify.result.withdrawn.title", { chamberOf: t(`verify.chamberOf.${result.trust.issuer}`), chamber: t(`common.issuer.${result.trust.issuer}.name`), date: date(todayDate(new Date(w.date))) })}
      className="max-w-[68ch]"
    >
      <p>{t("verify.result.withdrawn.grounds", { category: t(`common.withdrawalCategory.${w.category}`) })}</p>
      <p className="mt-2">{t("verify.result.withdrawn.body")}</p>
      <p className="mt-2">{t("verify.result.withdrawn.copies")}</p>
    </Notice>
  );
}

/** The evidence for the withdrawal: the three checks of the notice, its fingerprints and ids. */
export function WithdrawalEvidence({ result }: { result: VerificationResult }) {
  const { t } = useI18n();
  const w = result.withdrawal;
  const issuer = result.trust.issuer;
  if (!w || !issuer) return null;
  const chamberOf = t(`verify.chamberOf.${issuer}`);
  const checks = [
    t("verify.result.withdrawn.checkWallet", { chamberOf, nonce: w.deployedAtNonce }),
    t("verify.result.withdrawn.checkUnchanged"),
    t("verify.result.withdrawn.checkNames"),
  ];
  return (
    <Panel raised flush className="divide-y divide-line">
      <div className="flex flex-col gap-4 p-4 sm:p-6">
        <ul role="list" className="flex flex-col gap-3">
          {checks.map((text) => (
            <li key={text} className="flex items-start gap-2 font-semibold text-ink">
              <GlyphCheck aria-hidden="true" className={cn("mt-1 size-4 shrink-0", TONE_CLASS.valid.text)} />
              {text}
            </li>
          ))}
        </ul>
        <FingerprintCompare computed={w.proof.computed} onChain={w.proof.onChain} version={w.proof.version} registryClaim={w.proof.registryClaim} />
      </div>
      <DetailList>
        <DetailRow label={t("verify.result.withdrawn.noticeId")}>
          <MonoValue value={w.noticeId} what={t("verify.result.withdrawn.noticeId")} />
        </DetailRow>
        <DetailRow label={t("verify.result.withdrawn.entryId")}>
          <MonoValue value={result.tarId} what={t("verify.result.withdrawn.entryId")} />
        </DetailRow>
        <DetailRow label={t("common.proof.contract")}>
          <MonoValue value={w.contract} what={t("common.proof.contract")} />
        </DetailRow>
      </DetailList>
    </Panel>
  );
}
