"use client";

import { QrCode } from "@/components/certificate/document-parts";
import { GlyphCheck } from "@/components/shared/status-glyphs";
import { cn } from "@/lib/utils";
import type { DocText } from "./doc-text";
import { certificateRows, measureLine, type CertificateFacts } from "./standing-fields";
import { kosovoDay } from "./standing-model";
import "./standing-sheet.css";

/**
 * The printed certificate of good standing (A4, one page), in one document language. It carries the
 * full link, key included, as a QR code and as text: whoever holds the paper may check it. The
 * component receives the link only to draw it; it never logs, stores or sends it, and the code's
 * accessible name is a description, never the link.
 */
export function StandingSheet({ doc, facts, link, certificateId, checkedAt }: {
  doc: DocText;
  facts: CertificateFacts;
  link: string;
  certificateId: string;
  /** The instant the page found the certificate current. */
  checkedAt: string;
}) {
  const rows = certificateRows(doc, facts, { withAge: false });
  const chamber = doc.chamber(facts.issuer);
  const issuedDay = doc.date(kosovoDay(facts.issued));
  return (
    <article className="gs-sheet" lang={doc.lang} aria-label={doc.t("sheet.label")}>
      <div className="gs-page">
        <header className="gs-head">
          <div>
            <p className="gs-chamber">{chamber}</p>
            <p className="gs-country">{doc.t("country")}</p>
          </div>
          <p className="gs-issued">
            {doc.t("field.issued")}
            <strong>{issuedDay}</strong>
          </p>
        </header>

        <h1 className="gs-title">{doc.t("title")}</h1>

        <section className="gs-statement">
          <div className="gs-statement-head">
            <GlyphCheck className="gs-statement-icon" />
            <p>{doc.t("statement", { chamber })}</p>
          </div>
          <div className="gs-statement-body">
            {facts.measures.length === 0 ? (
              <p>{doc.t("measuresNone")}</p>
            ) : (
              <>
                <p>{doc.t("measuresIntro")}</p>
                <ul className="gs-measures">
                  {facts.measures.map((m, i) => <li key={i}>{measureLine(doc, m)}</li>)}
                </ul>
              </>
            )}
            <p className="gs-scope">{doc.t("measuresScope")}</p>
          </div>
        </section>

        <dl className="gs-fields">
          {rows.map((row) => (
            <div key={row.id} className={cn(row.wide && "gs-wide")}>
              <dt>{row.label}</dt>
              <dd
                translate={row.noTranslate ? "no" : undefined}
                className={cn(row.kind === "name" && "gs-name", row.kind === "mono" && "gs-mono", row.kind === "strong" && "gs-strong")}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>

        <section className="gs-check">
          <div className="gs-check-text">
            <p className="gs-check-caption">{doc.t("sheet.qrCaption")}</p>
            <p className="gs-link" translate="no">{link}</p>
            <p className="gs-checked">{doc.t("sheet.checkedOn", { date: doc.date(kosovoDay(checkedAt)) })}</p>
          </div>
          <figure>
            <QrCode value={link} label={doc.t("sheet.qrLabel")} lang={doc.lang} className="gs-qr-code" />
          </figure>
        </section>

        <footer className="gs-foot">
          <p>{doc.t("sheet.demo")}</p>
          <p>
            {doc.t("sheet.reference")}: <span className="gs-mono" translate="no">{certificateId}</span>
          </p>
        </footer>
      </div>
    </article>
  );
}
