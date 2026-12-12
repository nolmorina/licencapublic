/**
 * The certificate and the badge as vector PDFs, drawn in the browser from the verified licence
 * (pdf-lib, fonts embedded and subset). Loaded with a dynamic import() by the certificate page, so
 * none of it is in the page's first load.
 */
import { buildBadgePdf } from "./badge";
import { buildCertificatePdf } from "./certificate";
import type { DocumentPdfInput } from "./content";
import { loadDocumentFonts } from "./fonts";

export { buildBadgePdf, ID1 } from "./badge";
export { buildCertificatePdf, A4 } from "./certificate";
export type { DocumentPdfInput } from "./content";
export { FONT_FILES, loadDocumentFonts, type DocumentFonts } from "./fonts";

export type PdfKind = "certificate" | "badge";

/** "licence-OIK-100004-certificate.pdf" */
export function pdfFileName(kind: PdfKind, licenceNumber: string): string {
  const number = licenceNumber.trim().replace(/[^A-Za-z0-9-]/g, "") || "licence";
  return `licence-${number}-${kind}.pdf`;
}

/** Loads the fonts (once), builds the document and hands it to the browser as a download. */
export async function downloadDocumentPdf(kind: PdfKind, input: Omit<DocumentPdfInput, "fonts">): Promise<void> {
  const fonts = await loadDocumentFonts();
  const build = kind === "certificate" ? buildCertificatePdf : buildBadgePdf;
  const bytes = await build({ ...input, fonts });
  saveFile(pdfFileName(kind, input.licence.licenceNumber), bytes, "application/pdf");
}

/** Saves bytes as a file through a blob URL (released once the download has started). */
function saveFile(filename: string, bytes: Uint8Array, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Safari starts the download after the click returns; revoking at once can cancel it.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
