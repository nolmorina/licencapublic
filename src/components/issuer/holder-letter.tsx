"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Printer } from "lucide-react";
import { HolderLetterSheet } from "@/components/certificate/holder-letter-sheet";
import { DetailList, DetailRow, Notice, Page, PageHeader, Panel, Section } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { printSheet } from "@/components/shared/print-sheet";
import { StatusBadge } from "@/components/site/status-badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { translate } from "@/i18n";
import type { ApiErrorCode } from "@/lib/api-types";
import { getConfig, issuerLicencePath, verifyInBrowser } from "@/lib/client/api";
import { HolderKeyError, generateLetterKey, holderKeyInBrowser, registerHolderKeyFromOffice } from "@/lib/client/holder-key-api";
import { LETTER_VALID_DAYS, letterExpired, letterLink, type HolderKeyCheck } from "@/lib/licence/holder-key";
import type { VerificationResult } from "@/lib/licence/verify";
import { useHoldChamber, useOffice } from "./chamber";

/** Verdicts where the record is the Chamber's own and unaltered. */
const AUTHENTIC = new Set(["valid", "not_yet_valid", "expired", "suspended", "revoked"]);

/** A date `days` after a Kosovo day (YYYY-MM-DD), as YYYY-MM-DD. */
function addDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The letter made on this page: held in memory only, gone with the page. */
interface Letter {
  link: string;
  issued: string;
}

type Load =
  | { state: "loading" }
  | { state: "ready"; result: VerificationResult; key: HolderKeyCheck }
  | { state: "failed" };

type Write =
  | { state: "idle" }
  | { state: "writing"; step: number }
  | { state: "failed"; code: ApiErrorCode }
  | { state: "cancelled" };

const noSubscription = () => () => {};
/** True in a browser page that is not a secure context (plain http from a LAN address); false on the server. */
const useUnencrypted = () => useSyncExternalStore(noSubscription, () => !window.isSecureContext, () => false);

/**
 * /issuer/letter/[id]: make, register and print a holder letter for one licence of the office's
 * Chamber, or cancel the holder's key. The browser makes the key pair; only the public key is sent.
 */
export function HolderLetterView({ tarId }: { tarId: string }) {
  const { t, date } = useI18n();
  const { chamber } = useOffice();
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [write, setWrite] = useState<Write>({ state: "idle" });
  const [letter, setLetter] = useState<Letter | null>(null);
  const [printed, setPrinted] = useState(false);
  const unencrypted = useUnencrypted();
  useHoldChamber(write.state === "writing");

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const result = await verifyInBrowser(tarId);
        const key = AUTHENTIC.has(result.verdict) ? await holderKeyInBrowser(result) : ({ status: "not_applicable" } as const);
        if (live) setLoad({ state: "ready", result, key });
      } catch {
        if (live) setLoad({ state: "failed" });
      }
    })();
    return () => { live = false; };
  }, [tarId, attempt]);

  // An unprinted letter is lost with the page: ask before leaving.
  useEffect(() => {
    if (!letter || printed) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [letter, printed]);
  // Marked once, whichever way the letter was printed: Cmd+P or the Print button in most browsers
  // fire the page's afterprint; in Safari the button prints a copy from a frame and reports through
  // printSheet's onDone instead. Setting the same value twice changes nothing.
  const markPrinted = useCallback(() => setPrinted(true), []);
  useEffect(() => {
    window.addEventListener("afterprint", markPrinted);
    return () => window.removeEventListener("afterprint", markPrinted);
  }, [markPrinted]);

  const make = useCallback(async () => {
    if (letter && !window.confirm(t("holder.office.anotherConfirm"))) return;
    setLetter(null);
    setPrinted(false);
    setWrite({ state: "writing", step: 0 });
    try {
      const key = await generateLetterKey();
      setWrite({ state: "writing", step: 1 });
      const anchored = await registerHolderKeyFromOffice(tarId, chamber, key.publicKey, (step) => {
        if (step.step === "registered") setWrite({ state: "writing", step: 2 });
      });
      const cfg = await getConfig();
      setLetter({ link: letterLink(cfg.publicBaseUrl || window.location.origin, tarId, key.privateKey), issued: anchored.data.date });
      setWrite({ state: "idle" });
      setAttempt((n) => n + 1);
    } catch (err) {
      setWrite({ state: "failed", code: err instanceof HolderKeyError ? err.code : "unexpected" });
    }
  }, [chamber, letter, tarId, t]);

  const cancel = useCallback(async () => {
    if (!window.confirm(t("holder.office.cancelConfirm"))) return;
    setLetter(null);
    setWrite({ state: "writing", step: 1 });
    try {
      await registerHolderKeyFromOffice(tarId, chamber, null);
      setWrite({ state: "cancelled" });
      setAttempt((n) => n + 1);
    } catch (err) {
      setWrite({ state: "failed", code: err instanceof HolderKeyError ? err.code : "unexpected" });
    }
  }, [chamber, tarId, t]);

  const back = <Link href={issuerLicencePath(tarId)} className="link">{t("holder.office.back")}</Link>;

  if (load.state === "loading") {
    return <Page><PageHeader title={t("holder.office.title")} lead={t("holder.office.loading")} back={back} /></Page>;
  }
  if (load.state === "failed") {
    return (
      <Page>
        <PageHeader title={t("holder.office.title")} back={back} />
        <Notice tone="caution" title={t("holder.office.errorTitle")} actions={<Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>{t("common.action.retry")}</Button>}>
          {t("common.errors.unexpected")}
        </Notice>
      </Page>
    );
  }

  const { result, key } = load;
  const licence = result.licence;
  const own = AUTHENTIC.has(result.verdict) && !!licence && result.trust.issuer === chamber;
  if (!own || !licence) {
    return (
      <Page>
        <PageHeader title={t("holder.office.title")} back={back} />
        <Notice tone="caution">{t(result.verdict === "withdrawn" ? "holder.office.withdrawn" : "holder.office.notAuthentic")}</Notice>
      </Page>
    );
  }

  const busy = write.state === "writing";
  const current = (() => {
    switch (key.status) {
      case "none": return t("holder.office.currentNone");
      case "registered":
        if (key.evidence.stage === "phone") return t("holder.office.currentPhone", { date: date(key.evidence.date) });
        return t(letterExpired(key.evidence.date) ? "holder.office.currentLetterExpired" : "holder.office.currentLetter", { date: date(key.evidence.date) });
      case "cancelled": return t("holder.office.currentCancelled", { date: date(key.evidence.date) });
      default: return t("holder.office.currentUnknown");
    }
  })();
  const chamberName = { sq: translate("sq", `common.issuer.${chamber}.name`), en: translate("en", `common.issuer.${chamber}.name`) };
  const steps = [t("holder.office.stepKey"), t("holder.office.stepRegistered"), t("holder.office.stepConfirmed")];

  return (
    <Page>
      <div className="no-print contents">
        <PageHeader title={t("holder.office.title")} lead={t("holder.office.lead")} back={back} />
      </div>

      <div className="no-print grid gap-6 lg:grid-cols-12">
        <Section title={t("holder.office.licenceTitle")} className="lg:col-span-7">
          <Panel flush>
            <DetailList>
              <DetailRow label={t("holder.office.holderName")}>{licence.holderName}</DetailRow>
              <DetailRow label={t("holder.office.licenceNumber")}><MonoValue value={licence.licenceNumber} /></DetailRow>
              <DetailRow label={t("holder.office.status")}><StatusBadge licence={licence} /></DetailRow>
              <DetailRow label={t("holder.office.currentTitle")}>{current}</DetailRow>
            </DetailList>
          </Panel>
        </Section>
        <Section title={t("holder.office.howTitle")} className="lg:col-span-5">
          <ul className="flex max-w-[68ch] list-disc flex-col gap-2 pl-5 text-ink-2">
            <li>{t("holder.office.how1")}</li>
            <li>{t("holder.office.how2")}</li>
            <li>{t("holder.office.how3")}</li>
            <li>{t("holder.office.how4")}</li>
          </ul>
        </Section>
      </div>

      <div className="no-print flex flex-col gap-4">
        {unencrypted && <Notice tone="caution">{t("holder.office.unencrypted")}</Notice>}
        {write.state === "failed" && (
          <Notice tone="danger" role="alert" title={t("holder.office.errorTitle")}>
            {t("holder.office.errorBody", { reason: t(`common.errors.${write.code}`) })}
          </Notice>
        )}
        {write.state === "cancelled" && <Notice tone="neutral" role="status">{t("holder.office.cancelled")}</Notice>}
        {busy && (
          <div role="status" className="flex flex-col gap-2 text-sm text-ink-2">
            <p className="font-semibold text-ink">{t("holder.office.making")}</p>
            <ol className="flex flex-col gap-1">
              {steps.map((s, i) => <li key={s} className={i < write.step ? "text-ink" : "text-ink-3"}>{i < write.step ? "✓ " : "· "}{s}</li>)}
            </ol>
          </div>
        )}
        {!letter && (
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <Button type="button" onClick={make} disabled={busy}>{t("holder.office.make")}</Button>
          </div>
        )}
      </div>

      {letter && (
        <div className="flex flex-col gap-6 print:block">
          <div className="no-print flex flex-col gap-4">
            <Notice tone="valid" role="status" title={t("holder.office.readyTitle")}>{t("holder.office.readyBody")}</Notice>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              <Button type="button" onClick={() => printSheet(document.querySelector<HTMLElement>('[data-sheet="letter"]'), { onDone: markPrinted })}>
                <Printer data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />
                {t("holder.office.print")}
              </Button>
              <Button type="button" variant="ghost" onClick={make} disabled={busy}>{t("holder.office.another")}</Button>
            </div>
          </div>
          <div
            data-sheet-scroll
            role="region"
            tabIndex={0}
            aria-label={t("holder.office.previewLabel")}
            className="-mx-4 overflow-x-auto border-y border-line-strong bg-sunken px-4 py-6 sm:mx-0 sm:rounded-md sm:border sm:p-8 print:m-0 print:overflow-visible print:border-0 print:bg-transparent print:p-0"
          >
            <div data-sheet="letter" className="mx-auto w-[48rem] shadow-card print:shadow-none">
              <HolderLetterSheet
                holderName={licence.holderName}
                licenceNumber={licence.licenceNumber}
                chamber={chamberName}
                issued={letter.issued}
                activateBy={addDays(letter.issued, LETTER_VALID_DAYS)}
                link={letter.link}
              />
            </div>
          </div>
        </div>
      )}

      {key.status === "registered" && !letter && (
        <Section title={t("holder.office.cancelTitle")} lead={t("holder.office.cancelText")} className="no-print">
          <div>
            <Button type="button" variant="secondary" onClick={cancel} disabled={busy}>{t("holder.office.cancel")}</Button>
          </div>
        </Section>
      )}

      <style>{PRINT_CSS}</style>
    </Page>
  );
}

/** Print only the letter, one A4 sheet edge to edge. */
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
  [data-sheet="letter"] { width: 210mm !important; height: 296.8mm !important; overflow: hidden !important; margin: 0 !important; }
}
@supports (font: -apple-system-body) {
  @media print {
    [data-sheet="letter"] { width: 170mm !important; height: 240.2mm !important; margin: 0 auto !important; }
  }
}
`;
