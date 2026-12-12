"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/** Copy text, also where `navigator.clipboard` is missing (a page opened over http from a LAN address). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** A 28px quiet square button that copies a value and says so. `what` names the value for screen readers. */
export function CopyButton({ value, what, className }: { value: string; what: string; className?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      aria-label={t("common.proof.copyValue", { what })}
      onClick={async () => {
        if (!(await copyText(value))) return;
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1200);
      }}
      className={cn("inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-3 transition-colors duration-150 hover:bg-sunken hover:text-ink max-sm:size-9", className)}
    >
      {copied ? <Check aria-hidden="true" className="size-3.5 text-valid" strokeWidth={2} /> : <Copy aria-hidden="true" className="size-3.5" strokeWidth={1.75} />}
      <span aria-live="polite" className="sr-only">{copied ? t("common.action.copied") : ""}</span>
    </button>
  );
}

/** "0xa51c1f…8d91c0": keeps the start and the end of a long id. */
export function middle(value: string, head: number, tail: number): string {
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/**
 * An id, hash or address: monospace, in ink-2, never in a coloured chip. `truncate` shortens it in
 * the middle (the full value stays in `title` and is what gets copied); `what` adds a copy button.
 * A TAR id shows its `urn:tar:eip155.<chain>:` prefix in a lighter ink.
 */
export function MonoValue({ value, truncate, what, className }: { value: string; truncate?: [head: number, tail: number]; what?: string; className?: string }) {
  const tar = /^(urn:tar:eip155\.\d+:)(.+)$/.exec(value);
  const shown = (text: string) => (truncate ? middle(text, truncate[0], truncate[1]) : text);
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1 align-middle", className)}>
      <span translate="no" title={truncate ? value : undefined} className="hash min-w-0 text-ink-2">
        {tar ? (<><span className="text-ink-3">{tar[1]}</span>{shown(tar[2])}</>) : shown(value)}
      </span>
      {what && <CopyButton value={value} what={what} />}
    </span>
  );
}
