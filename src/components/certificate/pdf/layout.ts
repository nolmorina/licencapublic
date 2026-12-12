import fontkit from "@pdf-lib/fontkit";
import {
  LineCapStyle, LineJoinStyle, PDFString, appendBezierCurve, clip, closePath, endPath, lineTo, moveTo,
  popGraphicsState, pushGraphicsState, rectangle, setCharacterSpacing, setLineJoin,
  type PDFDocument, type PDFFont, type PDFPage, type RGB,
} from "pdf-lib";
import type { DisplayStatus } from "@/lib/ui/verdict";
import { COLORS } from "./colors";
import type { DocumentFonts } from "./fonts";
import { STATUS_GLYPHS } from "./glyphs";

/**
 * Drawing and text layout for the PDF documents. Everything is measured in millimetres from the
 * top-left corner of the page, as documents.css is ("document millimetres"); type sizes are in
 * points. The Painter turns that into PDF space (points, origin at the bottom left).
 */
export const MM = 72 / 25.4;
/** One typographic point in millimetres. */
export const PT = 25.4 / 72;

export interface Fonts {
  sans: PDFFont;
  semibold: PDFFont;
  bold: PDFFont;
  serif: PDFFont;
  mono: PDFFont;
  monoSemibold: PDFFont;
}

/**
 * Ascent and descent (em) that place a line's baseline as the browser does: those of the web fonts
 * the sheet is set in (next/font's Google files, measured in Chromium). Source Sans 3's web build
 * reports 1.024 / 0.400, the static TTF 1.0 / 0.326; Merriweather and Geist Mono agree with the TTFs.
 * (pdf-lib's heightAtSize is not used: it mis-scales the descent of fonts not on 1000 units.)
 */
const LINE_METRICS = {
  sans: { ascent: 1.024, descent: 0.4 },
  serif: { ascent: 0.984, descent: 0.273 },
  mono: { ascent: 1.005, descent: 0.295 },
} as const;

const metricsOf = new WeakMap<PDFFont, { ascent: number; descent: number }>();

/** Embeds the six faces, subset to the glyphs used. */
export async function embedFonts(doc: PDFDocument, bytes: DocumentFonts): Promise<Fonts> {
  doc.registerFontkit(fontkit);
  const embed = async (data: Uint8Array, family: keyof typeof LINE_METRICS) => {
    const font = await doc.embedFont(data, { subset: true });
    metricsOf.set(font, LINE_METRICS[family]);
    return font;
  };
  const [sans, semibold, bold, serif, mono, monoSemibold] = await Promise.all([
    embed(bytes.sans, "sans"), embed(bytes.sansSemibold, "sans"), embed(bytes.sansBold, "sans"),
    embed(bytes.serifBold, "serif"), embed(bytes.mono, "mono"), embed(bytes.monoSemibold, "mono"),
  ]);
  return { sans, semibold, bold, serif, mono, monoSemibold };
}

export interface TextStyle {
  font: PDFFont;
  /** Points. */
  size: number;
  color: RGB;
  /** Letter spacing in em (.lc-mono has 0.01em). */
  tracking?: number;
}

export interface Run {
  text: string;
  style: TextStyle;
}

/** The advance of `text` in millimetres. */
export function widthMm(text: string, style: TextStyle): number {
  const tracking = style.tracking ? style.tracking * style.size * Array.from(text).length : 0;
  return (style.font.widthOfTextAtSize(text, style.size) + tracking) * PT;
}

export interface Piece {
  text: string;
  style: TextStyle;
  /** Offset from the line's start, mm. */
  x: number;
  width: number;
}

export interface Line {
  pieces: Piece[];
  width: number;
}

interface Word {
  /** The space before the word (empty for the first). */
  space: Run | null;
  parts: Run[];
}

function words(runs: Run[]): Word[] {
  const out: Word[] = [];
  let pendingSpace: Run | null = null;
  let current: Word | null = null;
  for (const run of runs) {
    for (const token of run.text.split(/(\s+)/)) {
      if (!token) continue;
      if (/^\s+$/.test(token)) {
        pendingSpace = { text: " ", style: run.style };
        current = null;
        continue;
      }
      if (!current) {
        current = { space: out.length ? pendingSpace : null, parts: [] };
        out.push(current);
        pendingSpace = null;
      }
      current.parts.push({ text: token, style: run.style });
    }
  }
  return out;
}

function toLine(runs: Run[]): Line {
  // Neighbouring runs of the same style are drawn as one string.
  const merged: Run[] = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && last.style === run.style) last.text += run.text;
    else merged.push({ ...run });
  }
  let x = 0;
  const pieces = merged.map((run) => {
    const width = widthMm(run.text, run.style);
    const piece = { text: run.text, style: run.style, x, width };
    x += width;
    return piece;
  });
  return { pieces, width: x };
}

/** Breaks runs into lines at spaces, greedily, to `maxWidth` mm (a word longer than that stays whole). */
export function wrapRuns(runs: Run[], maxWidth: number): Line[] {
  const lines: Run[][] = [];
  let line: Run[] = [];
  let width = 0;
  for (const word of words(runs)) {
    const w = word.parts.reduce((sum, p) => sum + widthMm(p.text, p.style), 0);
    const sw = word.space ? widthMm(word.space.text, word.space.style) : 0;
    if (line.length && width + sw + w > maxWidth + 0.01) {
      lines.push(line);
      line = [...word.parts];
      width = w;
    } else {
      if (line.length && word.space) line.push(word.space);
      line.push(...word.parts);
      width += (line.length > word.parts.length ? sw : 0) + w;
    }
  }
  if (line.length) lines.push(line);
  return lines.map(toLine);
}

/** One line in up to two lines of nearly equal width (CSS `text-wrap: balance`); more when it must. */
export function balancedLines(text: string, style: TextStyle, maxWidth: number): Line[] {
  const all = wrapRuns([{ text, style }], maxWidth);
  if (all.length !== 2) return all;
  const ws = text.trim().split(/\s+/);
  let best: Line[] = all;
  let bestWidth = Math.max(...all.map((l) => l.width));
  for (let k = 1; k < ws.length; k += 1) {
    const pair = [toLine([{ text: ws.slice(0, k).join(" "), style }]), toLine([{ text: ws.slice(k).join(" "), style }])];
    const widest = Math.max(pair[0].width, pair[1].width);
    if (widest <= maxWidth + 0.01 && widest < bestWidth - 0.01) {
      best = pair;
      bestWidth = widest;
    }
  }
  return best;
}

/** The CSS line box: line height and the baseline's distance from the top of the line, mm. */
export function lineBox(strut: TextStyle, lineHeight: number): { height: number; baseline: number } {
  const m = metricsOf.get(strut.font) ?? LINE_METRICS.sans;
  const ascent = m.ascent * strut.size;
  const content = (m.ascent + m.descent) * strut.size;
  const height = lineHeight * strut.size;
  return { height: height * PT, baseline: ((height - content) / 2 + ascent) * PT };
}

export type Align = "left" | "right" | "center";

/** A laid-out block of lines: its height, and a draw at a given top-left. */
export interface TextBlock {
  lines: Line[];
  height: number;
  width: number;
  /** The baseline of the first line, from the block's top. */
  firstBaseline: number;
  draw(p: Painter, x: number, y: number): void;
}

export function textBlock(lines: Line[], strut: TextStyle, lineHeight: number, opts: { align?: Align; boxWidth?: number } = {}): TextBlock {
  const box = lineBox(strut, lineHeight);
  const width = Math.max(0, ...lines.map((l) => l.width));
  return {
    lines,
    height: lines.length * box.height,
    width,
    firstBaseline: box.baseline,
    draw(p, x, y) {
      const boxWidth = opts.boxWidth ?? width;
      lines.forEach((line, i) => {
        const dx = opts.align === "right" ? boxWidth - line.width : opts.align === "center" ? (boxWidth - line.width) / 2 : 0;
        p.line(line, x + dx, y + i * box.height + box.baseline);
      });
    },
  };
}

/** Wraps runs to `maxWidth` and lays them out with the block's own line height. */
export function paragraph(runs: Run[], strut: TextStyle, lineHeight: number, maxWidth: number, align: Align = "left"): TextBlock {
  return textBlock(wrapRuns(runs, maxWidth), strut, lineHeight, { align, boxWidth: maxWidth });
}

/** Several blocks one under another, `gap` mm apart (a flex column). */
export function stack(blocks: { height: number; draw(p: Painter, x: number, y: number): void; gapBefore?: number }[]): { height: number; draw(p: Painter, x: number, y: number): void } {
  let height = 0;
  const offsets = blocks.map((b, i) => {
    if (i > 0) height += b.gapBefore ?? 0;
    const top = height;
    height += b.height;
    return top;
  });
  return { height, draw: (p, x, y) => blocks.forEach((b, i) => b.draw(p, x, y + offsets[i])) };
}

export interface PathPaint {
  fill?: RGB;
  stroke?: RGB;
  /** Stroke width in the path's own units. */
  width?: number;
  opacity?: number;
  cap?: "round" | "butt";
}

/** The page as the documents' CSS sees it: millimetres, y downwards. */
export class Painter {
  constructor(readonly page: PDFPage, readonly heightMm: number) {
    // Round joins everywhere, as the SVG glyphs draw (strokeLinejoin="round").
    page.pushOperators(setLineJoin(LineJoinStyle.Round));
  }

  private X(x: number) { return x * MM; }
  private Y(y: number) { return (this.heightMm - y) * MM; }

  /** One string at a baseline. */
  text(text: string, x: number, baseline: number, style: TextStyle) {
    if (!text) return;
    if (style.tracking) this.page.pushOperators(setCharacterSpacing(style.tracking * style.size));
    this.page.drawText(text, { x: this.X(x), y: this.Y(baseline), size: style.size, font: style.font, color: style.color });
    if (style.tracking) this.page.pushOperators(setCharacterSpacing(0));
  }

  line(line: Line, x: number, baseline: number) {
    for (const piece of line.pieces) this.text(piece.text, x + piece.x, baseline, piece.style);
  }

  rect(x: number, y: number, w: number, h: number, color: RGB, opacity?: number) {
    this.page.drawRectangle({ x: this.X(x), y: this.Y(y + h), width: w * MM, height: h * MM, color, opacity, borderWidth: 0 });
  }

  /** A horizontal rule whose top edge is at `y`, `thickness` mm thick. */
  rule(x: number, y: number, w: number, thickness: number, color: RGB) {
    this.rect(x, y, w, thickness, color);
  }

  /** SVG path data drawn at (x, y) mm, `unit` mm per path unit. */
  path(d: string, x: number, y: number, unit: number, paint: PathPaint) {
    this.page.drawSvgPath(d, {
      x: this.X(x),
      y: this.Y(y),
      scale: unit * MM,
      ...(paint.fill ? { color: paint.fill, opacity: paint.opacity } : {}),
      ...(paint.stroke
        ? {
          borderColor: paint.stroke,
          borderWidth: paint.width ?? 1,
          borderOpacity: paint.opacity,
          borderLineCap: paint.cap === "butt" ? LineCapStyle.Butt : LineCapStyle.Round,
        }
        : {}),
    });
  }

  save() { this.page.pushOperators(pushGraphicsState()); }
  restore() { this.page.pushOperators(popGraphicsState()); }

  /** Clips what follows (until restore) to a rectangle. */
  clipRect(x: number, y: number, w: number, h: number) {
    this.page.pushOperators(rectangle(this.X(x), this.Y(y + h), w * MM, h * MM), clip(), endPath());
  }

  /** Clips what follows (until restore) to a rectangle with rounded corners of radius r. */
  clipRoundRect(x: number, y: number, w: number, h: number, r: number) {
    const k = 0.5523 * r;
    const [l, t, rt, b] = [x, y, x + w, y + h];
    const P = (px: number, py: number) => [this.X(px), this.Y(py)] as const;
    const ops = [
      moveTo(...P(l + r, t)),
      lineTo(...P(rt - r, t)),
      appendBezierCurve(...P(rt - r + k, t), ...P(rt, t + r - k), ...P(rt, t + r)),
      lineTo(...P(rt, b - r)),
      appendBezierCurve(...P(rt, b - r + k), ...P(rt - r + k, b), ...P(rt - r, b)),
      lineTo(...P(l + r, b)),
      appendBezierCurve(...P(l + r - k, b), ...P(l, b - r + k), ...P(l, b - r)),
      lineTo(...P(l, t + r)),
      appendBezierCurve(...P(l, t + r - k), ...P(l + r - k, t), ...P(l + r, t)),
      closePath(),
      clip(),
      endPath(),
    ];
    this.page.pushOperators(...ops);
  }

  /** A rounded rectangle's outline, the stroke centred on the given edges. */
  roundRectStroke(x: number, y: number, w: number, h: number, r: number, width: number, color: RGB) {
    const d = r <= 0 ? `M0 0H${w}V${h}H0Z` : `M${r} 0H${w - r}A${r} ${r} 0 0 1 ${w} ${r}V${h - r}A${r} ${r} 0 0 1 ${w - r} ${h}H${r}A${r} ${r} 0 0 1 0 ${h - r}V${r}A${r} ${r} 0 0 1 ${r} 0Z`;
    this.path(d, x, y, 1, { stroke: color, width });
  }

  /**
   * Hatching as CSS `repeating-linear-gradient(-45deg, colour 0 stripe, transparent stripe period)`
   * over a box: "/" stripes, `stripe` mm wide every `period` mm, counted from the bottom-right corner.
   */
  hatch(x: number, y: number, w: number, h: number, color: RGB, opacity: number, stripe: number, period: number) {
    this.save();
    this.clipRect(x, y, w, h);
    const root = Math.SQRT2;
    const corner = x + w + (y + h);
    const reach = w + h;
    let d = "";
    for (let c = corner; c > x + y - period * root; c -= period * root) {
      const c2 = c - stripe * root;
      // The band between the lines x + y = c2 and x + y = c, long enough to cross the box.
      const x0 = x - h - 1;
      const x1 = x + w + 1;
      d += `M${x0} ${c2 - x0}L${x1} ${c2 - x1}L${x1} ${c - x1}L${x0} ${c - x0}Z`;
      if (corner - c > reach * 2) break;
    }
    this.path(d, 0, 0, 1, { fill: color, opacity });
    this.restore();
  }

  /** A status glyph (24 x 24 box) at (x, y), `size` mm square, in `color` with its cut in white. */
  glyph(status: DisplayStatus, x: number, y: number, size: number, color: RGB) {
    const unit = size / 24;
    for (const part of STATUS_GLYPHS[status]) {
      const colour = part.cut ? COLORS.white : color;
      if (part.paint === "fill") this.path(part.d, x, y, unit, { fill: colour });
      else this.path(part.d, x, y, unit, { stroke: colour, width: part.width, cap: "round" });
    }
  }

  /** A link annotation over a box (the short link and the QR code open the verification page). */
  link(x: number, y: number, w: number, h: number, url: string) {
    const context = this.page.doc.context;
    const annot = context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [this.X(x), this.Y(y + h), this.X(x + w), this.Y(y)],
      Border: [0, 0, 0],
      A: { Type: "Action", S: "URI", URI: PDFString.of(url) },
    });
    this.page.node.addAnnot(context.register(annot));
  }
}
