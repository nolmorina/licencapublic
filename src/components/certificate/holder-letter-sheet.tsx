"use client";

import { translate, formatDate, type MessageKey, type Vars } from "@/i18n";
import { GlyphInfo, GlyphAlert } from "@/components/shared/status-glyphs";
import { QrCode } from "./document-parts";
import "./holder-letter.css";

/**
 * The printed holder letter (A4), Albanian first and English second, like the certificate. It
 * carries the activation code: a QR code of `<base>/letter/<licence id>#k=<private key>`. The
 * component receives the link only to draw it; it never logs, stores or sends it, and the code's
 * accessible name is a description, never the link.
 */
export interface HolderLetterSheetProps {
  holderName: string;
  licenceNumber: string;
  /** The Chamber's name in both languages. */
  chamber: { sq: string; en: string };
  /** The day the key was registered (YYYY-MM-DD, Kosovo) and the last day it can be activated. */
  issued: string;
  activateBy: string;
  /** The letter link with the private key in its fragment. */
  link: string;
}

/** One text in both languages: Albanian, then English on its own line. `varsEn` when the values differ (dates). */
function Both({ k, vars, varsEn, as: Tag = "p", className }: { k: MessageKey; vars?: Vars; varsEn?: Vars; as?: "p" | "h2" | "li"; className?: string }) {
  return (
    <Tag className={className}>
      <span lang="sq">{translate("sq", k, vars)}</span>
      <span lang="en" className="hl-en">{translate("en", k, varsEn ?? vars)}</span>
    </Tag>
  );
}

export function HolderLetterSheet({ holderName, licenceNumber, chamber, issued, activateBy, link }: HolderLetterSheetProps) {
  const sq = (key: MessageKey, vars?: Vars) => translate("sq", key, vars);
  const en = (key: MessageKey, vars?: Vars) => translate("en", key, vars);
  return (
    <article className="hl-sheet" lang="sq" aria-label={`${sq("holder.sheet.title")} / ${en("holder.sheet.title")}`}>
      <div className="hl-page">
        <header className="hl-head">
          <div>
            <p className="hl-chamber" lang="sq">{chamber.sq}</p>
            <p className="hl-chamber hl-en" lang="en">{chamber.en}</p>
          </div>
          <p className="hl-confidential"><span lang="sq">{sq("holder.sheet.confidential")}</span> · <span lang="en">{en("holder.sheet.confidential")}</span></p>
        </header>

        <h1 className="hl-title">
          <span lang="sq">{sq("holder.sheet.title")}</span>
          <span lang="en" className="hl-en">{en("holder.sheet.title")}</span>
        </h1>

        <div className="hl-body">
          <div className="hl-text">
            <Both k="holder.sheet.dear" vars={{ name: holderName }} className="hl-dear" />
            <Both k="holder.sheet.intro" />
            <Both k="holder.sheet.stepsTitle" as="h2" className="hl-h2" />
            <ol className="hl-steps">
              <Both k="holder.sheet.step1" as="li" />
              <Both k="holder.sheet.step2" as="li" />
              <Both k="holder.sheet.step3" as="li" />
            </ol>
            <div className="hl-once">
              <GlyphInfo className="hl-once-icon" />
              <Both k="holder.sheet.once" vars={{ date: formatDate("sq", activateBy) }} varsEn={{ date: formatDate("en", activateBy) }} />
            </div>
          </div>

          <figure className="hl-qr">
            <QrCode value={link} label={`${sq("holder.sheet.qrLabel")} / ${en("holder.sheet.qrLabel")}`} className="hl-qr-code" />
            <figcaption>
              <span lang="sq">{sq("holder.sheet.qrCaption")}</span>
              <span lang="en" className="hl-en">{en("holder.sheet.qrCaption")}</span>
            </figcaption>
          </figure>
        </div>

        <dl className="hl-fields">
          <div><dt><span lang="sq">{sq("holder.sheet.holder")}</span> · <span lang="en">{en("holder.sheet.holder")}</span></dt><dd className="hl-name">{holderName}</dd></div>
          <div><dt><span lang="sq">{sq("holder.sheet.licenceNumber")}</span> · <span lang="en">{en("holder.sheet.licenceNumber")}</span></dt><dd className="hl-mono" translate="no">{licenceNumber}</dd></div>
          <div><dt><span lang="sq">{sq("holder.sheet.issued")}</span> · <span lang="en">{en("holder.sheet.issued")}</span></dt><dd>{formatDate("sq", issued)} · <span lang="en">{formatDate("en", issued)}</span></dd></div>
          <div><dt><span lang="sq">{sq("holder.sheet.validUntil")}</span> · <span lang="en">{en("holder.sheet.validUntil")}</span></dt><dd className="hl-strong">{formatDate("sq", activateBy)} · <span lang="en">{formatDate("en", activateBy)}</span></dd></div>
        </dl>

        <section className="hl-notice">
          <div className="hl-notice-head">
            <GlyphAlert className="hl-notice-icon" />
            <Both k="holder.sheet.warningTitle" as="h2" className="hl-h2" />
          </div>
          <div className="hl-notice-body">
            <Both k="holder.sheet.warning" />
            <Both k="holder.sheet.notWorking" />
          </div>
        </section>

        <footer className="hl-foot">
          <p lang="sq">{sq("holder.sheet.footer", { chamber: chamber.sq })}</p>
          <p lang="en" className="hl-en">{en("holder.sheet.footer", { chamber: chamber.en })}</p>
        </footer>
      </div>
    </article>
  );
}
