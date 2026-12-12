import { ROSETTE_SKELETON } from "@/components/site/brand-paths";
import { SEAL_OPACITY, sealDrawing } from "@/components/shared/hash-seal";
import { ISSUERS } from "@/lib/licence/profile";
import { STATUS_LOOK } from "@/lib/ui/verdict";
import { both, bothDate, bothProfession, bothSpecialty, documentIssuer, documentStatus, isDate, qrModules } from "../document-parts";
import { COLORS, TONE_COLORS } from "./colors";
import { bi, drawMark, fingerprintHex, newDocument, qrPath, sepOf, style, type DocumentPdfInput } from "./content";
import { MM, PT, Painter, embedFonts, paragraph, stack, textBlock, widthMm, type Line, type TextStyle } from "./layout";

/* The card in millimetres, from documents.css (.lc-card): ID-1, 85.6 x 54. */
const W = 85.6;
const H = 54;
const PAD = 4;
const PAD_TOP = 6;
const SIDE = 18;
const COL_GAP = 3.5;
const RADIUS = 3;

/** ID-1 in points. */
export const ID1 = { width: W * MM, height: H * MM } as const;

/**
 * The licence badge as a one-page PDF of exactly ID-1 size, drawn as the on-screen card
 * (licence-badge.tsx and documents.css). The page is the card: its rounded corners are the cut line.
 */
export async function buildBadgePdf(input: DocumentPdfInput): Promise<Uint8Array> {
  const doc = await newDocument(input, "badge");
  const f = await embedFonts(doc, input.fonts);
  const page = doc.addPage([ID1.width, ID1.height]);
  const p = new Painter(page, H);
  const { licence } = input;

  const hex = fingerprintHex(input);
  const issuer = ISSUERS[documentIssuer(licence)];
  const status = documentStatus(licence);
  const tone = TONE_COLORS[STATUS_LOOK[status].tone];
  const inForce = status === "active";
  const padBottom = inForce ? 4 : 10;
  const mainW = W - 2 * PAD - SIDE - COL_GAP;
  const sideX = PAD + mainW + COL_GAP;

  p.save();
  p.clipRoundRect(0, 0, W, H, RADIUS);
  // The card itself: white, as .lc-card (a PDF page has no colour of its own).
  p.rect(0, 0, W, H, COLORS.white);

  // The navy head edge with its teal line.
  p.rect(0, 0, W, 2.2, COLORS.inkDeep);
  p.rect(0, 2.2, W, 0.5, COLORS.accent);

  // ---------------------------------------------------------------- main column (.lc-badgeMain)
  const markSize = 4.4;
  const issuerW = mainW - markSize - 1.6;
  const issuerSq = style(f.bold, 6.5, COLORS.inkDeep);
  const issuerEn = style(f.sans, 6.5, COLORS.ink2);
  const issuerText = stack([
    paragraph([{ text: issuer.shortName.sq, style: issuerSq }], issuerSq, 1.25, issuerW),
    paragraph([{ text: issuer.shortName.en, style: issuerEn }], issuerEn, 1.25, issuerW),
  ]);
  drawMark(p, PAD, PAD_TOP, markSize, ROSETTE_SKELETON);
  issuerText.draw(p, PAD + markSize + 1.6, PAD_TOP);
  let y = PAD_TOP + Math.max(markSize, issuerText.height);

  const nameStyle = style(f.serif, 10.5, COLORS.ink);
  const name = paragraph([{ text: licence.holderName, style: nameStyle }], nameStyle, 1.2, mainW);
  y += inForce ? 3.5 : 3;
  name.draw(p, PAD, y);
  y += name.height;

  const small = style(f.sans, 7, COLORS.ink2);
  const profession = bothProfession(licence.profession);
  if (profession) {
    const block = paragraph(bi(profession, small, sepOf(small)), small, 1.3, mainW);
    y += 1;
    block.draw(p, PAD, y);
    y += block.height;
  }
  const specialty = bothSpecialty(licence.specialty);
  if (specialty) {
    const block = paragraph(bi(specialty, small, sepOf(small)), small, 1.25, mainW);
    y += 0.3;
    block.draw(p, PAD, y);
    y += block.height;
  }

  // The particulars sit at the foot of the column (margin-top: auto).
  const label = style(f.semibold, 6.5, COLORS.ink2);
  const numberStyle = style(f.monoSemibold, 8.5, COLORS.inkDeep, 0.01);
  const valueStyle = style(f.bold, 7.5, COLORS.ink);
  const items = [
    stack([
      paragraph(bi(both("documents.badge.licenceNo"), label, sepOf(label)), label, 1.3, mainW),
      paragraph([{ text: licence.licenceNumber, style: numberStyle }], numberStyle, 1.3, mainW),
    ]),
  ];
  if (isDate(licence.validUntil)) {
    items.push(stack([
      paragraph(bi(both("common.field.validUntil"), label, sepOf(label)), label, 1.3, mainW),
      paragraph(bi(bothDate(licence.validUntil), valueStyle, sepOf(valueStyle)), valueStyle, 1.3, mainW),
    ]));
  }
  const fields = stack(items.map((b, i) => Object.assign(b, { gapBefore: i ? (inForce ? 1.6 : 1.2) : 0 })));
  // When the column overflows, the auto margin is 0 and the particulars follow the text (padding-top
  // 1.4mm), as on screen; the card clips what passes its edge.
  fields.draw(p, PAD, Math.max(y + 1.4, H - padBottom - fields.height));

  // ---------------------------------------------------------------- side column (.lc-badgeSide)
  if (hex) {
    const size = 12;
    const unit = size / 200;
    const cx = sideX + SIDE - size / 2;
    const cy = PAD_TOP + size / 2;
    // HashSeal at 30px: 0.75px strokes (non-scaling), no rim ticks.
    const width = (0.75 * 25.4) / 96 / unit;
    sealDrawing(hex).rings.forEach((paths, i) =>
      paths.forEach((d) => p.path(d, cx, cy, unit, { stroke: COLORS.inkDeep, width, opacity: SEAL_OPACITY[i], cap: "butt" })));
  }
  const qr = input.verifyUrl ? qrModules(input.verifyUrl) : null;
  if (qr && input.verifyUrl) {
    const qy = H - padBottom - SIDE;
    const unit = SIDE / (qr.size + 8);
    p.path(qrPath(qr.size, qr.dark), sideX + 4 * unit, qy + 4 * unit, unit, { fill: COLORS.ink });
    p.link(sideX, qy, SIDE, SIDE, input.verifyUrl);
  }

  // ---------------------------------------------------------------- not in force (.lc-badgeStrip)
  if (!inForce) {
    const top = H - 8;
    const border = 1.25 * PT;
    p.hatch(0, top, W, 8, tone.tone, 0.3, 0.3, 1.4);
    p.rect(0, top, W, border, tone.tone);
    const textStyle = style(f.bold, 7.5, tone.ink);
    // The strip's words sit in an inline-flex box with a 1.2mm gap, so each part of "sq / en"
    // (the slash included, its spaces collapsed) is a flex item 1.2mm from the next.
    const text = both(`common.status.${status}`);
    const parts = text.en ? [text.sq, "/", text.en] : [text.sq];
    const words = textBlock([toLineWithGaps(parts, textStyle, 1.2)], textStyle, 1.3);
    const icon = 8 * PT;
    const innerH = Math.max(icon, words.height);
    const boxW = 1.6 + icon + 1.2 + words.width + 1.6;
    const boxH = innerH + 1;
    const boxY = top + border + (8 - border - boxH) / 2;
    p.rect(PAD, boxY, boxW, boxH, COLORS.white);
    p.glyph(status, PAD + 1.6, boxY + 0.5 + (innerH - icon) / 2, icon, tone.tone);
    words.draw(p, PAD + 1.6 + icon + 1.2, boxY + 0.5 + (innerH - words.height) / 2);
  }

  p.restore();

  // The cutting line: 0.5pt of --line-strong inside the edge.
  p.roundRectStroke(0.25 * PT, 0.25 * PT, W - 0.5 * PT, H - 0.5 * PT, RADIUS - 0.25 * PT, 0.5 * PT, COLORS.lineStrong);

  return doc.save({ useObjectStreams: true });
}

/** Strings laid out one after another with a fixed gap between them (flex items). */
function toLineWithGaps(parts: string[], s: TextStyle, gap: number): Line {
  let x = 0;
  const pieces = parts.map((text, i) => {
    if (i) x += gap;
    const width = widthMm(text, s);
    const piece = { text, style: s, x, width };
    x += width;
    return piece;
  });
  return { pieces, width: x };
}
