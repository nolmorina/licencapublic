/**
 * Print one printable sheet (the element that carries `data-sheet`).
 *
 * Every browser but Safari: `window.print()`, exactly as before; the page's own print rules show the
 * sheet alone.
 *
 * Safari: `window.print()` blocks the page for as long as Safari's print sheet is open, and for all
 * that time the live page is in print media, where the print rules hide everything but the sheet.
 * Safari then has nothing to paint behind its print sheet and the page goes black and stays broken
 * (seen 2026-11-29, Safari 27). So in Safari a COPY of the sheet is printed from a hidden same-origin
 * iframe, with copies of the page's stylesheets and style elements (the page's print rules included,
 * so the Safari `@page` margins and the 170mm sheet apply there too), and the page itself never
 * enters print media. Anything that fails on that path falls back to `window.print()`.
 *
 * Safari is detected with the same test the print CSS uses: `@supports (font: -apple-system-body)`.
 * Cmd+P still prints the page itself in every browser.
 */

const FRAME_ATTR = "data-print-frame";
/** How long stylesheets and fonts may take before the copy is printed anyway. */
const LOAD_TIMEOUT_MS = 4000;
/** A last breath for layout after fonts, as in the prototype tried in Safari. */
const SETTLE_MS = 200;
/** When the iframe is removed after Safari's (blocking) print() has returned. */
const REMOVE_AFTER_MS = 1000;

export interface PrintSheetOptions {
  /** Called once when printing has ended (printed or cancelled), on either path. */
  onDone?: () => void;
}

/** True in Safari (WebKit), by the same test as the print CSS. */
export function printsThroughCopy(): boolean {
  try {
    return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("font", "-apple-system-body");
  } catch {
    return false;
  }
}

export function printSheet(sheet: HTMLElement | null, opts: PrintSheetOptions = {}): void {
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    opts.onDone?.();
  };

  if (!sheet || !printsThroughCopy()) {
    printPage(done);
    return;
  }
  try {
    printCopy(sheet, done);
  } catch {
    removeFrames();
    printPage(done);
  }
}

/** The page itself: `window.print()` as before; the end is reported by the window's `afterprint`. */
function printPage(done: () => void): void {
  window.addEventListener("afterprint", done, { once: true });
  window.print();
}

function removeFrames(): void {
  for (const old of document.querySelectorAll(`iframe[${FRAME_ATTR}]`)) old.remove();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | void> {
  return Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms))]);
}

function printCopy(sheet: HTMLElement, done: () => void): void {
  removeFrames();

  const frame = document.createElement("iframe");
  frame.setAttribute(FRAME_ATTR, "");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0;visibility:visible";
  document.body.appendChild(frame);

  const win = frame.contentWindow;
  const doc = frame.contentDocument;
  if (!win || !doc) throw new Error("print frame unavailable");

  // A static string, not a script: it only gives the empty document a doctype (standards mode).
  doc.open();
  doc.write("<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>");
  doc.close();
  doc.documentElement.className = document.documentElement.className;
  doc.documentElement.lang = document.documentElement.lang;
  doc.title = document.title;

  const loads: Promise<void>[] = [];
  for (const node of document.querySelectorAll<HTMLElement>("link[rel~='stylesheet'], style")) {
    const copy = doc.importNode(node, true);
    if (copy.tagName === "LINK") {
      loads.push(new Promise<void>((resolve) => {
        copy.addEventListener("load", () => resolve(), { once: true });
        copy.addEventListener("error", () => resolve(), { once: true });
      }));
    }
    doc.head.appendChild(copy);
  }
  // The copy is the only thing in the document: no page height, padding or background of the site.
  const reset = doc.createElement("style");
  reset.textContent =
    "html,body{margin:0!important;padding:0!important;background:#fff!important;height:auto!important;min-height:0!important;display:block!important}";
  doc.head.appendChild(reset);
  doc.body.appendChild(doc.importNode(sheet, true));

  let removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    frame.remove();
  };
  const finish = () => {
    done();
    // Removed in a later task, never while Safari may still be reading the frame.
    setTimeout(cleanup, REMOVE_AFTER_MS);
  };

  void withTimeout(Promise.all(loads), LOAD_TIMEOUT_MS)
    .then(() => {
      void doc.body.offsetHeight; // lay the copy out so its fonts start loading
      return withTimeout(doc.fonts.ready, LOAD_TIMEOUT_MS);
    })
    .then(() => new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS)))
    .then(() => {
      win.addEventListener("afterprint", finish, { once: true });
      win.focus();
      win.print(); // blocks in Safari until its print sheet closes
      finish();
    })
    .catch(() => {
      cleanup();
      printPage(done);
    });
}
