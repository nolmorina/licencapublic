/**
 * The fonts the documents are set in, as TTF bytes: the site's own families (Source Sans 3,
 * Merriweather 700, Geist Mono), served from public/fonts.
 */
export interface DocumentFonts {
  sans: Uint8Array;
  sansSemibold: Uint8Array;
  sansBold: Uint8Array;
  serifBold: Uint8Array;
  mono: Uint8Array;
  monoSemibold: Uint8Array;
}

/** File names under public/fonts (served at /fonts/<name>). */
export const FONT_FILES: Record<keyof DocumentFonts, string> = {
  sans: "SourceSans3-Regular.ttf",
  sansSemibold: "SourceSans3-Semibold.ttf",
  sansBold: "SourceSans3-Bold.ttf",
  serifBold: "Merriweather-Bold.ttf",
  mono: "GeistMono-Regular.ttf",
  monoSemibold: "GeistMono-SemiBold.ttf",
};

let cached: Promise<DocumentFonts> | null = null;

/** Fetches the fonts once per page load (same origin); a failed load is not cached. */
export function loadDocumentFonts(): Promise<DocumentFonts> {
  if (!cached) {
    const entries = Object.entries(FONT_FILES) as [keyof DocumentFonts, string][];
    cached = Promise.all(
      entries.map(async ([key, file]) => {
        const response = await fetch(`/fonts/${file}`);
        if (!response.ok) throw new Error(`font ${file}: HTTP ${response.status}`);
        return [key, new Uint8Array(await response.arrayBuffer())] as const;
      }),
    ).then((pairs) => Object.fromEntries(pairs) as unknown as DocumentFonts);
    cached.catch(() => { cached = null; });
  }
  return cached;
}
