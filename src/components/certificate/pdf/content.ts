import { PDFDocument, type RGB } from "pdf-lib";
import type { LicencePayload } from "@/lib/licence/types";
import { ISSUERS } from "@/lib/licence/profile";
import { hexDigits } from "@/lib/ui/verdict";
import { both, documentIssuer, type Bilingual } from "../document-parts";
import { COLORS } from "./colors";
import type { DocumentFonts } from "./fonts";
import { Painter, paragraph, stack, type Fonts, type Run, type TextStyle } from "./layout";

/**
 * Everything a PDF document is drawn from. The page that shows the sheet passes the same values
 * the sheet uses (useDocumentLinks, the ledger fingerprint, useToday), so the PDF is that sheet.
 */
export interface DocumentPdfInput {
  licence: Pick<LicencePayload, "licenceNumber" | "holderName" | "profession" | "status" | "validFrom" | "validUntil">
    & { specialty?: LicencePayload["specialty"] };
  tarId: string;
  version?: number;
  /** The ledger's checksum of the version shown (hex, with or without 0x); null when there is none. */
  fingerprint: string | null;
  /** The full verification link the QR code encodes; null when not known (no QR is drawn). */
  verifyUrl: string | null;
  /** The short link printed as text. */
  shortLink: { href: string; text: string } | null;
  /** Today in Kosovo, "2026-11-29": the printed-on date and the file's creation date. */
  today: string;
  fonts: DocumentFonts;
}

export const style = (font: TextStyle["font"], size: number, color: RGB, tracking?: number): TextStyle => ({ font, size, color, tracking });

/** "Albanian / English" on one line (the Bi component); `sep` styles the slash. */
export function bi(text: Bilingual, main: TextStyle, sep: TextStyle = main): Run[] {
  return text.en ? [{ text: text.sq, style: main }, { text: " / ", style: sep }, { text: text.en, style: main }] : [{ text: text.sq, style: main }];
}

/** Albanian over English (the Stacked component), each wrapped to `width`. */
export function stacked(text: Bilingual, sq: TextStyle, en: TextStyle, lineHeight: number, width: number, enGap = 0, align: "left" | "right" = "left") {
  const blocks = [paragraph([{ text: text.sq, style: sq }], sq, lineHeight, width, align)];
  if (text.en) blocks.push(Object.assign(paragraph([{ text: text.en, style: en }], en, lineHeight, width, align), { gapBefore: enGap }));
  return stack(blocks);
}

/** The separator's style: the same font and size, in --ink-disabled. */
export const sepOf = (s: TextStyle): TextStyle => ({ ...s, color: COLORS.inkDisabled });

/** A new document with its metadata set; fixed dates so the same input gives the same bytes. */
export async function newDocument(input: DocumentPdfInput, kind: "certificate" | "badge"): Promise<PDFDocument> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const number = input.licence.licenceNumber.trim();
  const issuer = ISSUERS[documentIssuer(input.licence)];
  const title = both(kind === "certificate" ? "documents.pdf.certificateTitle" : "documents.pdf.badgeTitle", { number });
  const subject = {
    sq: both("documents.pdf.subject", { number, issuer: issuer.name.sq }).sq,
    en: both("documents.pdf.subject", { number, issuer: issuer.name.en }).en,
  };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(input.today) ? new Date(`${input.today}T12:00:00Z`) : new Date(0);
  doc.setTitle(title.en ? `${title.sq} / ${title.en}` : title.sq, { showInWindowTitleBar: true });
  doc.setSubject(subject.en ? `${subject.sq} / ${subject.en}` : subject.sq);
  doc.setAuthor(`${issuer.name.sq} / ${issuer.name.en}`);
  doc.setKeywords([number, input.tarId]);
  doc.setLanguage("sq");
  doc.setCreator("Licenca");
  doc.setProducer("Licenca");
  doc.setCreationDate(date);
  doc.setModificationDate(date);
  return doc;
}

export function fingerprintHex(input: DocumentPdfInput): string | null {
  return hexDigits(input.fingerprint);
}

/** The QR code's dark modules as one path (module units, quiet zone excluded). */
export function qrPath(size: number, dark: ArrayLike<number | boolean>): string {
  let d = "";
  for (let row = 0; row < size; row += 1) {
    let col = 0;
    while (col < size) {
      if (!dark[row * size + col]) { col += 1; continue; }
      const start = col;
      while (col < size && dark[row * size + col]) col += 1;
      d += `M${start} ${row}h${col - start}v1h${start - col}z`;
    }
  }
  return d;
}

/** The emblem (Mark): the white rosette on a navy square, `size` mm, at (x, y). */
export function drawMark(p: Painter, x: number, y: number, size: number, rosette: readonly string[]) {
  p.rect(x, y, size, size, COLORS.inkDeep);
  // The rosette is drawn at 0.5 on a 120 field, centred, stroke 6 in its own units.
  const unit = (size / 120) * 0.5;
  for (const d of rosette) p.path(d, x + size / 2, y + size / 2, unit, { stroke: COLORS.white, width: 6, cap: "butt" });
}

export type { Fonts };
