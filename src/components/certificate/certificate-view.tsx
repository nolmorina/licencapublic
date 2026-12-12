"use client";

import { useTabTitle } from "@/components/shared/tab-title";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Download, Printer } from "lucide-react";
import { MonoValue } from "@/components/shared/mono-value";
import { printSheet } from "@/components/shared/print-sheet";
import { DetailList, DetailRow, Notice, Page, PageHeader, Panel, Section } from "@/components/shared/layout";
import { StatusBadge, Tag } from "@/components/site/status-badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { verifyInBrowser, verifyPath } from "@/lib/client/api";
import { issuerOfLicence, type IssuerId, type LicencePayload } from "@/lib/licence/types";
import type { VerificationResult } from "@/lib/licence/verify";
import { TONE_CLASS, VERDICT_LOOK } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import { documentStatus, useDocumentLinks, useToday } from "./document-parts";
import { LicenceBadge } from "./licence-badge";
import { CertificateSheet } from "./licence-certificate";

/**
 * Print rules for this page only (the style element lives and dies with the page).
 * The certificate fills one A4 sheet edge to edge; the badge prints at its real size, 85.6 mm wide.
 */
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
  [data-sheet-scroll] { overflow: visible !important; margin: 0 !important; padding: 0 !important; background: none !important; border: 0 !important; }
  [data-sheet] { box-shadow: none !important; print-color-adjust: exact; -webkit-print-color-adjust: exact; break-inside: avoid; }
  [data-sheet="certificate"] { width: 210mm !important; height: 296.8mm !important; overflow: hidden !important; }
  [data-sheet="badge"] { width: 85.6mm !important; margin: 15mm !important; }
}
@supports (font: -apple-system-body) {
  @media print {
    [data-sheet="certificate"] { width: 170mm !important; height: 240.2mm !important; margin: 0 auto !important; }
  }
}
`;

export type DocumentFormat = "certificate" | "badge";

/** Stands in for the licence number while the lead is split around it; never shown. */
const NUMBER_SLOT = "\u0000number\u0000";
type Checked = { key: string; result: VerificationResult | null };

/** /certificate/[id]: the certificate and the badge of one licence, shown only when its content is verified. */
export function CertificateView({ tarId, initialFormat = "certificate" }: { tarId: string; initialFormat?: DocumentFormat }) {
  const { t, date, dateTime } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [format, setFormat] = useState<DocumentFormat>(initialFormat);
  const [pdf, setPdf] = useState<"idle" | "busy" | "failed">("idle");
  const key = `${tarId}|${attempt}`;

  useEffect(() => {
    let live = true;
    verifyInBrowser(tarId).then(
      (result) => { if (live) setChecked({ key, result }); },
      () => { if (live) setChecked({ key, result: null }); },
    );
    return () => { live = false; };
  }, [tarId, key]);

  const choose = (next: DocumentFormat) => {
    setFormat(next);
    const url = new URL(window.location.href);
    if (next === "badge") url.searchParams.set("doc", "badge");
    else url.searchParams.delete("doc");
    window.history.replaceState(null, "", url);
  };

  // The tab names the holder once the licence is verified (the server only knows "Certificate");
  // without verified content it names the verdict, as the page's own heading does.
  const settled = checked?.key === key ? checked : null;
  const holderName = settled?.result?.licence?.holderName;
  const failedVerdict = settled && !settled.result?.licence ? (settled.result?.verdict ?? "unverifiable") : null;
  useTabTitle(
    holderName ? `${t("documents.page.titleFor", { holder: holderName })} · ${t("common.brand.name")}`
      : failedVerdict ? `${t(`common.verdict.${failedVerdict}`)} · ${t("common.brand.name")}`
      : null,
  );

  // The same links and date the sheet prints, handed to the PDF.
  const verifiedNumber = checked?.key === key ? checked.result?.licence?.licenceNumber ?? "" : "";
  const links = useDocumentLinks(tarId, verifiedNumber);
  const today = useToday();

  const back = <Link href={verifyPath(tarId)} className="link">{t("documents.page.back")}</Link>;
  const state = settled;

  if (!state) {
    return (
      <Page>
        <PageHeader back={back} title={t("documents.page.heading")} />
        <p role="status" className="text-ink-2">{t("documents.page.checking")}</p>
      </Page>
    );
  }

  const result = state.result;
  const licence = result?.licence ?? null;

  // No verified content, no certificate: the verdict in words, and the way to the full check.
  if (!result || !licence) {
    const verdict = result?.verdict ?? "unverifiable";
    const { tone, icon: Icon } = VERDICT_LOOK[verdict];
    const reason = result ? t(`common.reason.${result.reason}`) : t("common.reason.unexpected");
    return (
      <Page>
        <PageHeader
          back={back}
          title={
            <span className="flex items-center gap-3">
              <Icon aria-hidden="true" className={cn("size-8 shrink-0", TONE_CLASS[tone].text)} />
              {t(`common.verdict.${verdict}`)}
            </span>
          }
        />
        <Section>
          <Notice
            tone={tone}
            icon={Icon}
            title={t(`common.verdictDetail.${verdict}`, { date: "" })}
            actions={verdict === "unverifiable" && (
              <Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>{t("common.action.retry")}</Button>
            )}
          >
            {reason && <p>{reason}</p>}
            <p>{t(verdict === "withdrawn" ? "documents.page.noCertificateWithdrawn" : "documents.page.noCertificate")}</p>
          </Notice>
          <p><Link href={verifyPath(tarId)} className="link">{t("documents.page.openVerification")}</Link></p>
        </Section>
      </Page>
    );
  }

  const version = result.latest?.version ?? result.totalVersions ?? undefined;
  // The ledger's checksum of the version shown: what the seal and the guilloché are drawn from.
  const fingerprint = result.latest?.match ? result.latest.onChain : null;
  const status = documentStatus(licence);
  const inForce = status === "active";
  const look = VERDICT_LOOK[result.verdict];
  const issuer = trustedIssuer(result.trust.issuer, licence);
  const issuerName = t(`common.issuer.${issuer}.name`);
  const specialty = licence.specialty ? t(`common.specialty.${licence.specialty}`) : null;
  const profession = specialty
    ? t("documents.profession.withSpecialty", { profession: t(`common.profession.${licence.profession}`), specialty })
    : t(`common.profession.${licence.profession}`);
  // The licence number sits in the lead as an id: monospace, never translated, never broken at its
  // hyphen. The translation is filled with a marker for the number and split around it; when the
  // marker does not come back exactly once, the plain sentence is shown instead.
  const leadVars = { holder: licence.holderName, profession, issuer: issuerName };
  const leadParts = t("documents.page.lead", { ...leadVars, number: NUMBER_SLOT }).split(NUMBER_SLOT);
  const lead = leadParts.length === 2
    ? <>{leadParts[0]}<span className="hash whitespace-nowrap" translate="no">{licence.licenceNumber}</span>{leadParts[1]}</>
    : t("documents.page.lead", { ...leadVars, number: licence.licenceNumber });

  const downloadPdf = async () => {
    if (pdf === "busy") return;
    setPdf("busy");
    try {
      const { downloadDocumentPdf } = await import("./pdf");
      await downloadDocumentPdf(format, {
        licence, tarId, version, fingerprint, today,
        verifyUrl: links.full,
        shortLink: links.short,
      });
      setPdf("idle");
    } catch {
      setPdf("failed");
    }
  };

  return (
    <Page className="print:block print:max-w-none print:p-0">
      <style>{PRINT_CSS}</style>

      <PageHeader
        className="no-print"
        back={back}
        title={t("documents.page.heading")}
        lead={lead}
        aside={
          <>
            <Button
              variant="secondary"
              onClick={downloadPdf}
              // Not `disabled` while busy, so focus stays on the button; the click is ignored instead.
              disabled={!links.full || !today}
              aria-disabled={pdf === "busy" || undefined}
              aria-busy={pdf === "busy" || undefined}
            >
              <Download data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />
              {t("documents.page.downloadPdf")}
            </Button>
            <Button onClick={() => printSheet(document.querySelector<HTMLElement>(`[data-sheet="${format}"]`))}>
              <Printer data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />
              {t("common.action.print")}
            </Button>
          </>
        }
      />

      {/* The section's content is centred at the sheet's width, so the sheet sits on the page
          with its toolbar aligned to its edges; the page header keeps the frame's left edge. */}
      <Section className="w-full max-w-[60rem] self-center print:block print:max-w-none">
        <p role="status" className="sr-only">{pdf === "busy" ? t("documents.page.downloadingPdf") : ""}</p>
        {pdf === "failed" && (
          <Notice className="no-print" tone="danger" role="alert" title={t("documents.page.downloadPdfFailed")}>
            {t("documents.page.downloadPdfFailedDetail")}
          </Notice>
        )}

        <div className="no-print flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-ink-2">
            <span>{t("documents.page.checkedAt", { dateTime: dateTime(result.checkedAt) })}</span>
            <Tag tone={look.tone}>{t(`common.verdict.${result.verdict}`)}</Tag>
          </p>
          <FormatSwitch value={format} onChange={choose} />
        </div>

        {!inForce && (
          <Notice className="no-print" tone={look.tone} icon={look.icon} title={t(`common.verdict.${result.verdict}`)}>
            {t(`common.verdictDetail.${result.verdict}`, { date: date(result.verdict === "not_yet_valid" ? licence.validFrom : licence.validUntil) })}{" "}
            {t("documents.page.notInForce")}
          </Notice>
        )}

        {/* On a phone the particulars come first as ordinary text; nobody has to read the facsimile. */}
        <div className="no-print flex flex-col gap-3 sm:hidden">
          <h2>{t("documents.page.particulars")}</h2>
          <Panel flush>
            <DetailList>
              <DetailRow label={t("common.field.holderName")}>{licence.holderName}</DetailRow>
              <DetailRow label={t("common.field.licenceNumber")}><MonoValue value={licence.licenceNumber} /></DetailRow>
              <DetailRow label={t("common.field.issuer")}>{issuerName}</DetailRow>
              <DetailRow label={t("common.field.profession")}>{t(`common.profession.${licence.profession}`)}</DetailRow>
              {specialty && <DetailRow label={t("common.field.specialty")}>{specialty}</DetailRow>}
              <DetailRow label={t("common.field.status")}><StatusBadge licence={licence} /></DetailRow>
              <DetailRow label={t("common.field.validFrom")}>{date(licence.validFrom)}</DetailRow>
              <DetailRow label={t("common.field.validUntil")}>{date(licence.validUntil)}</DetailRow>
              {version !== undefined && <DetailRow label={t("documents.certificate.registerVersion")}>{version}</DetailRow>}
            </DetailList>
          </Panel>
        </div>

        <div className="flex flex-col gap-3 print:block">
          <p className="no-print type-caption text-ink-3 sm:hidden">{t("documents.page.scrollHint")}</p>
          {/*
            The sheet keeps a minimum width in rem, so its smallest text stays at about 12px and grows
            with the reader's font size and zoom; on a narrow screen this wrapper scrolls sideways.
          */}
          <div
            data-sheet-scroll
            role="region"
            tabIndex={0}
            aria-label={t(format === "certificate" ? "documents.page.sheetCertificate" : "documents.page.sheetBadge")}
            className="-mx-4 overflow-x-auto border-y border-line-strong bg-sunken px-4 py-6 sm:mx-0 sm:rounded-md sm:border sm:p-8"
          >
            {format === "certificate" ? (
              <div data-sheet="certificate" className="mx-auto w-[56rem] shadow-card">
                <CertificateSheet licence={licence} tarId={tarId} version={version} fingerprint={fingerprint} />
              </div>
            ) : (
              <div data-sheet="badge" className="mx-auto w-[28rem] rounded-[1.0625rem] shadow-card">
                <LicenceBadge licence={licence} tarId={tarId} version={version} fingerprint={fingerprint} />
              </div>
            )}
          </div>
        </div>
      </Section>
    </Page>
  );
}

/**
 * Certificate or badge: the USWDS segmented button group (2px brand outline; the chosen one filled
 * navy), reflected in the URL (?doc=badge).
 */
function FormatSwitch({ value, onChange }: { value: DocumentFormat; onChange: (next: DocumentFormat) => void }) {
  const { t } = useI18n();
  return (
    <div role="group" aria-label={t("documents.page.formatLabel")} className="flex h-10 self-start max-sm:h-12">
      {(["certificate", "badge"] as const).map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cn(
            "relative h-full min-w-28 px-4 font-bold transition-colors duration-150 first:rounded-l-md last:-ml-0.5 last:rounded-r-md focus-visible:z-10",
            value === option
              ? "z-[1] bg-ink-deep text-white shadow-[inset_0_0_0_2px_var(--ink-deep)]"
              : "bg-surface text-brand shadow-[inset_0_0_0_2px_var(--brand)] hover:bg-hover hover:text-brand-ink",
          )}
        >
          {t(`documents.page.${option}`)}
        </button>
      ))}
    </div>
  );
}

/** The chamber verification found; failing that (it is always set on a verified licence), the record's own type. */
function trustedIssuer(found: IssuerId | null, licence: Pick<LicencePayload, "@type">): IssuerId {
  return found ?? issuerOfLicence(licence);
}
