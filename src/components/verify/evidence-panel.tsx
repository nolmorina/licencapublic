"use client";

import type { ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { GlyphCheck, GlyphCross, GlyphDash } from "@/components/shared/status-glyphs";
import { FingerprintCompare } from "@/components/shared/fingerprint-compare";
import { DetailList, DetailRow, Panel } from "@/components/shared/layout";
import { CopyButton, MonoValue } from "@/components/shared/mono-value";
import { useI18n } from "@/i18n/provider";
import type { PublicConfig } from "@/lib/api-types";
import { explorerAddressUrl } from "@/lib/client/api";
import { issuerOfType } from "@/lib/licence/types";
import type { VerificationResult, VersionProof } from "@/lib/licence/verify";
import { TONE_CLASS, type Tone } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import type { MessageKey } from "@/i18n";
import { CHECK_ICON, CHECK_TONE, CHECKS, checkTextKey, checkVars, deriveChecks, isChamberNonLicence } from "./checks";

/** Chains this register knows by id, named in the reader's language. Any other keeps the server's name. */
const CHAIN_NAME: Record<number, MessageKey> = {
  31337: "verify.evidence.anchored.chainNames.local",
  127823: "verify.evidence.anchored.chainNames.etherlinkShadownet",
};

/** A judgement beside a fact: icon and words, never colour alone. */
function Judgement({ tone, children }: { tone: Tone; children: ReactNode }) {
  const Icon = tone === "valid" ? GlyphCheck : tone === "danger" ? GlyphCross : GlyphDash;
  return (
    <span className="inline-flex items-start gap-1.5 text-sm text-ink-2">
      <Icon aria-hidden="true" className={cn("mt-0.5 size-4 shrink-0", TONE_CLASS[tone].text)} />
      {children}
    </span>
  );
}

/**
 * One of the four parts of the evidence card: its h3 over a dotted teal rule (inset by the card
 * padding, as on a Civic card), then the content. Parts are separated by a 1px rule.
 */
function Part({ title, id, children, flush }: { title: string; id: string; children: ReactNode; flush?: boolean }) {
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-4", flush ? "pt-4 sm:pt-6" : "p-4 sm:p-6")}>
      <div className={cn(flush && "px-4 sm:px-6")}>
        <h3 id={id} className="pb-3 rule-dotted">{title}</h3>
      </div>
      {children}
    </section>
  );
}

/**
 * The evidence: one white panel with the comparison, the three
 * checks spelled out, where the record is anchored, and the exact text that was hashed. Blockchain
 * words appear only here. "Where it is anchored" names the issuing chamber, and every judgement
 * says whose wallet and whose profile it means: with two chambers, "the Chamber's" is ambiguous.
 *
 * `genuine` is the register's current record, verified on its own, when an altered file was
 * presented: it adds a second comparison for the version as it really is.
 */
export function EvidencePanel({ result, config, genuine }: { result: VerificationResult; config: PublicConfig | null; genuine: VerificationResult | null }) {
  const { t, locale } = useI18n();
  const { trust } = result;
  const none = t("verify.evidence.anchored.unavailable");
  const states = deriveChecks(result);
  const vars = checkVars(result, t);
  const { n, total } = vars;
  // The chamber whose wallet deployed the contract and whom owner() names. Set only when both agree.
  const issuer = trust.issuer;
  const chamberOf = issuer ? t(`verify.chamberOf.${issuer}`) : "";
  const recordType = (() => {
    const type = ((result.latest ?? result.presented)?.payload as { "@type"?: unknown } | null | undefined)?.["@type"];
    return typeof type === "string" ? type : null;
  })();

  const proofs: { key: string; title: string; proof: VersionProof }[] = [];
  if (result.presented) proofs.push({ key: "presented", title: t("verify.evidence.compare.presented"), proof: result.presented });
  const current = result.latest ?? genuine?.latest ?? null;
  if (current && current !== result.presented) proofs.push({ key: "current", title: t("verify.evidence.compare.current"), proof: current });
  const titled = proofs.length > 1;
  const versionOf = (v: number) => (result.totalVersions !== null ? t("common.proof.versionOf", { n: v, total: result.totalVersions }) : String(v));

  const explorer = config && result.contract ? explorerAddressUrl(config, result.contract) : null;
  const chain = config && result.chainId === config.chainId
    ? t("verify.evidence.anchored.chainValue", { name: CHAIN_NAME[config.chainId] ? t(CHAIN_NAME[config.chainId]) : config.chainName, id: config.chainId })
    : result.chainId !== null ? String(result.chainId) : none;

  let profile: { tone: Tone; text: string } | null = null;
  if (trust.profileId) {
    if (!trust.profileTrusted) profile = { tone: "danger", text: issuer ? t("verify.evidence.anchored.profileOther", { chamberOf }) : t("verify.evidence.anchored.profileOtherUnknown") };
    else if (trust.profileVerified === true) profile = { tone: "valid", text: t("verify.evidence.anchored.profileVerified", { chamberOf }) };
    else if (trust.profileVerified === false) profile = { tone: "danger", text: t("verify.evidence.anchored.profileUnverified") };
    else profile = { tone: "neutral", text: t("verify.evidence.anchored.profileUnchecked") };
  }

  const checkDetail = (name: (typeof CHECKS)[number]) => {
    const state = states[name];
    if (state !== "ok") return result.reason !== "ok" ? t(`common.reason.${result.reason}`) : null;
    if (name === "found") return t("verify.evidence.checks.found", { n, total });
    if (name === "unchanged") return t("verify.evidence.checks.unchanged", { index: n - 1 });
    if (isChamberNonLicence(result)) return t("verify.evidence.checks.issuerNotLicence", { chamberOf, type: recordType ?? "—" });
    return t("verify.evidence.checks.issuer", { chamberOf, type: recordType ?? "" });
  };

  // The record's @type judged against the anchoring chamber's type: only once the record is known to be that chamber's.
  let typeJudgement: { tone: Tone; text: string } | null = null;
  if (recordType && issuer && trust.profileTrusted) {
    typeJudgement = issuerOfType(recordType) === issuer
      ? { tone: result.licence ? "valid" : "neutral", text: t("verify.evidence.anchored.typeOf", { chamberOf }) }
      : { tone: "danger", text: t("verify.evidence.anchored.typeNotOf", { chamberOf }) };
  }

  return (
    <Panel raised flush className="divide-y divide-line">
      <Part id="ev-compare" title={t("verify.evidence.compare.title")}>
        {proofs.length === 0 ? (
          <p className="text-ink-2">{t("verify.evidence.compare.none")}</p>
        ) : (
          <div className="flex flex-col gap-6">
            {proofs.map(({ key, title, proof }) => (
              <div key={key} className="flex min-w-0 flex-col gap-3">
                {titled && (
                  <p className="font-semibold text-ink">
                    {title}
                    <span className="font-normal text-ink-3"> · {versionOf(proof.version)}</span>
                  </p>
                )}
                <FingerprintCompare computed={proof.computed} onChain={proof.onChain} version={proof.version} registryClaim={proof.registryClaim} />
              </div>
            ))}
          </div>
        )}
      </Part>

      <Part id="ev-checks" title={t("verify.evidence.checks.title")}>
        <ol role="list" className="flex flex-col gap-4">
          {CHECKS.map((name, i) => {
            const state = states[name];
            const Icon = CHECK_ICON[state];
            const detail = checkDetail(name);
            return (
              <li key={name} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2">
                <span aria-hidden="true" className="pt-0.5 font-bold text-accent-ink tabular-nums">{i + 1}</span>
                <div className="flex flex-col gap-1">
                  <p className="flex items-start gap-2 font-semibold text-ink">
                    <Icon aria-hidden="true" className={cn("mt-1 size-4 shrink-0", TONE_CLASS[CHECK_TONE[state]].text)} />
                    {t(checkTextKey(result, name, state), vars)}
                  </p>
                  {detail && <p className="max-w-[68ch] text-sm text-ink-2">{detail}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      </Part>

      <Part id="ev-anchored" title={t("verify.evidence.anchored.title")} flush>
        <DetailList>
          <DetailRow label={t("common.field.issuer")}>
            {issuer && ((trust.profileTrusted && trust.profileVerified === true) || isChamberNonLicence(result)) ? (
              t(`common.issuer.${issuer}.full`)
            ) : result.contract && trust.owner !== null ? (
              <Judgement tone={result.verdict === "untrusted" ? "danger" : "neutral"}>{t("verify.evidence.anchored.issuerUnknown")}</Judgement>
            ) : none}
          </DetailRow>
          <DetailRow label={t("common.proof.tarId")}>
            <MonoValue value={result.tarId} what={t("verify.evidence.copy.tarId")} />
          </DetailRow>
          <DetailRow label={t("common.proof.version")}>
            <span className="tabular-nums">{result.totalVersions !== null ? versionOf(n) : none}</span>
          </DetailRow>
          <DetailRow label={t("common.proof.contract")}>
            {result.contract ? (
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <MonoValue value={result.contract} what={t("verify.evidence.copy.contract")} />
                {explorer && (
                  <a href={explorer} target="_blank" rel="noreferrer" className="link inline-flex min-h-11 items-center gap-1 text-sm sm:min-h-6">
                    {t("common.proof.explorer")}
                    <ArrowUpRight aria-hidden="true" className="size-4" strokeWidth={1.75} />
                  </a>
                )}
              </span>
            ) : none}
          </DetailRow>
          <DetailRow label={t("common.proof.chain")}>{chain}</DetailRow>
          <DetailRow label={t("verify.evidence.anchored.deployedBy")}>
            {result.contract && trust.owner !== null ? (
              <Judgement tone={trust.deployedAtNonce !== null ? "valid" : "danger"}>
                {trust.deployedAtNonce === null
                  ? t("verify.evidence.anchored.notDeployed")
                  : issuer
                    ? t("verify.evidence.anchored.deployed", { chamberOf, nonce: trust.deployedAtNonce })
                    : t("verify.evidence.anchored.deployedSome", { nonce: trust.deployedAtNonce })}
              </Judgement>
            ) : none}
          </DetailRow>
          <DetailRow label={t("common.proof.owner")}>
            {trust.owner ? (
              <span className="flex flex-col items-start gap-1">
                <MonoValue value={trust.owner} what={t("verify.evidence.copy.owner")} />
                <Judgement tone={trust.ownerTrusted ? "valid" : "danger"}>
                  {trust.ownerTrusted && issuer
                    ? t("verify.evidence.anchored.ownerTrusted", { chamberOf })
                    : t(trust.deployedAtNonce !== null ? "verify.evidence.anchored.ownerMismatch" : "verify.evidence.anchored.ownerUntrusted")}
                </Judgement>
              </span>
            ) : none}
          </DetailRow>
          <DetailRow label={t("common.field.@context")}>
            {trust.profileId && profile ? (
              <span className="flex flex-col items-start gap-1">
                <MonoValue value={trust.profileId} what={t("verify.evidence.copy.profile")} />
                <Judgement tone={profile.tone}>{profile.text}</Judgement>
                {trust.issuerName && <span className="text-sm text-ink-2">{trust.issuerName[locale]}</span>}
              </span>
            ) : none}
          </DetailRow>
          <DetailRow label={t("common.field.@type")}>
            {recordType ? (
              <span className="flex flex-col items-start gap-1">
                <span translate="no" className="hash text-ink-2">{recordType}</span>
                {typeJudgement && <Judgement tone={typeJudgement.tone}>{typeJudgement.text}</Judgement>}
              </span>
            ) : none}
          </DetailRow>
          <DetailRow label={t("verify.evidence.anchored.readThrough")}>
            {result.rpcUrl ? (
              <span className="flex flex-col items-start gap-1">
                <MonoValue value={result.rpcUrl} />
                {config && <span className="text-sm text-ink-2">{t(config.rpcRelayed ? "verify.evidence.anchored.relayed" : "verify.evidence.anchored.direct")}</span>}
              </span>
            ) : none}
          </DetailRow>
        </DetailList>
      </Part>

      {proofs.length > 0 && (
        <Part id="ev-canonical" title={t("verify.evidence.canonical.title")}>
          {proofs.map(({ key, title, proof }) => (
            <div key={key} className="flex min-w-0 flex-col gap-2">
              {titled && <p className="font-semibold text-ink">{title}<span className="font-normal text-ink-3"> · {versionOf(proof.version)}</span></p>}
              <div className="overflow-hidden rounded-md border border-line-strong bg-sunken">
                <div className="flex items-center justify-between gap-3 border-b border-line-strong bg-surface py-1 pr-1 pl-3">
                  <span className="type-caption font-normal text-ink-3 tabular-nums">{t("verify.evidence.canonical.meta", { bytes: proof.bytes })}</span>
                  <CopyButton value={proof.canonical} what={t("verify.evidence.canonical.copy")} />
                </div>
                <pre
                  tabIndex={0}
                  role="region"
                  aria-label={t("verify.evidence.canonical.label", { version: proof.version })}
                  translate="no"
                  className="hash max-h-60 overflow-auto p-3 text-ink-2 break-all whitespace-pre-wrap"
                >
                  {proof.canonical}
                </pre>
              </div>
            </div>
          ))}
        </Part>
      )}
    </Panel>
  );
}
