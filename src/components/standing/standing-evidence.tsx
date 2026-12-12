"use client";

/**
 * One click deeper on the good-standing page: the certificate's own proof (its stored content against
 * its contract, in FingerprintCompare), what was checked, its ids, and the way to the licence's own
 * evidence on the licence's public page. Proof vocabulary is allowed here and only here.
 */
import Link from "next/link";
import { FingerprintCompare } from "@/components/shared/fingerprint-compare";
import { DetailList, DetailRow, Panel } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { GlyphCheck } from "@/components/shared/status-glyphs";
import { useI18n } from "@/i18n/provider";
import { verifyPath } from "@/lib/client/api";
import type { StandingResult } from "@/lib/licence/standing";
import { TONE_CLASS } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";

/** Verdicts under which the certificate itself is a chamber's own and unchanged. */
const CERTIFICATE_AUTHENTIC: ReadonlySet<StandingResult["verdict"]> = new Set(["current", "not_current", "cancelled", "wrong_key"]);

export function StandingEvidence({ result }: { result: StandingResult }) {
  const { t } = useI18n();
  const proof = result.proof;
  const issuer = result.issuer;
  const authentic = CERTIFICATE_AUTHENTIC.has(result.verdict) && issuer !== null;
  const opened = result.verdict === "current" || result.verdict === "not_current";
  const checks = authentic && issuer
    ? [
        t("standing.page.evidence.checkWallet", {
          chamber: t(`common.issuer.${issuer}.name`), chamberOf: t(`verify.chamberOf.${issuer}`), nonce: result.deployedAtNonce ?? "",
        }),
        t("standing.page.evidence.checkUnchanged"),
        ...(opened ? [t("standing.page.evidence.checkOpened")] : []),
      ]
    : [];
  const licenceId = result.licence?.tarId ?? null;

  return (
    <div className="flex flex-col gap-6">
      <Panel raised flush className="divide-y divide-line">
        {(checks.length > 0 || proof) && (
          <div className="flex flex-col gap-4 p-4 sm:p-6">
            {checks.length > 0 && (
              <ul role="list" className="flex flex-col gap-3">
                {checks.map((text) => (
                  <li key={text} className="flex items-start gap-2 font-semibold text-ink">
                    <GlyphCheck aria-hidden="true" className={cn("mt-1 size-4 shrink-0", TONE_CLASS.valid.text)} />
                    {text}
                  </li>
                ))}
              </ul>
            )}
            {proof && <FingerprintCompare computed={proof.computed} onChain={proof.onChain} version={proof.version} registryClaim={proof.registryClaim} />}
          </div>
        )}
        <DetailList>
          <DetailRow label={t("standing.page.evidence.certificateId")}>
            <MonoValue value={result.certificateId} truncate={[28, 8]} what={t("standing.page.evidence.certificateId")} />
          </DetailRow>
          {result.contract && (
            <DetailRow label={t("common.proof.contract")}>
              <MonoValue value={result.contract} truncate={[10, 8]} what={t("common.proof.contract")} />
            </DetailRow>
          )}
          {result.version !== null && <DetailRow label={t("common.proof.version")}>{result.version}</DetailRow>}
          {result.owner && (
            <DetailRow label={t("common.proof.owner")}>
              <MonoValue value={result.owner} truncate={[10, 8]} what={t("common.proof.owner")} />
            </DetailRow>
          )}
        </DetailList>
      </Panel>

      {licenceId && (
        <div className="flex max-w-[68ch] flex-col gap-2">
          <h3>{t("standing.page.evidence.licenceTitle")}</h3>
          <p className="text-ink-2">{t("standing.page.evidence.licenceLead")}</p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Link href={`${verifyPath(licenceId)}?proof=1`} className="link">{t("standing.page.evidence.licenceLink")}</Link>
            <MonoValue value={licenceId} truncate={[28, 8]} what={t("standing.page.evidence.licenceId")} />
          </p>
        </div>
      )}
    </div>
  );
}
