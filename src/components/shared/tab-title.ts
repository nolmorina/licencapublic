"use client";

/**
 * A tab title set by a client screen, kept while the screen is shown and given back when it goes.
 *
 * Why not a plain `document.title = …` in an effect:
 *   - The site's language switch calls `router.refresh()`, and the page's metadata title (rendered
 *     by React as `<title>`) is written again in the new language AFTER the screen's effect has run:
 *     the screen's own title (a verdict, a holder's name) was lost.
 *   - React rewrites `<title>` only when the metadata's text changes. A title written by a screen
 *     that has gone (signed out, or replaced by "Not available to your role" on the same address)
 *     stayed in the tab: an administrator saw the name of a licence's holder.
 *
 * So: while held, a title written by anything else on the SAME address (the refresh) is replaced by
 * this one again, and the replaced text is remembered as the page's own title. On release, the
 * page's own title is put back, unless the tab already shows another title (a navigation wrote the
 * next page's). On another address nothing is re-applied: that is the next page's title. When two
 * screens hold a title at once, the one that took it last owns it; the other never fights it.
 */
import { useEffect } from "react";

/** What `holdTitle` needs of the browser; the hook passes the real document, the tests a fake. */
export interface TitleEnv {
  get(): string;
  set(title: string): void;
  /** The address without its fragment. */
  where(): string;
  /** Calls `changed` after any change to the document; returns the function that stops it. */
  observe(changed: () => void): () => void;
}

const holders: symbol[] = [];

/** Shows `full` in the tab until the returned function is called. */
export function holdTitle(env: TitleEnv, full: string): () => void {
  const me = Symbol("tab-title");
  holders.push(me);
  let base = env.get();
  const at = env.where();
  const owns = () => holders[holders.length - 1] === me;
  env.set(full);
  const stop = env.observe(() => {
    if (!owns() || env.get() === full || env.where() !== at) return;
    base = env.get();
    env.set(full);
  });
  return () => {
    stop();
    const wasOwner = owns();
    holders.splice(holders.indexOf(me), 1);
    if (wasOwner && env.get() === full) env.set(base);
  };
}

const browserEnv: TitleEnv = {
  get: () => document.title,
  set: (title) => { document.title = title; },
  where: () => `${window.location.pathname}${window.location.search}`,
  observe: (changed) => {
    const observer = new MutationObserver(changed);
    observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  },
};

/** `full` is the complete text of the tab ("Licence · Licenca"); null leaves the tab as it is. */
export function useTabTitle(full: string | null) {
  useEffect(() => (full ? holdTitle(browserEnv, full) : undefined), [full]);
}
