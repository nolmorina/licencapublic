"use client";

import { useTabTitle } from "@/components/shared/tab-title";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, Download } from "lucide-react";
import { GlyphAltered, GlyphCheck, GlyphCross } from "@/components/shared/status-glyphs";
import { HashSeal } from "@/components/shared/hash-seal";
import { Band, Notice, Page, Section } from "@/components/shared/layout";
import { VersionTimeline } from "@/components/timeline/version-timeline";
import { Button, buttonVariants } from "@/components/ui/button";
import type { Translate } from "@/i18n";
import { useI18n } from "@/i18n/provider";
import type { Health, PublicConfig } from "@/lib/api-types";
import { certificatePath, getConfig, getHealth, verifyInBrowser } from "@/lib/client/api";
import { presentationInBrowser } from "@/lib/client/holder-key-api";
import { presentationNeedsCaution, type PresentationCheck } from "@/lib/licence/holder-key";
import {
  ISSUER_IDS, issuerOfLicence, issuerOfNumber, issuerOfType, licencePayloadSchema, toCredentialFile, todayDate,
  type IssuerId, type LicencePayload,
} from "@/lib/licence/types";
import type { Verdict, VerdictReason, VerificationResult } from "@/lib/licence/verify";
import { TONE_CLASS, VERDICT_LOOK } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import { CheckList, deriveChecks, isChamberNonLicence } from "./checks";
import { EvidencePanel } from "./evidence-panel";
import { LicencePass, PassSkeleton, type PassField } from "./licence-pass";
import { clearPresented, readPresented } from "./presented-store";
import { TamperDemo } from "./tamper-demo";
import { WithdrawalEvidence, WithdrawalNotice } from "./withdrawal-notice";

/** Timing of the one orchestrated moment. */
const FIRST_TICK_MS = 260;
const TICK_MS = 240;
const SETTLE_MS = 180;

/** Verdicts where the record is the issuing Chamber's own and unaltered: the pass may be shown. */
const AUTHENTIC: ReadonlySet<Verdict> = new Set(["valid", "not_yet_valid", "expired", "suspended", "revoked"]);

interface Outcome {
  key: string;
  result: VerificationResult;
  config: PublicConfig | null;
  /** How many of the three checks have turned into their outcome. */
  ticked: number;
  /** The sequence is over: the word and the pass are shown. */
  done: boolean;
}

/** The check itself failed to run (for example this site's own API is down): never authentic. */
function couldNotRun(tarId: string): VerificationResult {
  return {
    verdict: "unverifiable", reason: "unexpected", tarId,
    chainId: null, contract: null, totalVersions: null,
    latest: null, presented: null, presentedSuperseded: false, licence: null, withdrawal: null,
    trust: { owner: null, deployedAtNonce: null, ownerTrusted: false, issuer: null, profileId: null, profileTrusted: false, profileVerified: null, issuerName: null },
    rpcUrl: "", checkedAt: new Date().toISOString(),
  };
}

/** Unverifiable for a reason no service status explains, and that trying again will not change. */
const SERVICES_IRRELEVANT: ReadonlySet<VerdictReason> = new Set(["wrong_chain", "number_mismatch"]);

/** The headline word and sentence: the verdict's, except for a Chamber's record that is not a licence. */
function useHeadline(result: VerificationResult | null) {
  const { t, date } = useI18n();
  if (!result) return { word: "", sentence: t("verify.result.checkingLead") };
  const { verdict, licence } = result;
  if (isChamberNonLicence(result) && result.trust.issuer) {
    return {
      word: t("verify.result.notALicence.title"),
      sentence: t("verify.result.notALicence.body", { issuer: t(`common.issuer.${result.trust.issuer}.name`) }),
    };
  }
  return {
    word: t(`common.verdict.${verdict}`),
    sentence: t(`common.verdictDetail.${verdict}`, { date: licence ? date(verdict === "not_yet_valid" ? licence.validFrom : licence.validUntil) : "" }),
  };
}

/** A service the check itself needed and did not get an answer from, by the reason it gives. */
const CHAIN_NOT_REACHED: ReadonlySet<VerdictReason> = new Set(["rpc_unreachable"]);
const STORE_NOT_REACHED: ReadonlySet<VerdictReason> = new Set(["registry_unreachable", "superseded_unreadable"]);

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * `expectedNumber`: the licence number the check began from (a typed lookup, `?n=`), or null. When
 * set, a verified licence with another number ends as `unverifiable` / `number_mismatch`.
 */
export function VerdictView({ id, expectedNumber = null, initialProofOpen }: { id: string; expectedNumber?: string | null; initialProofOpen: boolean }) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [health, setHealth] = useState<{ key: string; health: Health } | null>(null);
  const [genuine, setGenuine] = useState<{ key: string; result: VerificationResult } | null>(null);
  const [presence, setPresence] = useState<{ key: string; check: PresentationCheck } | null>(null);
  const [proofOpen, setProofOpen] = useState(initialProofOpen);
  const evidenceRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef(false);

  const key = `${id}#${attempt}`;
  const current = outcome?.key === key ? outcome : null;

  useEffect(() => {
    let live = true;
    const timers: number[] = [];
    void (async () => {
      const presented = readPresented(id);
      const [result, config] = await Promise.all([
        verifyInBrowser(id, presented, expectedNumber).catch(() => couldNotRun(id)),
        getConfig().catch(() => null),
      ]);
      if (!live) return;
      const instant = reducedMotion();
      setOutcome({ key, result, config, ticked: instant ? 3 : 0, done: instant });
      if (!instant) {
        const set = (patch: Partial<Outcome>) => setOutcome((o) => (o && o.key === key ? { ...o, ...patch } : o));
        for (let i = 1; i <= 3; i += 1) timers.push(window.setTimeout(() => set({ ticked: i }), FIRST_TICK_MS + (i - 1) * TICK_MS));
        timers.push(window.setTimeout(() => set({ done: true }), FIRST_TICK_MS + 2 * TICK_MS + SETTLE_MS));
      }
      // Shown from the holder's phone (`?t=&s=`)? Checked here, only for a licence that verified as a
      // Chamber's own, and separately from the verdict, which it never changes.
      if (AUTHENTIC.has(result.verdict) && /[?&](t|s)=/.test(window.location.search)) {
        const check = await presentationInBrowser(result, window.location.search).catch((): PresentationCheck => ({ status: "no_key" }));
        if (live) setPresence({ key, check });
      }
      if (result.verdict === "unverifiable" && !SERVICES_IRRELEVANT.has(result.reason)) {
        const now = await getHealth().catch(() => null);
        if (live && now) setHealth({ key, health: now });
      }
      // An altered file: check the register's own record too, to show which entries differ.
      if (result.verdict === "tampered" && presented && !result.latest) {
        const own = await verifyInBrowser(id).catch(() => null);
        if (live && own?.licence && own.latest?.match) setGenuine({ key, result: own });
      }
    })();
    return () => {
      live = false;
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [id, key, expectedNumber]);

  const result = current?.result ?? null;
  const done = current?.done ?? false;
  const { word } = useHeadline(result);

  // The page title names the outcome once it is known.
  // Held through useTabTitle, so a site-language switch (which rewrites the page's own title) does not lose it.
  const outcomeTitle = !done || !result ? null
    : result.licence ? t("verify.result.documentTitle", { verdict: word, name: result.licence.holderName, number: result.licence.licenceNumber }) : word;
  useTabTitle(outcomeTitle ? `${outcomeTitle} · ${t("common.brand.name")}` : null);

  // Opened by ?proof=1: bring the evidence into view once, without smooth scrolling under reduced motion.
  useEffect(() => {
    if (!done || !initialProofOpen || scrolled.current) return;
    scrolled.current = true;
    evidenceRef.current?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  }, [done, initialProofOpen]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const withoutFile = useCallback(() => {
    clearPresented(id);
    setAttempt((n) => n + 1);
  }, [id]);

  const toggleProof = useCallback(() => {
    setProofOpen((open) => {
      const next = !open;
      const url = new URL(window.location.href);
      if (next) url.searchParams.set("proof", "1");
      else url.searchParams.delete("proof");
      window.history.replaceState(null, "", url);
      return next;
    });
  }, []);

  // The services matter only when something could not be reached; not for another network or another number.
  const services = result?.verdict === "unverifiable" && !SERVICES_IRRELEVANT.has(result.reason) && health?.key === key ? health.health : null;
  const genuineResult = genuine?.key === key ? genuine.result : null;
  const hasEvidence = !!result && (result.latest !== null || result.presented !== null || result.totalVersions !== null);
  const evidenceShown = done && proofOpen && hasEvidence && result !== null;
  const tamperable = result?.licence && result.latest?.match ? { licence: result.licence, proof: result.latest } : null;
  // The history is the Chamber's own audit trail, so it is shown only for a record verified as the
  // Chamber's and unaltered. Its entries check each version's hash against the contract but not who
  // deployed the contract: under "untrusted" a forger's own contract would show every version as
  // matching, and under "tampered" the trail would sit beside a verdict that says it cannot be
  // trusted. A withdrawn record's versions are not served at all.
  const hasHistory = done && !!result && result.totalVersions !== null && AUTHENTIC.has(result.verdict);

  const history = hasHistory ? (
    <Section id="history-title" title={t("verify.result.history.title")}>
      <VersionTimeline tarId={result.tarId} refreshKey={attempt} />
    </Section>
  ) : null;

  // Civic rhythm (usa.gov): the answer on white; the evidence and the tamper demonstration on the
  // pale teal band as white cards; the history back on white.
  return (
    <>
      <Page className={evidenceShown ? "flex-none" : undefined}>
        <Hero
          result={result}
          ticked={current?.ticked ?? 0}
          done={done}
          services={services}
          genuine={genuineResult}
          presence={presence?.key === key ? presence.check : null}
          proofOpen={proofOpen}
          hasEvidence={hasEvidence}
          onToggleProof={toggleProof}
          onRetry={retry}
          onWithoutFile={withoutFile}
        />
        {!evidenceShown && history}
      </Page>

      {evidenceShown && (
        <>
          <Band>
            <div ref={evidenceRef} id="evidence" className="flex scroll-mt-6 flex-col gap-10 sm:gap-14">
              {result.verdict === "withdrawn" ? (
                <Section id="evidence-title" title={t("verify.result.withdrawn.evidenceTitle")} lead={t("verify.result.withdrawn.evidenceLead")}>
                  <WithdrawalEvidence result={result} />
                </Section>
              ) : (
              <Section
                id="evidence-title"
                title={t(AUTHENTIC.has(result.verdict) ? "verify.evidence.title" : "verify.evidence.titleFailed")}
                lead={t("verify.evidence.lead")}
              >
                <EvidencePanel result={result} config={current?.config ?? null} genuine={genuineResult} />
              </Section>
              )}
              {tamperable && (
                <Section id="tamper-title" title={t("verify.tamper.title")} lead={t("verify.tamper.lead")}>
                  <TamperDemo key={tamperable.proof.computed} payload={tamperable.licence} proof={tamperable.proof} verdict={result.verdict} />
                </Section>
              )}
            </div>
          </Band>
          {history && <Page>{history}</Page>}
        </>
      )}
    </>
  );
}

/**
 * Whose record store matters for a check that could not be completed: the chamber that anchored
 * the record when that is known, else the chamber a presented file names (by its type or number),
 * else both.
 */
function concernedIssuers(result: VerificationResult): readonly IssuerId[] {
  if (result.trust.issuer) return [result.trust.issuer];
  const payload = (result.presented ?? result.latest)?.payload as { "@type"?: unknown; licenceNumber?: unknown } | undefined;
  const named = issuerOfType(payload?.["@type"]) ?? (typeof payload?.licenceNumber === "string" ? issuerOfNumber(payload.licenceNumber) : null);
  return named ? [named] : ISSUER_IDS;
}

/**
 * The services list under "Could not be checked". The status comes from the server (`/api/health`),
 * but the check ran in this browser: when the reason names a service this browser did not get an
 * answer from, that row says so even if the server reaches it, so the list never contradicts the
 * reason above it.
 */
function serviceRows(result: VerificationResult, services: Health, t: Translate): { label: string; ok: boolean; text: string }[] {
  const notHere = t("verify.result.services.notReachedHere");
  const storeMissed = STORE_NOT_REACHED.has(result.reason);
  const chainMissed = CHAIN_NOT_REACHED.has(result.reason);
  return [
    ...concernedIssuers(result).map((issuer) => {
      const up = services.registries[issuer];
      return {
        label: t("verify.result.services.storeOf", { chamberOf: t(`verify.chamberOf.${issuer}`) }),
        ok: up && !storeMissed,
        text: !up ? t("verify.result.services.unreachable") : storeMissed ? notHere : t("verify.result.services.reachable"),
      };
    }),
    {
      label: t("verify.result.services.ledger"),
      ok: services.chain && services.chainMatches && !chainMissed,
      text: !services.chain
        ? t("verify.result.services.unreachable")
        : chainMissed ? notHere
        : services.chainMatches ? t("verify.result.services.reachable") : t("verify.result.services.otherNetwork"),
    },
  ];
}

/** Field-by-field difference between what a file claims and the register's record, as display values. */
function useDiffs(claim: LicencePayload | null, genuine: LicencePayload | null): Partial<Record<PassField, string>> | undefined {
  const { t, date } = useI18n();
  if (!claim || !genuine) return undefined;
  const out: Partial<Record<PassField, string>> = {};
  if (claim.holderName !== genuine.holderName) out.holderName = genuine.holderName;
  if (claim.profession !== genuine.profession) out.profession = t(`common.profession.${genuine.profession}`);
  if (claim.specialty !== genuine.specialty) out.specialty = genuine.specialty ? t(`common.specialty.${genuine.specialty}`) : t("verify.result.pass.none");
  if (claim.licenceNumber !== genuine.licenceNumber) out.licenceNumber = genuine.licenceNumber;
  if (claim.validFrom !== genuine.validFrom) out.validFrom = date(genuine.validFrom);
  if (claim.validUntil !== genuine.validUntil) out.validUntil = date(genuine.validUntil);
  if (claim.status !== genuine.status) out.status = t(`common.status.${genuine.status}`);
  return out;
}

/**
 * The answer. Desktop: seal, word, sentence, checks, actions and
 * the checked-at line in 7 columns; the pass in 5. Phone: seal and word in one row, the sentence,
 * the pass, then the checks. While checking, this IS the loading state: the seal draws, the checks
 * tick one after another, then the word and the pass rise in.
 */
/**
 * The answer's action buttons may wrap their label instead of widening the page: with WCAG text
 * spacing in Albanian, "Shkarko skedarin e licencës" alone is wider than a 320px screen (1.4.12).
 * At normal spacing every label fits on one line and the button stays 40px tall.
 */
const ACTION = "h-auto min-h-10 whitespace-normal py-2 text-center";

function Hero({
  result, ticked, done, services, genuine, presence, proofOpen, hasEvidence, onToggleProof, onRetry, onWithoutFile,
}: {
  result: VerificationResult | null;
  ticked: number;
  done: boolean;
  services: Health | null;
  genuine: VerificationResult | null;
  presence: PresentationCheck | null;
  proofOpen: boolean;
  hasEvidence: boolean;
  onToggleProof: () => void;
  onRetry: () => void;
  onWithoutFile: () => void;
}) {
  const { t, date, dateTime } = useI18n();
  const verdict = result?.verdict ?? null;
  const look = verdict ? VERDICT_LOOK[verdict] : null;
  const tone = look?.tone ?? "neutral";
  const authentic = verdict !== null && AUTHENTIC.has(verdict);
  const licence = result?.licence ?? null;

  // What an altered file says, read only to show it as unconfirmed.
  const claimSource = verdict === "tampered" ? (result?.presented ?? result?.latest)?.payload : undefined;
  const claimParse = claimSource !== undefined ? licencePayloadSchema.safeParse(claimSource) : null;
  const claim = claimParse?.success ? claimParse.data : null;
  const diffs = useDiffs(claim, genuine?.licence ?? null);

  const { word, sentence } = useHeadline(result);
  // A Chamber's record that is not a licence: the sentence already says so.
  const reason = result && result.reason !== "ok" && !isChamberNonLicence(result) ? t(`common.reason.${result.reason}`) : null;
  const passed = result ? Object.values(deriveChecks(result)).filter((s) => s === "ok").length : 0;

  const strip = (() => {
    if (!licence) return "";
    const eventDate = date(todayDate(new Date(licence.event.date)));
    const why = licence.event.reason ? ` · ${t(`common.eventReason.${licence.event.reason}`)}` : "";
    switch (verdict) {
      case "suspended": return `${t("verify.result.pass.suspended", { date: eventDate })}${why}`;
      case "revoked": return `${t("verify.result.pass.revoked", { date: eventDate })}${why}`;
      case "expired": return t("verify.result.pass.expired", { date: date(licence.validUntil) });
      case "not_yet_valid": return t("verify.result.pass.notYetValid", { date: date(licence.validFrom) });
      default: return t("verify.result.pass.issuedBy", { issuer: t(`common.issuer.${result?.trust.issuer ?? issuerOfLicence(licence)}.name`) });
    }
  })();

  const download = () => {
    if (!result?.latest || !licence) return;
    const file = toCredentialFile(result.tarId, result.latest.version, result.latest.payload);
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `licence-${licence.licenceNumber}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const pass = authentic && licence ? (
    <div className="rise-in flex flex-col gap-3 [animation-delay:60ms]">
      <LicencePass licence={licence} tone={tone} strip={strip} stripIcon={look?.icon} />
      {/* The check proves the licence, not the person showing it, unless the holder's own phone signed the code just now. */}
      {presence?.status === "verified" ? (
        <Notice tone="valid" title={t("verify.result.presence.title")}>
          {presence.secondsAgo === 0 ? t("verify.result.presence.bodyNow") : t("verify.result.presence.body", { n: presence.secondsAgo })}
        </Notice>
      ) : (
        <>
          <Notice tone="neutral" title={t("verify.result.identity.title")}>{t("verify.result.identity.body")}</Notice>
          {presence && presentationNeedsCaution(presence) && <p className="text-sm text-ink-2">{t("verify.result.presence.caution")}</p>}
          {presence?.status === "unchecked" && <p className="text-sm text-ink-2">{t("verify.result.presence.unchecked")}</p>}
        </>
      )}
    </div>
  ) : claim ? (
    <div className="rise-in flex flex-col gap-3 [animation-delay:60ms]">
      <LicencePass licence={claim} label={t("verify.result.claim.label")} tone="danger" unconfirmed differs={diffs} stripIcon={GlyphAltered} strip={t("verify.result.pass.unconfirmed")} />
      <p className="type-caption font-normal text-ink-3">{t("verify.result.claim.note")}</p>
    </div>
  ) : null;

  const presented = result?.presented ?? null;

  return (
    <div className="grid gap-y-6 lg:grid-cols-12 lg:grid-rows-[auto_auto_1fr] lg:gap-x-6">
      {/* Seal, word, sentence. */}
      <div className="flex flex-col gap-4 lg:col-span-7">
        <div className="flex items-center gap-4 lg:flex-col lg:items-start lg:gap-4">
          {[88, 112].map((size) => (
            <HashSeal
              key={`${size}-${result ? `${result.tarId}-${result.checkedAt}` : "checking"}`}
              hash={result && authentic ? (result.latest?.computed ?? null) : null}
              tone={result ? tone : "neutral"}
              size={size}
              icon={look?.icon}
              animate={authentic}
              decorative
              className={size === 88 ? "lg:hidden" : "max-lg:hidden"}
            />
          ))}
          {done && verdict ? (
            <h1 className={`type-display-xl rise-in min-w-0 [overflow-wrap:anywhere] ${TONE_CLASS[tone].text}`}>{word}</h1>
          ) : (
            <h1 className="type-display-xl min-w-0 text-ink-3">
              <span aria-hidden="true">{t("verify.result.checkingShort")}</span>
              <span className="sr-only">{t("verify.result.checking")}</span>
            </h1>
          )}
        </div>
        <p className={`type-body-lg max-w-[68ch] ${done ? "rise-in text-ink-2" : "text-ink-3"}`} aria-hidden={!done || undefined}>
          {done ? sentence : t("verify.result.checkingLead")}
        </p>
        {/* The only live region: the final answer, once. */}
        <p role="status" aria-live="polite" className="sr-only">
          {done && verdict ? `${word}. ${sentence}` : ""}
        </p>
      </div>

      {/* The pass. Phone: straight after the sentence; desktop: the right 5 columns. */}
      {(!done || pass) && (
        <div className="lg:col-span-5 lg:col-start-8 lg:row-span-3 lg:row-start-1">
          {done ? pass : <PassSkeleton />}
        </div>
      )}

      {/* A withdrawn record: the notice replaces the three checks, which are about the record's content. */}
      {done && verdict === "withdrawn" && result ? (
        <div className="rise-in lg:col-span-7 lg:col-start-1"><WithdrawalNotice result={result} /></div>
      ) : (
        <CheckList result={result} ticked={ticked} hidden={!done} className="lg:col-span-7 lg:col-start-1" />
      )}

      {/* Everything that follows the answer. */}
      <div className={cn("flex flex-col gap-6 lg:col-span-7 lg:col-start-1", !done && "invisible")} aria-hidden={!done || undefined}>
        {done && result && (
          <>
            {reason && !authentic && verdict !== "not_found" && verdict !== "withdrawn" && <p className="max-w-[68ch] text-ink-2">{reason}</p>}
            {verdict === "not_found" && <p className="max-w-[68ch] text-ink-2">{t("verify.result.notFoundHint")}</p>}

            {services && (
              <Notice tone="neutral" title={t("verify.result.services.title")}>
                <ul role="list" className="flex flex-col gap-1">
                  {serviceRows(result, services, t).map(({ label, ok, text }) => {
                    const Icon = ok ? GlyphCheck : GlyphCross;
                    return (
                      <li key={label} className="flex items-start gap-2">
                        <Icon aria-hidden="true" className={cn("mt-1 size-4 shrink-0", TONE_CLASS[ok ? "valid" : "danger"].text)} />
                        <span>{label}: <span className="font-semibold text-ink">{text}</span></span>
                      </li>
                    );
                  })}
                </ul>
              </Notice>
            )}

            {presented && verdict !== "tampered" && (
              result.presentedSuperseded ? (
                <Notice
                  tone="caution"
                  title={t("verify.result.presented.supersededTitle")}
                  actions={<Button type="button" variant="secondary" size="sm" onClick={onWithoutFile}>{t("verify.result.presented.discard")}</Button>}
                >
                  {t("verify.result.presented.supersededBody", { version: presented.version, total: result.totalVersions ?? presented.version })}
                </Notice>
              ) : (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-ink-2">
                  <span>{t("verify.result.presented.current")}</span>
                  <Button type="button" variant="link" onClick={onWithoutFile}>{t("verify.result.presented.discard")}</Button>
                </div>
              )
            )}

            <nav aria-label={t("verify.result.actions.label")} className="no-print flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              {verdict === "unverifiable" && !SERVICES_IRRELEVANT.has(result.reason) && (
                <Button type="button" className={ACTION} onClick={onRetry}>{t("common.action.retry")}</Button>
              )}
              {(verdict === "not_found" || SERVICES_IRRELEVANT.has(result.reason)) && (
                <Link href="/" className={cn(buttonVariants(), ACTION)}>{t("verify.result.actions.checkAnother")}</Link>
              )}
              {claim && presented && (
                <Button type="button" variant="secondary" className={ACTION} onClick={onWithoutFile}>{t("verify.result.presented.discard")}</Button>
              )}
              {authentic && licence && (
                <Link href={certificatePath(result.tarId)} className={cn(buttonVariants({ variant: "secondary" }), ACTION)}>
                  {t("verify.result.actions.certificate")}
                </Link>
              )}
              {hasEvidence && (
                <Button type="button" variant="ghost" className={ACTION} aria-expanded={proofOpen} aria-controls={proofOpen ? "evidence" : undefined} onClick={onToggleProof}>
                  {t(proofOpen ? "verify.result.actions.hideEvidence" : "verify.result.actions.showEvidence")}
                  <ChevronDown data-icon="inline-end" aria-hidden="true" strokeWidth={1.75} className={cn("transition-transform duration-200", proofOpen && "rotate-180")} />
                </Button>
              )}
              {authentic && licence && result.latest && (
                <Button type="button" variant="ghost" className={ACTION} onClick={download}>
                  <Download data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />
                  {t("verify.result.actions.download")}
                </Button>
              )}
            </nav>

            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 type-caption font-normal text-ink-3">
              <span>{t("verify.result.checkedAt", { dateTime: dateTime(result.checkedAt) })}</span>
              {verdict !== "withdrawn" && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t("verify.result.checksPassed", { n: passed })}</span>
                </>
              )}
              {verdict !== "not_found" && !SERVICES_IRRELEVANT.has(result.reason) && (
                <>
                  <span aria-hidden="true">·</span>
                  {/* Padding lifts the target to 28px; the negative margin keeps the line's height (2.5.8). */}
                  <Link href="/" className="link -my-1 py-1">{t("verify.result.actions.checkAnother")}</Link>
                </>
              )}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
