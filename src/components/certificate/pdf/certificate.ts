import { ROSETTE_SKELETON } from "@/components/site/brand-paths";
import { SEAL_OPACITY, sealDrawing } from "@/components/shared/hash-seal";
import { ISSUERS } from "@/lib/licence/profile";
import { STATUS_LOOK } from "@/lib/ui/verdict";
import {
  both, bothDate, bothDated, bothProfession, bothSpecialty, documentIssuer, documentStatus, guillochePaths, hexGroups,
  isDate, qrModules,
} from "../document-parts";
import { COLORS, TONE_COLORS } from "./colors";
import { bi, drawMark, fingerprintHex, newDocument, qrPath, sepOf, stacked, style, type DocumentPdfInput } from "./content";
import {
  Painter, PT, balancedLines, embedFonts, paragraph, stack, textBlock, widthMm, wrapRuns, type TextBlock,
} from "./layout";

/** A4 in points. */
export const A4 = { width: 595.28, height: 841.89 } as const;

/* The sheet in millimetres, from documents.css (.lc-sheet, .lc-page). */
const W = 210;
const H = 297;
const LEFT = 18;
const TOP = 20;
const BOTTOM = 14;
const CW = W - 2 * LEFT; // 174

interface Box { height: number; draw(p: Painter, x: number, y: number): void }

/**
 * The certificate of licence as a one-page A4 PDF, drawn as the on-screen sheet
 * (licence-certificate.tsx and documents.css): same content, measures and colours, bilingual.
 */
export async function buildCertificatePdf(input: DocumentPdfInput): Promise<Uint8Array> {
  const doc = await newDocument(input, "certificate");
  const f = await embedFonts(doc, input.fonts);
  const page = doc.addPage([A4.width, A4.height]);
  const p = new Painter(page, H);
  // The paper: white, as .lc-sheet (a PDF page has no colour of its own).
  p.rect(0, 0, W, H, COLORS.white);
  const { licence } = input;

  const hex = fingerprintHex(input);
  const holder = licence.holderName.trim();
  const number = licence.licenceNumber.trim();
  const issuer = ISSUERS[documentIssuer(licence)];
  const status = documentStatus(licence);
  const tone = TONE_COLORS[STATUS_LOOK[status].tone];
  const inForce = status === "active";
  const docNumber = input.version !== undefined ? `${number}/${input.version}` : number;
  const ink = COLORS.ink;

  // ---------------------------------------------------------------- letterhead (.lc-head)
  const docLabelStyle = style(f.semibold, 8, COLORS.ink2);
  const docLabel = paragraph(bi(both("documents.certificate.docNumber"), docLabelStyle, sepOf(docLabelStyle)), docLabelStyle, 1.38, 60);
  const docValueStyle = style(f.monoSemibold, 10.5, COLORS.inkDeep, 0.01);
  const docValue = textBlock(wrapRuns([{ text: docNumber, style: docValueStyle }], 80), docValueStyle, 1.38);
  const docWidth = Math.max(docLabel.width, docValue.width);
  const markSize = 9;
  const issuerWidth = Math.min(110, CW - 8 - docWidth - markSize - 3);
  const sqStyle = style(f.bold, 12.5, COLORS.inkDeep);
  const enStyle = style(f.sans, 10, COLORS.ink2);
  const issuerText = stack([
    paragraph([{ text: issuer.name.sq, style: sqStyle }], sqStyle, 1.25, issuerWidth),
    Object.assign(paragraph([{ text: issuer.name.en, style: enStyle }], enStyle, 1.3, issuerWidth), { gapBefore: 0.6 }),
  ]);
  const docBlock = stack([docLabel, Object.assign(docValue, { gapBefore: 0.8 })]);
  const head: Box = {
    height: Math.max(0.3 + markSize, issuerText.height, docBlock.height),
    draw(pp, x, y) {
      drawMark(pp, x, y + 0.3, markSize, ROSETTE_SKELETON);
      issuerText.draw(pp, x + markSize + 3, y);
      docLabel.draw(pp, x + CW - docLabel.width, y);
      docValue.draw(pp, x + CW - docValue.width, y + docLabel.height + 0.8);
    },
  };

  // ---------------------------------------------------------------- the band under it (.lc-band)
  const band: Box = {
    height: 6 + 8.5,
    draw(pp, x, y) {
      const top = y + 6;
      const border = 2 * PT;
      pp.rule(x, top, CW, border, COLORS.inkDeep);
      pp.rule(x, top + border + 1.2 * PT, CW, 1.2 * PT, COLORS.accent);
      if (hex) {
        const gy = top + border + 2.5;
        const gh = 8.5 - border - 2.5;
        for (const d of guillochePaths(hex, CW, gh)) pp.path(d, x, gy, 1, { stroke: COLORS.accent, width: 0.1, opacity: 0.6, cap: "butt" });
      }
    },
  };

  // ---------------------------------------------------------------- title, holder, statement
  const titleStyle = style(f.serif, 13, COLORS.inkDeep);
  const title = paragraph(bi(both("documents.certificate.title"), titleStyle, style(f.sans, 13, COLORS.inkDisabled)), titleStyle, 1.3, CW);
  const nameStyle = style(f.serif, 28, ink);
  const nameText = textBlock(balancedLines(holder, nameStyle, CW), nameStyle, 1.15);
  const name: Box = {
    height: 4 + nameText.height + 3 + PT,
    draw(pp, x, y) {
      nameText.draw(pp, x, y + 4);
      pp.rule(x, y + 4 + nameText.height + 3, CW, PT, COLORS.accent);
    },
  };
  const stmtStyle = style(f.sans, 10.5, COLORS.ink2);
  const stmtText = stacked(both(inForce ? "documents.certificate.statement" : "documents.certificate.statementNotInForce"), stmtStyle, stmtStyle, 1.42, 130, 1);
  const statement: Box = { height: 4 + stmtText.height, draw: (pp, x, y) => stmtText.draw(pp, x, y + 4) };

  // ---------------------------------------------------------------- not in force (.lc-void)
  let voidBox: Box | null = null;
  if (!inForce) {
    const border = 1.5 * PT;
    const pad = 2.6;
    const innerW = CW - 2 * pad;
    const iconSize = 8;
    const textW = innerW - 2 * 5 - iconSize - 4;
    const statusStyle = style(f.bold, 22, tone.tone);
    const lineStyle = style(f.bold, 10.5, tone.ink);
    const detailStyle = style(f.sans, 9, COLORS.ink2);
    const words = stack([
      paragraph(bi(both(`common.status.${status}`), statusStyle), statusStyle, 1.1, textW),
      Object.assign(paragraph(bi(both("documents.certificate.notInForce"), lineStyle), lineStyle, 1.38, textW), { gapBefore: 1.2 }),
      Object.assign(stacked(both("documents.certificate.notInForceDetail"), detailStyle, detailStyle, 1.38, textW), { gapBefore: 1.2 }),
    ]);
    const innerH = 2 * 4 + Math.max(0.4 + iconSize, words.height);
    const height = 2 * border + 2 * pad + innerH;
    voidBox = {
      height: 9 + height,
      draw(pp, x, y) {
        const top = y + 9;
        pp.hatch(x, top + border, CW, height - 2 * border, tone.tone, 0.32, 0.35, 1.8);
        pp.rule(x, top, CW, border, tone.tone);
        pp.rule(x, top + height - border, CW, border, tone.tone);
        const ix = x + pad;
        const iy = top + border + pad;
        pp.rect(ix, iy, innerW, innerH, COLORS.white);
        pp.glyph(status, ix + 5, iy + 4 + 0.4, iconSize, tone.tone);
        words.draw(pp, ix + 5 + iconSize + 4, iy + 4);
      },
    };
  }

  // ---------------------------------------------------------------- particulars (.lc-fields)
  const col = (CW - 11 * 6) / 12; // 9mm
  const span = (n: number) => n * col + (n - 1) * 6;
  const labelStyle = style(f.semibold, 8.5, COLORS.ink2);
  const valueStyle = style(f.bold, 11.5, ink);
  const valueEn = style(f.sans, 11.5, COLORS.ink2);
  const field = (label: ReturnType<typeof both>, width: number, value: Box): Box => {
    const labelBlock = stacked(label, labelStyle, labelStyle, 1.3, width);
    const top = 1.5 * PT + 2.2;
    return {
      height: top + labelBlock.height + 1.6 + value.height,
      draw(pp, x, y) {
        pp.rule(x, y, width, 1.5 * PT, COLORS.inkDeep);
        labelBlock.draw(pp, x, y + top);
        value.draw(pp, x, y + top + labelBlock.height + 1.6);
      },
    };
  };
  const plain = (text: string, s = valueStyle, width = 200): TextBlock => paragraph([{ text, style: s }], s, 1.3, width);
  const profession = bothProfession(licence.profession);
  const specialty = bothSpecialty(licence.specialty);
  const third = span(4);
  const lower = specialty ? span(3) : third;
  const statusBox = (width: number): Box => {
    const iconSize = 11 * PT;
    const color = inForce ? ink : tone.ink;
    const words = stacked(both(`common.status.${status}`), style(f.bold, 11.5, color), inForce ? valueEn : style(f.bold, 11.5, color), 1.3, width - iconSize - 1.6);
    return {
      height: Math.max(words.height, 1.6 * PT + iconSize),
      draw(pp, x, y) {
        pp.glyph(status, x, y + 1.6 * PT, iconSize, color);
        words.draw(pp, x + iconSize + 1.6, y);
      },
    };
  };
  const dateBox = (iso: string, width: number): Box =>
    isDate(iso) ? stacked(bothDate(iso), valueStyle, valueEn, 1.3, width) : plain("—", style(f.bold, 11.5, COLORS.inkDisabled));

  const upper: { box: Box; width: number }[] = [
    { width: third, box: field(both("common.field.licenceNumber"), third, plain(number, style(f.monoSemibold, 11.5, ink, 0.01))) },
    { width: third, box: field(both("common.field.profession"), third, profession ? stacked(profession, valueStyle, valueEn, 1.3, third) : plain("—")) },
  ];
  const lowerRow: { box: Box; width: number }[] = [];
  if (specialty) {
    upper.push({ width: third, box: field(both("common.field.specialty"), third, stacked(specialty, valueStyle, valueEn, 1.3, third)) });
    lowerRow.push({ width: lower, box: field(both("common.field.status"), lower, statusBox(lower)) });
  } else {
    upper.push({ width: third, box: field(both("common.field.status"), third, statusBox(third)) });
  }
  lowerRow.push(
    { width: lower, box: field(both("common.field.validFrom"), lower, dateBox(licence.validFrom, lower)) },
    { width: lower, box: field(both("common.field.validUntil"), lower, dateBox(licence.validUntil, lower)) },
    { width: lower, box: field(both("documents.certificate.registerVersion"), lower, plain(input.version !== undefined ? String(input.version) : "—")) },
  );
  const rowHeight = (row: { box: Box }[]) => Math.max(...row.map((c) => c.box.height));
  const fields: Box = {
    height: rowHeight(upper) + 6 + rowHeight(lowerRow),
    draw(pp, x, y) {
      let cx = x;
      for (const c of upper) { c.box.draw(pp, cx, y); cx += c.width + 6; }
      cx = x;
      const y2 = y + rowHeight(upper) + 6;
      for (const c of lowerRow) { c.box.draw(pp, cx, y2); cx += c.width + 6; }
    },
  };

  // ---------------------------------------------------------------- verification (.lc-verify)
  const vBorder = 1.5 * PT;
  const vPad = 6;
  const textW = CW - 2 * vBorder - 2 * vPad - 34 - 30 - 2 * 7;
  const vTitleStyle = style(f.bold, 11, COLORS.inkDeep);
  const leadStyle = style(f.sans, 9, COLORS.ink2);
  const linkStyle = style(f.monoSemibold, 10.5, COLORS.brand, 0.01);
  const smallStyle = style(f.semibold, 8, COLORS.ink2);
  const noteStyle = style(f.sans, 8, COLORS.ink3);
  const hexStyle = style(f.mono, 8, COLORS.ink2, 0.01);
  const vTitle = paragraph(bi(both("documents.certificate.verifyTitle"), vTitleStyle, sepOf(vTitleStyle)), vTitleStyle, 1.3, textW);
  const lead = paragraph(bi(both("documents.certificate.verifyLead"), leadStyle, sepOf(leadStyle)), leadStyle, 1.38, textW);
  const linkText = input.shortLink?.text ?? "";
  const link = textBlock(wrapRuns([{ text: linkText, style: linkStyle }], textW), linkStyle, 1.38);
  const linkBox: Box = {
    height: link.height,
    draw(pp, x, y) {
      if (!linkText) return;
      link.draw(pp, x, y);
      link.lines.forEach((line, i) => {
        const base = y + i * (link.height / link.lines.length) + link.firstBaseline;
        pp.rule(x, base + 0.15 * 10.5 * PT, line.width, 0.5 * PT, COLORS.brand);
      });
      if (input.shortLink) pp.link(x, y, link.width, link.height, input.shortLink.href);
    },
  };
  const blockA = stack([vTitle, Object.assign(lead, { gapBefore: 0.6 }), Object.assign(linkBox, { gapBefore: 0.6 })]);
  const fpLabel = paragraph(bi(both("documents.certificate.fingerprint"), smallStyle, sepOf(smallStyle)), smallStyle, 1.38, textW);
  let fpValue: Box;
  if (hex) {
    const groups = hexGroups(hex);
    const gw = widthMm(groups[0], hexStyle);
    const rows = [groups.slice(0, 8), groups.slice(8)].map((row) => textBlock([{ pieces: row.map((g, i) => ({ text: g, style: hexStyle, x: i * (gw + 1.6), width: gw })), width: 8 * gw + 7 * 1.6 }], hexStyle, 1.45));
    fpValue = stack(rows);
  } else {
    fpValue = paragraph(bi(both("documents.certificate.fingerprintPending"), noteStyle), noteStyle, 1.38, textW);
  }
  const blockB = stack([fpLabel, Object.assign(fpValue, { gapBefore: 0.6 })]);
  const blockC = stacked(both("documents.certificate.verifyNote"), noteStyle, noteStyle, 1.38, textW);
  const verifyText = stack([blockA, Object.assign(blockB, { gapBefore: 2.2 }), Object.assign(blockC, { gapBefore: 2.2 })]);
  const qr = input.verifyUrl ? qrModules(input.verifyUrl) : null;
  const vInner = Math.max(34, verifyText.height, 30);
  const verify: Box = {
    height: 2 * vBorder + 2 * vPad + vInner,
    draw(pp, x, y) {
      const h = 2 * vBorder + 2 * vPad + vInner;
      pp.roundRectStroke(x + vBorder / 2, y + vBorder / 2, CW - vBorder, h - vBorder, 1 - vBorder / 2, vBorder, COLORS.accent);
      const ix = x + vBorder + vPad;
      const iy = y + vBorder + vPad;
      if (hex) {
        const seal = sealDrawing(hex);
        const unit = 34 / 200;
        // The seal's strokes are 0.9 CSS px and the ticks 1 px (non-scaling), at print size.
        const ringWidth = (0.9 * 25.4) / 96 / unit;
        seal.rings.forEach((paths, i) => paths.forEach((d) => pp.path(d, ix + 17, iy + 17, unit, { stroke: COLORS.inkDeep, width: ringWidth, opacity: SEAL_OPACITY[i], cap: "butt" })));
        pp.path(seal.ticks, ix + 17, iy + 17, unit, { stroke: COLORS.inkDeep, width: 25.4 / 96 / unit, opacity: 0.9, cap: "butt" });
        drawMark(pp, ix + 17 - 3.5, iy + 17 - 3.5, 7, ROSETTE_SKELETON);
      }
      verifyText.draw(pp, ix + 34 + 7, iy);
      const qx = ix + 34 + 7 + textW + 7;
      if (qr) {
        const unit = 30 / (qr.size + 8);
        pp.path(qrPath(qr.size, qr.dark), qx + 4 * unit, iy + 4 * unit, unit, { fill: ink });
        if (input.verifyUrl) pp.link(qx, iy, 30, 30, input.verifyUrl);
      } else {
        const pending = stacked(both("documents.certificate.qrPending"), noteStyle, noteStyle, 1.38, 26, 0);
        pp.roundRectStroke(qx, iy, 30, 30, 0, 0.75 * PT, COLORS.lineStrong);
        pending.draw(pp, qx + 2, iy + 15 - pending.height / 2);
      }
    },
  };

  // ---------------------------------------------------------------- footer (.lc-footer)
  const footStyle = style(f.sans, 8, COLORS.ink3);
  const printed = input.today ? bothDated("documents.certificate.printedOn", input.today) : { sq: "", en: null };
  const demo = both("documents.certificate.demo");
  const maxContent = (t: { sq: string; en: string | null }) => Math.max(widthMm(t.sq, footStyle), t.en ? widthMm(t.en, footStyle) : 0);
  const [lw, rw] = [maxContent(printed), maxContent(demo)];
  const over = lw + rw + 8 - CW;
  // Flex items shrink in proportion to their content width when both do not fit.
  const leftW = over > 0 ? lw - (over * lw) / (lw + rw) : lw;
  const rightW = over > 0 ? rw - (over * rw) / (lw + rw) : rw;
  const leftText = stacked(printed, footStyle, footStyle, 1.38, leftW + 0.01);
  const rightText = stacked(demo, footStyle, footStyle, 1.38, rightW + 0.01, 0, "right");
  const footer: Box = {
    height: 7 + Math.max(leftText.height, rightText.height),
    draw(pp, x, y) {
      leftText.draw(pp, x, y + 7);
      rightText.draw(pp, x + CW - rightW - 0.01, y + 7);
    },
  };

  // ---------------------------------------------------------------- vertical rhythm (.lc-gap)
  const top: Box[] = [head, band];
  const holderBlock: Box[] = [title, name, statement, ...(voidBox ? [voidBox] : [])];
  const fixed = [...top, ...holderBlock, fields, verify, footer].reduce((sum, b) => sum + b.height, 0);
  // As .lc-gap: the three gaps share the free height equally. On screen a gap never closes below
  // 9mm (5mm beside a not-in-force band) and a sheet that needs more grows; the PDF page cannot
  // grow, so here the gaps simply take what is left, and never less than 4mm.
  const gap = Math.max(4, (H - TOP - BOTTOM - fixed) / 3);
  let y = TOP;
  const place = (b: Box) => { b.draw(p, LEFT, y); y += b.height; };
  top.forEach(place);
  y += gap;
  holderBlock.forEach(place);
  y += gap;
  place(fields);
  y += gap;
  place(verify);
  place(footer);

  // ---------------------------------------------------------------- the sheet's edges
  p.rect(0, 0, W, 5, COLORS.inkDeep);
  p.rect(0, 5, W, 1, COLORS.accent);
  p.rect(0, H - 2.5, W, 2.5, COLORS.inkDeep);

  return doc.save({ useObjectStreams: true });
}
