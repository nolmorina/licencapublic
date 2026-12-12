import { readFileSync } from "node:fs";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { A4, FONT_FILES, ID1, buildBadgePdf, buildCertificatePdf, type DocumentFonts, type DocumentPdfInput } from "@/components/certificate/pdf";

// The PDF builders are pure: the fonts are read from public/fonts here, as the browser fetches them.
const fonts = Object.fromEntries(
  Object.entries(FONT_FILES).map(([key, file]) => [key, new Uint8Array(readFileSync(path.join(__dirname, "../../public/fonts", file)))]),
) as unknown as DocumentFonts;

const FINGERPRINT = "7d3b319a0c5e4f2a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a";
const TAR = "urn:tar:eip155.31337:5fc8d32690cc91d4c39d9d3abcbd16989f875707";

function input(licence: Partial<DocumentPdfInput["licence"]>, extra: Partial<DocumentPdfInput> = {}): DocumentPdfInput {
  const number = licence.licenceNumber ?? "OIK-100004";
  return {
    licence: {
      licenceNumber: number,
      holderName: "Arbër Hoxha",
      profession: "nurse",
      status: "active",
      validFrom: "2024-01-15",
      validUntil: "2099-01-14",
      ...licence,
    },
    tarId: TAR,
    version: 2,
    fingerprint: `0x${FINGERPRINT}`,
    verifyUrl: `http://localhost:3000/v/${TAR}`,
    shortLink: { href: `http://localhost:3000/n/${number}`, text: `localhost:3000/n/${number}` },
    today: "2026-11-29",
    fonts,
    ...extra,
  };
}

const CASES: [string, DocumentPdfInput][] = [
  ["a valid nurse", input({})],
  ["a suspended nurse", input({ status: "suspended" })],
  ["a specialist doctor with a long specialty", input({ licenceNumber: "OMK-100002", holderName: "Dren Krasniqi", profession: "specialist_doctor", specialty: "gynaecology_obstetrics" })],
  ["a long two-line name with ć and ë", input({ holderName: "Milica Jovanović-Hoxhë Përparimi Gashi-Berisha Krasniqi" })],
  ["no fingerprint and no links", input({}, { fingerprint: null, verifyUrl: null, shortLink: null })],
];

describe.each([
  ["certificate", buildCertificatePdf, A4],
  ["badge", buildBadgePdf, ID1],
] as const)("the %s PDF", (_, build, size) => {
  it.each(CASES)("is one page of the exact size for %s, and the same input gives the same bytes", async (_name, data) => {
    const bytes = await build(data);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    const page = doc.getPage(0).getSize();
    expect(page.width).toBeCloseTo(size.width, 2);
    expect(page.height).toBeCloseTo(size.height, 2);
    expect(doc.getCreator()).toBe("Licenca");
    expect(doc.getTitle()).toContain(data.licence.licenceNumber);
    const again = await build(data);
    expect(Buffer.from(again).equals(Buffer.from(bytes))).toBe(true);
  });
});

describe("page sizes", () => {
  it("are A4 and ID-1 (85.6 x 54 mm)", () => {
    expect(A4.width).toBeCloseTo(595.28, 2);
    expect(A4.height).toBeCloseTo(841.89, 2);
    expect(ID1.width).toBeCloseTo((85.6 / 25.4) * 72, 6);
    expect(ID1.height).toBeCloseTo((54 / 25.4) * 72, 6);
  });
});
