"use client";

/**
 * /c/[id]: the public check of a certificate of good standing.
 *
 * The key is read from the link's fragment (`#k=`) in this browser only. A fragment never reaches a
 * server, and nothing here logs, stores or sends the key: it goes to `verifyStandingInBrowser`, which
 * decrypts with WebCrypto locally, and into the printed sheet's QR code.
 *
 * Two languages on one page: the page chrome (buttons, the evidence) follows the site language
 * (`useI18n`); everything the certificate SAYS (verdict, statement, particulars, the printed sheet)
 * follows the document language chosen here, German, English or Albanian (`docText`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, Printer } from "lucide-react";
import { HashSeal } from "@/components/shared/hash-seal";
import { Band, DetailList, DetailRow, Notice, Page, PageHeader, Panel, Section } from "@/components/shared/layout";
import {
  GlyphAltered, GlyphCheck, GlyphExpired, GlyphNotFound, GlyphRevoked, GlyphUnverifiable, GlyphUntrusted, GlyphValid, type StatusIcon,
} from "@/components/shared/status-glyphs";
import { Button, buttonVariants } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { getConfig, verifyPath, verifyStandingInBrowser } from "@/lib/client/api";
import { standingLink, type StandingReason, type StandingResult } from "@/lib/licence/standing";
import { recipientById } from "@/lib/licence/standing-recipients";
import { TONE_CLASS, VERDICT_LOOK, type Tone } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import { docText, type DocKey, type DocText } from "./doc-text";
import { StandingEvidence } from "./standing-evidence";
import { certificateRows, measureLine, measuresNoticeTitle, type CertificateFacts } from "./standing-fields";
import {
  DOC_LANGUAGES, DOC_LANGUAGE_NAMES, chooseDocLanguage, keyFromHash, kosovoDay, statedMeasures, type DocLanguage, type StatedMeasure,
} from "./standing-model";
import { StandingSheet } from "./standing-sheet";
import { useTabTitle } from "@/components/shared/tab-title";
import { printSheet } from "@/components/shared/print-sheet";

/** Print only the sheet, one A4 page edge to edge (the holder letter's rules). */
const PRINT_CSS = `
@page { size: A4; margin: 0; }
/* Safari only: WebKit's print dialog draws a page that sets its own margins shifted up by the printer's
   top margin, so the head of the sheet is cut off (seen 2026-11-29, Safari 27). The margins are left to
   the printer instead, and the sheet is set at 170mm wide (same proportions, see the end of this
   block) so that it fits inside any printer's margins: at 210mm it ran onto a second page. */
@supports (font: -apple-system-body) { @page { margin: auto; } }
@media print {
  html, body { height: auto !important; min-height: 0 !important; background: #fff !important; }
  body, main { display: block !important; }
  main > div { padding: 0 !important; gap: 0 !important; }
  [data-sheet="standing"] { width: 210mm !important; height: 296.8mm !important; overflow: hidden !important; margin: 0 !important; }
}
@supports (font: -apple-system-body) {
  @media print {
    [data-sheet="standing"] { width: 170mm !important; height: 240.2mm !important; margin: 0 auto !important; }
  }
}
/* On screen the sheet is laid out but out of sight, never display:none: Safari crashed when the sheet
   (sized with container-query units) was laid out for the first time inside its print preview
   (2026-11-29). A box of no size at the page's top left clips it, so it adds no height and no
   scrollbar; visibility:hidden keeps it from the keyboard and from screen readers. Screen only, so
   in print the sheet is back in the flow, visible, at the sizes set above. */
@media screen {
  [data-sheet-stage="standing"] { position: absolute; top: 0; left: 0; width: 0; height: 0; overflow: hidden; visibility: hidden; pointer-events: none; }
  [data-sheet-stage="standing"] > [data-sheet="standing"] { width: 210mm; }
}
`;

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The verdict as shown: `current_old` is `current` issued more than three months ago. */
type Shown = StandingResult["verdict"] | "current_old";

const LOOK: Record<Exclude<Shown, "not_current">, { tone: Tone; icon: StatusIcon }> = {
  current: { tone: "valid", icon: GlyphValid },
  current_old: { tone: "caution", icon: GlyphExpired },
  cancelled: { tone: "danger", icon: GlyphRevoked },
  wrong_key: { tone: "neutral", icon: GlyphUnverifiable },
  tampered: { tone: "danger", icon: GlyphAltered },
  untrusted: { tone: "danger", icon: GlyphUntrusted },
  not_found: { tone: "neutral", icon: GlyphNotFound },
  unverifiable: { tone: "neutral", icon: GlyphUnverifiable },
};

/** Reasons that have a line of their own under the answer. */
const REASON_LINE: ReadonlySet<StandingReason> = new Set([
  "licence", "licence_other_chamber", "unknown_issuer", "unknown_context", "not_a_certificate", "unchecked", "wrong_chain",
  "rpc_unreachable", "registry_unreachable", "registry_behind", "registry_mismatch", "unexpected",
]);

/** The certificate itself is a chamber's own and unchanged: its seal may be drawn. */
const SEALED: ReadonlySet<StandingResult["verdict"]> = new Set(["current", "not_current", "cancelled"]);

/** Unverifiable for a reason that trying again will not change. */
const RETRY_USELESS: ReadonlySet<StandingReason> = new Set(["wrong_chain", "unchecked"]);

/** The check itself failed to run (for example this site's own API is down): never authentic. */
function couldNotRun(certificateId: string): StandingResult {
  return {
    verdict: "unverifiable", reason: "unexpected", certificateId, chainId: null, contract: null, version: null, issuer: null, owner: null,
    deployedAtNonce: null, recipient: null, issued: null, licenceVersion: null, cancelledAt: null, ageDays: null, olderThanThreeMonths: null,
    licenceChanged: null, licence: null, licenceVerdict: null, licenceEventDate: null, measures: null, proof: null, rpcUrl: "",
    checkedAt: new Date().toISOString(),
  };
}

interface Checked {
  key: string;
  result: StandingResult;
  /** The full link (key included) for the printed sheet; empty without a key. */
  link: string;
}

export function StandingView({ id }: { id: string }) {
  const { t, locale, dateTime } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [hashTick, setHashTick] = useState(0);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [chosen, setChosen] = useState<DocLanguage | null>(null);
  const [proofOpen, setProofOpen] = useState(false);
  const evidenceRef = useRef<HTMLDivElement>(null);
  // Set when the reader opens the evidence: it is then brought into view once (as on the licence page).
  const scrollToEvidence = useRef(false);

  // Another fragment pasted into the address bar: check again with it.
  useEffect(() => {
    const onHash = () => setHashTick((n) => n + 1);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const key = `${id}|${attempt}|${hashTick}`;
  useEffect(() => {
    let live = true;
    const secret = keyFromHash(window.location.hash);
    // The printed link uses the site's public address when one is set (as the other documents do),
    // so a sheet printed from a local address still opens for its reader.
    void Promise.all([
      verifyStandingInBrowser(id, secret).catch(() => couldNotRun(id)),
      getConfig().then((cfg) => cfg.publicBaseUrl || window.location.origin, () => window.location.origin),
    ]).then(([result, base]) => {
      if (live) setChecked({ key, result, link: secret ? standingLink(base, id, secret) : "" });
    });
    return () => { live = false; };
  }, [id, key]);

  const state = checked?.key === key ? checked : null;
  const result = state?.result ?? null;

  const recipientLanguage = result?.recipient ? recipientById(result.recipient)?.language ?? null : null;
  const lang = chosen ?? chooseDocLanguage(recipientLanguage, locale);
  const doc = useMemo(() => docText(lang), [lang]);

  const shown: Shown | null = result ? (result.verdict === "current" && result.olderThanThreeMonths ? "current_old" : result.verdict) : null;
  // What the certificate states as in force; shown only when the key opened it and its licence was found.
  const measures = useMemo(() => statedMeasures(result?.measures), [result]);
  const headline = result && shown ? headlineOf(result, shown, doc, measures.length) : null;

  // The tab title is in the SITE language (a title cannot carry its own `lang`), whatever language
  // the document is shown in, and never reads as a clean record when measures are in force.
  // The live region below says the same in the document's language.
  const siteDoc = useMemo(() => docText(locale), [locale]);
  const titleIn = (d: DocText): string | null => {
    if (!result || !shown) return null;
    const word = headlineOf(result, shown, d, measures.length).word;
    return shown === "current_old" && measures.length > 0
      ? `${word} · ${measures.length === 1 ? d.t("titleMeasuresOne") : d.t("titleMeasures", { n: measures.length })}`
      : word;
  };
  const tabTitle = titleIn(siteDoc);
  const docTitle = titleIn(doc);
  // Kept over the site's language switch, whose refresh writes the page's generic metadata title again.
  useTabTitle(tabTitle ? `${tabTitle} · ${t("common.brand.name")}` : null);

  const toggleProof = useCallback(() => {
    scrollToEvidence.current = !proofOpen;
    setProofOpen(!proofOpen);
  }, [proofOpen]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const facts: CertificateFacts | null =
    result && (result.verdict === "current" || result.verdict === "not_current") && result.licence?.licence && result.issuer && result.recipient && result.issued
      ? { issuer: result.issuer, licence: result.licence.licence, recipient: result.recipient, issued: result.issued, ageDays: result.ageDays, measures }
      : null;
  const current = result?.verdict === "current";
  const printable = current && facts !== null && state !== null && state.link !== "";
  const hasEvidence = !!result && result.proof !== null;
  const evidenceShown = hasEvidence && proofOpen;
  const licenceId = result?.licence?.tarId ?? null;

  // The evidence opens below the page, out of sight: bring it into view once it is there. Never on
  // the first render and never on closing; focus stays on the button, as on the licence page.
  useEffect(() => {
    if (!evidenceShown || !scrollToEvidence.current) return;
    scrollToEvidence.current = false;
    evidenceRef.current?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
  }, [evidenceShown]);

  return (
    <>
      <Page className={cn("print:block print:max-w-none print:p-0", evidenceShown && "flex-none")}>
        <div className="no-print contents">
          <PageHeader
            title={<Headline result={result} tone={headline?.tone ?? "neutral"} icon={headline?.icon} word={headline?.word ?? null} lang={lang} />}
            lead={
              headline ? (
                <span lang={lang} className="rise-in block">{headline.sentence}</span>
              ) : (
                <span className="text-ink-3">{t("standing.page.checking")}</span>
              )
            }
            aside={result ? <LanguageSwitch value={lang} onChange={setChosen} /> : undefined}
          />
          {/* The only live region: the final answer, once. */}
          <p role="status" aria-live="polite" className="sr-only" lang={lang}>
            {headline ? `${docTitle ?? headline.word}. ${headline.sentence}` : ""}
          </p>

          {result && (
            <div className="flex flex-col gap-4">
              {headline?.reason && <p className="max-w-[68ch] text-ink-2" lang={lang}>{headline.reason}</p>}
              {current && facts && facts.measures.length > 0 && <MeasuresNotice measures={facts.measures} doc={doc} />}
              <nav aria-label={t("standing.page.actionsLabel")} className="flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                {result.verdict === "unverifiable" && !RETRY_USELESS.has(result.reason) && (
                  <Button type="button" onClick={retry}>{t("common.action.retry")}</Button>
                )}
                {result.verdict === "not_found" && (
                  <Link href="/" className={buttonVariants()}>{t("standing.page.checkLicence")}</Link>
                )}
                {printable && (
                  <Button type="button" variant="secondary" onClick={() => printSheet(document.querySelector<HTMLElement>('[data-sheet-stage="standing"] > [data-sheet="standing"]'))}>
                    <Printer data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />
                    {t("common.action.print")}
                  </Button>
                )}
                {result.verdict === "not_current" && licenceId && (
                  <Link href={verifyPath(licenceId)} className={buttonVariants({ variant: "secondary" })}>{t("standing.page.openLicence")}</Link>
                )}
                {hasEvidence && (
                  <Button type="button" variant="ghost" aria-expanded={proofOpen} aria-controls={proofOpen ? "evidence" : undefined} onClick={toggleProof}>
                    {t(proofOpen ? "verify.result.actions.hideEvidence" : "verify.result.actions.showEvidence")}
                    <ChevronDown data-icon="inline-end" aria-hidden="true" strokeWidth={1.75} className={cn("transition-transform duration-200", proofOpen && "rotate-180")} />
                  </Button>
                )}
              </nav>
              <p className="type-caption font-normal text-ink-3">{t("standing.page.checkedAt", { dateTime: dateTime(result.checkedAt) })}</p>
            </div>
          )}

          {result && facts && <Statement result={result} facts={facts} doc={doc} />}
        </div>

        {printable && facts && state && (
          <div data-sheet-stage="standing">
            <div data-sheet="standing">
              <StandingSheet doc={doc} facts={facts} link={state.link} certificateId={result.certificateId} checkedAt={result.checkedAt} />
            </div>
          </div>
        )}
        <style>{PRINT_CSS}</style>
      </Page>

      {evidenceShown && result && (
        <div className="no-print">
          <Band>
            <div ref={evidenceRef} id="evidence" className="scroll-mt-6">
              <Section
                id="evidence-title"
                title={t(SEALED.has(result.verdict) || result.verdict === "wrong_key" ? "standing.page.evidence.title" : "standing.page.evidence.titleFailed")}
                lead={t("standing.page.evidence.lead")}
              >
                <StandingEvidence result={result} />
              </Section>
            </div>
          </Band>
        </div>
      )}
    </>
  );
}

/** The verdict word, its seal, and while checking the "Checking…" placeholder. */
function Headline({ result, tone, icon, word, lang }: { result: StandingResult | null; tone: Tone; icon?: StatusIcon; word: string | null; lang: DocLanguage }) {
  const { t } = useI18n();
  const sealed = !!result && SEALED.has(result.verdict) && !!result.proof?.match;
  return (
    <span className="flex items-center gap-4">
      {[72, 96].map((size) => (
        <HashSeal
          key={`${size}-${result ? `${result.certificateId}-${result.checkedAt}` : "checking"}`}
          hash={sealed ? (result?.proof?.computed ?? null) : null}
          tone={result ? tone : "neutral"}
          size={size}
          icon={icon}
          animate={sealed}
          decorative
          className={size === 72 ? "sm:hidden" : "max-sm:hidden"}
        />
      ))}
      {word ? (
        <span lang={lang} className={cn("type-display-xl rise-in min-w-0 [overflow-wrap:anywhere]", TONE_CLASS[tone].text)}>{word}</span>
      ) : (
        <span className="type-display-xl min-w-0 text-ink-3">
          <span aria-hidden="true">{t("standing.page.checkingShort")}</span>
          <span className="sr-only">{t("standing.page.checking")}</span>
        </span>
      )}
    </span>
  );
}

/** Word, tone, icon, sentence and reason line of a result, in the document language. */
function headlineOf(result: StandingResult, shown: Shown, doc: DocText, measureCount: number) {
  const chamber = result.issuer ? doc.chamber(result.issuer) : "";
  if (shown === "not_current") {
    const licenceVerdict = result.licenceVerdict;
    const payload = result.licence?.licence ?? null;
    const when =
      licenceVerdict === "expired" ? payload?.validUntil
      : licenceVerdict === "not_yet_valid" ? payload?.validFrom
      : result.licenceEventDate ?? undefined;
    const what: DocKey | null =
      licenceVerdict === "suspended" || licenceVerdict === "revoked" || licenceVerdict === "expired" || licenceVerdict === "withdrawn" || licenceVerdict === "not_yet_valid"
        ? `notCurrent.${licenceVerdict}` : null;
    const detail = what && when ? doc.t(what, { date: doc.date(kosovoDay(when)) }) : doc.t("notCurrent.undated");
    return {
      word: doc.t("verdict.not_current"),
      tone: "danger" as Tone,
      icon: licenceVerdict ? VERDICT_LOOK[licenceVerdict].icon : GlyphRevoked,
      sentence: `${doc.t("sentence.not_current")} ${detail}`,
      reason: null,
    };
  }
  const look = LOOK[shown];
  const sentence =
    shown === "cancelled" ? doc.t("sentence.cancelled", { chamber, date: result.cancelledAt ? doc.date(kosovoDay(result.cancelledAt)) : "" })
    : shown === "current_old" ? doc.t("sentence.current_old", { chamber, date: result.issued ? doc.date(kosovoDay(result.issued)) : "" })
    : shown === "current" && measureCount > 0 ? doc.t("sentence.current_measures", { chamber })
    : doc.t(`sentence.${shown}`, { chamber });
  const showReason = !SEALED.has(result.verdict) && result.verdict !== "wrong_key" && result.verdict !== "not_found" && REASON_LINE.has(result.reason);
  // A current certificate that states measures keeps its verdict and tone, but its word says so.
  const word = shown === "current" && measureCount > 0
    ? (measureCount === 1 ? doc.t("verdict.current_measuresOne") : doc.t("verdict.current_measures", { n: measureCount }))
    : doc.t(`verdict.${shown}`);
  return {
    word,
    tone: look.tone,
    icon: look.icon,
    sentence,
    reason: showReason ? doc.t(`reason.${result.reason as Exclude<StandingReason, "ok" | "invalid_id" | "no_contract" | "wrong_key">}`) : null,
  };
}

/**
 * The certificate itself: the statement (left 7 columns) and its particulars (right 5). For a
 * certificate no longer current it is shown as what it stated on the day of issue.
 */
function Statement({ result, facts, doc }: { result: StandingResult; facts: CertificateFacts; doc: DocText }) {
  const current = result.verdict === "current";
  const chamber = doc.chamber(facts.issuer);
  const rows = certificateRows(doc, facts, { withAge: true });
  return (
    <div lang={doc.lang}>
      <Section
        id="statement-title"
        title={
          // German titles hold words longer than a 320px screen ("Unbedenklichkeitsbescheinigung"):
          // hyphenate them in the document's language, and break anywhere as the last resort.
          <span className="hyphens-auto wrap-anywhere">
            {current ? doc.t("title") : doc.t("statementOnIssue", { date: doc.date(kosovoDay(facts.issued)) })}
          </span>
        }
      >
        <div className="grid gap-6 lg:grid-cols-12">
          <div className="flex flex-col gap-6 lg:col-span-7">
            <Panel raised={current} className="flex flex-col gap-4">
              <h3>{doc.t("statementTitle")}</h3>
              <p className="type-body-lg max-w-[68ch] text-ink">{doc.t("statement", { chamber })}</p>
              <StatedMeasures measures={facts.measures} doc={doc} />
              <p className="max-w-[68ch] text-sm text-ink-2">{doc.t("measuresScope")}</p>
              {current && (
                <p className="flex items-start gap-2 border-t border-line pt-4 font-semibold text-valid-ink">
                  <GlyphCheck aria-hidden="true" className={cn("mt-1 size-4 shrink-0", TONE_CLASS.valid.text)} />
                  {doc.t(result.licenceChanged ? "live.changed" : "live.unchanged")}
                </p>
              )}
            </Panel>
          </div>
          <div className="lg:col-span-5">
            <Panel flush>
              <DetailList>
                {rows.map((row) => (
                  <DetailRow key={row.id} label={row.label}>
                    <span
                      translate={row.noTranslate ? "no" : undefined}
                      className={cn(row.kind === "mono" && "hash text-ink-2", row.kind === "name" && "font-semibold", row.kind === "strong" && "font-semibold")}
                    >
                      {row.value}
                    </span>
                  </DetailRow>
                ))}
              </DetailList>
            </Panel>
          </div>
        </div>
      </Section>
    </div>
  );
}

/**
 * The measures part of the statement: "No measure … is in force", or the intro and the list (kind,
 * date decided). Part of the document itself, so it is shown without a click.
 */
function StatedMeasures({ measures, doc }: { measures: StatedMeasure[]; doc: DocText }) {
  if (measures.length === 0) return <p className="type-body-lg max-w-[68ch] text-ink">{doc.t("measuresNone")}</p>;
  return (
    <div className="flex max-w-[68ch] flex-col gap-2">
      <p className="type-body-lg text-ink">{doc.t("measuresIntro")}</p>
      <MeasureList measures={measures} doc={doc} className="type-body-lg text-ink" />
    </div>
  );
}

function MeasureList({ measures, doc, className }: { measures: StatedMeasure[]; doc: DocText; className?: string }) {
  return (
    <ul role="list" className={cn("flex list-disc flex-col gap-1 pl-6 marker:text-ink-3", className)}>
      {measures.map((m, i) => (
        <li key={i}>{measureLine(doc, m)}</li>
      ))}
    </ul>
  );
}

/**
 * Directly under the answer of a current certificate that states measures in force: the verdict stays
 * "current" (the licence is valid), and this caution says what the certificate states with it.
 */
function MeasuresNotice({ measures, doc }: { measures: StatedMeasure[]; doc: DocText }) {
  return (
    <div lang={doc.lang} className="max-w-[68ch]">
      <Notice tone="caution" title={measuresNoticeTitle(doc, measures.length)}>
        <div className="flex flex-col gap-2">
          <p>{doc.t("measuresNotice.text")}</p>
          <MeasureList measures={measures} doc={doc} className="text-ink" />
        </div>
      </Notice>
    </div>
  );
}

/**
 * German, English or Albanian for the certificate's texts: the segmented button group of the
 * certificate page (2px brand outline, the chosen one filled navy).
 */
function LanguageSwitch({ value, onChange }: { value: DocLanguage; onChange: (next: DocLanguage) => void }) {
  const { t } = useI18n();
  return (
    <div role="group" aria-label={t("standing.page.languageLabel")} className="flex flex-col gap-1.5">
      <span aria-hidden="true" className="type-caption text-ink-3">{t("standing.page.languageLabel")}</span>
      <div className="flex h-10 max-sm:h-12">
        {DOC_LANGUAGES.map((option) => (
          <button
            key={option}
            type="button"
            lang={option}
            aria-pressed={value === option}
            onClick={() => onChange(option)}
            className={cn(
              "relative h-full min-w-24 px-4 font-bold transition-colors duration-150 first:rounded-l-md last:rounded-r-md not-first:-ml-0.5 focus-visible:z-10",
              value === option
                ? "z-[1] bg-ink-deep text-white shadow-[inset_0_0_0_2px_var(--ink-deep)]"
                : "bg-surface text-brand shadow-[inset_0_0_0_2px_var(--brand)] hover:bg-hover hover:text-brand-ink",
            )}
          >
            {DOC_LANGUAGE_NAMES[option]}
          </button>
        ))}
      </div>
    </div>
  );
}
