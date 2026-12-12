"use client";

import { useEffect, useState } from "react";
import { Notice } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n/provider";
import { historyInBrowser } from "@/lib/client/api";
import { WithdrawnRecordError, type TimelineEntry } from "@/lib/licence/verify";
import { VERDICT_LOOK } from "@/lib/ui/verdict";
import { TimelineItem } from "./timeline-item";

/**
 * CONTRACT (do not change the props): the audit trail of one licence. Loads every version with
 * `historyInBrowser(tarId)` (each checked against the contract) and shows them newest first on a
 * vertical line (a USWDS process list: numbered navy markers joined by a line), with what changed
 * and, one click deeper, the fingerprint comparison.
 * `refreshKey` changes when the caller knows a new version was just recorded.
 *
 * It brings no heading, outer margin or width of its own: it fills the section it is put in.
 */
export interface VersionTimelineProps {
  tarId: string;
  refreshKey?: number;
}

type Loaded =
  | { key: string; tarId: string; entries: TimelineEntry[] }
  | { key: string; tarId: string; entries: null; withdrawn: boolean };

export function VersionTimeline({ tarId, refreshKey }: VersionTimelineProps) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const key = `${tarId}|${refreshKey ?? 0}|${attempt}`;

  useEffect(() => {
    let live = true;
    historyInBrowser(tarId).then(
      (entries) => { if (live) setLoaded({ key, tarId, entries }); },
      (err) => { if (live) setLoaded({ key, tarId, entries: null, withdrawn: err instanceof WithdrawnRecordError }); },
    );
    return () => { live = false; };
  }, [tarId, key]);

  const fresh = loaded?.key === key ? loaded : null;
  // While a refresh of the same licence is in flight, keep showing the history already checked.
  const shown = fresh ?? (loaded?.tarId === tarId && loaded.entries ? loaded : null);
  const busy = !fresh;

  if (!shown) {
    return (
      <div role="status" aria-busy="true" className="flex flex-col">
        <span className="sr-only">{t("documents.timeline.loading")}</span>
        {[0, 1, 2].map((i) => (
          <div key={i} aria-hidden="true" className="group/entry relative flex flex-col gap-3 pb-10 pl-11 last:pb-0 sm:pl-14">
            {i < 2 && <span className="absolute top-8 bottom-0 left-[0.9375rem] w-0.5 bg-line sm:top-10 sm:left-[1.1875rem]" />}
            <Skeleton className="absolute top-0 left-0 size-8 rounded-full sm:size-10" />
            <div className="flex flex-wrap items-center gap-3 pt-0.5 sm:pt-1.5">
              <Skeleton className="h-6 w-36 max-w-full rounded-xs" />
              <Skeleton className="h-[26px] w-20 rounded-xs" />
            </div>
            <Skeleton className="h-5 w-44 max-w-full rounded-xs" />
            <Skeleton className="h-[26px] w-24 rounded-xs" />
            {i === 0 && <Skeleton className="h-24 w-full max-w-[34rem] rounded-xs" />}
            <Skeleton className="h-5 w-56 max-w-full rounded-xs" />
          </div>
        ))}
      </div>
    );
  }

  if (!shown.entries && shown.withdrawn) {
    // The Chamber withdrew the record from public view: no version is served, and that is not a failure.
    return (
      <Notice tone="neutral" icon={VERDICT_LOOK.withdrawn.icon} title={t("documents.timeline.withdrawnTitle")}>
        {t("documents.timeline.withdrawnDetail")}
      </Notice>
    );
  }

  if (!shown.entries) {
    return (
      <Notice
        tone="danger"
        role="alert"
        title={t("documents.timeline.errorTitle")}
        actions={<Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>{t("common.action.retry")}</Button>}
      >
        {t("documents.timeline.errorDetail")}
      </Notice>
    );
  }

  const entries = shown.entries;
  if (entries.length === 0) {
    return <Notice tone="neutral" title={t("documents.timeline.empty")} />;
  }

  const newestFirst = [...entries].sort((a, b) => b.proof.version - a.proof.version);
  const total = newestFirst[0].proof.version;

  return (
    <div aria-busy={busy} className="flex min-w-0 flex-col gap-6">
      <p aria-live="polite" className="text-ink-2">
        {entries.length === 1 ? t("documents.timeline.single") : t("documents.timeline.summary", { n: entries.length })}
      </p>
      <ol role="list" reversed aria-label={t("documents.timeline.listLabel")} className="flex flex-col">
        {newestFirst.map((entry, i) => (
          <TimelineItem
            key={entry.proof.version}
            entry={entry}
            previous={newestFirst[i + 1] ?? null}
            current={entry.proof.version === total}
          />
        ))}
      </ol>
    </div>
  );
}
