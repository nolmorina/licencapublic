"use client";

/**
 * One licence as the office sees it: its current details and seal, the changes it allows, the
 * withdrawal from public view, and its history. A licence belongs to one chamber; the office band
 * follows it. Once withdrawn, the page shows the notice and the state of the stored copies instead
 * of the changes; once those copies are erased, nothing of the holder is left to show.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { DetailList, DetailRow, Field, Page, PageHeader, Panel, SectionCard, TONE_BORDER } from "@/components/shared/layout";
import { HashSeal } from "@/components/shared/hash-seal";
import { MonoValue } from "@/components/shared/mono-value";
import { StatusBadge, Tag } from "@/components/site/status-badge";
import { VersionTimeline } from "@/components/timeline/version-timeline";
import { buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n/provider";
import type { OfficeErrorCode, OfficeRecord } from "@/lib/api-types";
import type { MeasureCategory } from "@/lib/standing-types";
import { certificatePath, getOfficeRecord, officeErrorCode, verifyPath } from "@/lib/client/api";
import { digestPayload } from "@/lib/registry/canonical";
import { STATUS_LOOK, VERDICT_LOOK, displayStatus } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import { officeHref, useChamber } from "./chamber";
import { PendingCard, PendingHistory, usePending } from "./pending-panel";
import { waitingAction } from "./licence-page-logic";
import { LicenceActions } from "./licence-actions";
import { MeasuresSection } from "./measures-section";
import { ErrorNotice, NewTab, StatusNotice, professionLabel, usePageTitle } from "./parts";
import { StandingSection } from "./standing-section";
import { WithdrawSection } from "./withdraw-section";
import { WithdrawalPanel } from "./withdrawal-panel";

type Load =
  | { state: "loading" }
  | { state: "failed"; error: OfficeErrorCode }
  | { state: "missing" }
  | { state: "ready"; record: OfficeRecord };

export function LicenceDetail({ tarId }: { tarId: string }) {
  const { t, date, dateTime } = useI18n();
  const { chamber, follow, may } = useChamber();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [refreshKey, setRefreshKey] = useState(0);
  // The measures in force, as the measures card last read them: for registrars only (officers never
  // read measures), so the certificates card can say what a new certificate will state.
  const [inForce, setInForce] = useState<{ measure: MeasureCategory; decided: string }[] | null>(null);
  const pending = usePending(tarId);
  // Set once this account proposes something here: the pending card that replaces the form takes focus.
  const [justProposed, setJustProposed] = useState(false);
  // A proposal rejected or cancelled here a moment ago: its card leaves, so this says what happened
  // where it was (and takes focus, as the card's buttons are gone).
  const [closedNote, setClosedNote] = useState<{ how: "rejected" | "cancelled"; n: number } | null>(null);
  // An action approved here a moment ago: its result card stays until Close, but it no longer waits,
  // so the other cards stop saying a decision is waiting (the pending list is read again at Close).
  const [completedId, setCompletedId] = useState<string | null>(null);
  const openAction = pending.open;
  const waiting = waitingAction(openAction, completedId);
  // A correction still waiting (not yet being written) can be replaced by a revocation or withdrawal.
  const correctionWaiting = waiting?.kind === "amend" && waiting.state === "pending";
  const reloadPending = pending.reload;
  const proposed = useCallback(async () => {
    setClosedNote(null);
    await reloadPending();
    setJustProposed(true);
  }, [reloadPending]);

  const refresh = useCallback(async () => {
    try {
      const record = await getOfficeRecord(tarId);
      setLoad(record.licence || record.withdrawal ? { state: "ready", record } : { state: "missing" });
    } catch (err) {
      if (officeErrorCode(err) === "not_found" || officeErrorCode(err) === "not_a_licence") {
        setLoad({ state: "missing" });
        return;
      }
      // A failed refresh after a change keeps what is on screen; only a first load shows the error.
      setLoad((current) => (current.state === "ready" ? current : { state: "failed", error: officeErrorCode(err) }));
    }
  }, [tarId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The band shows the chamber that issued this licence.
  const owner = load.state === "ready" ? load.record.issuer : null;
  useEffect(() => {
    if (owner) follow(owner);
  }, [owner, follow]);

  const data = load.state === "ready" ? (load.record.licence?.data ?? null) : null;
  // The fingerprint of the current version, computed here from the record exactly as the Registry holds it.
  const checksum = useMemo(() => (data ? digestPayload(data).checksum : null), [data]);
  usePageTitle(
    data ? data.holderName
      : load.state === "missing" ? t("issuer.licence.notFoundTitle")
        : load.state === "ready" && load.record.withdrawal ? t("issuer.licence.withdrawnTitle") : t("issuer.licence.metaTitle"),
  );

  const back = (
    <Link href={officeHref("/issuer", owner ?? chamber)} className="link inline-flex min-h-11 items-center gap-1 font-bold sm:min-h-8">
      <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={2.25} />
      {t("issuer.licence.back")}
    </Link>
  );

  if (load.state === "loading") {
    return (
      <Page>
        <div aria-busy="true" className="flex flex-col gap-3">
          <p role="status" className="sr-only">{t("issuer.licence.loading")}</p>
          <Skeleton className="h-4 w-20 rounded-xs" />
          <Skeleton className="h-9 w-72 max-w-full rounded-xs" />
        </div>
        <Panel flush>
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex h-12 items-center gap-6 border-b border-line px-6 last:border-0">
              <Skeleton className="h-3.5 w-28 rounded-xs" /><Skeleton className="h-3.5 w-40 rounded-xs" />
            </div>
          ))}
        </Panel>
      </Page>
    );
  }

  if (load.state === "failed") {
    return (
      <Page>
        <PageHeader title={t("issuer.licence.metaTitle")} back={back} />
        <ErrorNotice
          title={t("issuer.licence.loadFailedTitle")}
          code={load.error}
          className="max-w-[68ch]"
          retry={() => { setLoad({ state: "loading" }); void refresh(); }}
        />
      </Page>
    );
  }

  if (load.state === "missing") {
    return (
      <Page>
        <PageHeader title={t("issuer.licence.notFoundTitle")} lead={t("issuer.licence.notFoundText")} back={back} />
        <MonoValue value={tarId} />
      </Page>
    );
  }

  const { record } = load;
  const { withdrawal } = record;

  // Erased: nothing of the holder is left. The withdrawal and the stored copies' state only.
  if (!record.licence) {
    return (
      <Page>
        <PageHeader title={t("issuer.licence.withdrawnTitle")} lead={t("issuer.licence.withdrawnLead")} back={back} />
        {withdrawal && <WithdrawalPanel tarId={record.id} issuer={record.issuer} withdrawal={withdrawal} erased={record.erased} />}
      </Page>
    );
  }

  const licence = record.licence;
  const ready = licence.data;
  const tone = withdrawal ? VERDICT_LOOK.withdrawn.tone : STATUS_LOOK[displayStatus(ready)].tone;

  const links = (
    <>
      <a href={verifyPath(licence.id)} target="_blank" rel="noreferrer" className={cn(buttonVariants({ variant: "secondary" }), "max-sm:h-11")}>
        {t("issuer.links.verification")}<NewTab />
      </a>
      {!withdrawal && (
        <a href={certificatePath(licence.id)} target="_blank" rel="noreferrer" className={cn(buttonVariants({ variant: "secondary" }), "max-sm:h-11")}>
          {t("issuer.links.certificate")}<NewTab />
        </a>
      )}
      {!withdrawal && may("holder.letter") && (
        <Link href={officeHref(`/issuer/letter/${encodeURIComponent(licence.id)}`)} className={cn(buttonVariants({ variant: "secondary" }), "max-sm:h-11")}>
          {t("issuer.links.letter")}
        </Link>
      )}
    </>
  );

  return (
    <Page className="gap-6 sm:gap-6">
      <div className="flex flex-col gap-3">
        <div className="text-sm">{back}</div>
        {/* The holder is the subject of the page: one card, bordered in the licence's status tone, with the seal, the name, the status and the four facts asked for first. */}
        <header className={cn("card-civic overflow-hidden", TONE_BORDER[tone])}>
          <div className="flex flex-col gap-6 p-4 sm:p-8 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex min-w-0 items-center gap-6">
              <HashSeal hash={checksum} tone={tone} size={88} decorative className="shrink-0 max-sm:hidden" />
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <h1 className="type-display [overflow-wrap:anywhere]">{ready.holderName}</h1>
                  {withdrawal
                    ? <Tag tone="neutral" icon={VERDICT_LOOK.withdrawn.icon}>{t("common.status.withdrawn")}</Tag>
                    : <StatusBadge licence={ready} />}
                </div>
                <p className="type-body-lg text-ink-2">{professionLabel(t, ready)}</p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">{links}</div>
          </div>
          <div className="mx-4 grid grid-cols-1 gap-x-6 gap-y-4 border-t border-line py-4 min-[30rem]:grid-cols-2 sm:mx-8 sm:py-6 lg:grid-cols-4">
            <Field label={t("common.field.licenceNumber")}><MonoValue value={ready.licenceNumber} what={t("common.field.licenceNumber")} className="[&_.hash]:text-ink" /></Field>
            <Field label={t("common.field.issuer")}>{t(`common.issuer.${licence.issuer}.name`)}</Field>
            <Field label={t("common.field.validFrom")}>{date(ready.validFrom)}</Field>
            <Field label={t("common.field.validUntil")}>{date(ready.validUntil)}</Field>
          </div>
        </header>
      </div>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          <SectionCard title={t("issuer.licence.detailsTitle")} id="licence-details-title" flush>
            <DetailList>
              <DetailRow label={t("common.field.profession")}>{t(`common.profession.${ready.profession}`)}</DetailRow>
              {ready.specialty && <DetailRow label={t("common.field.specialty")}>{t(`common.specialty.${ready.specialty}`)}</DetailRow>}
              <DetailRow label={t("common.field.event.type")}>
                {t(`common.event.${ready.event.type}`)}
                {ready.event.reason && <span className="text-ink-2"> · {t(`common.eventReason.${ready.event.reason}`)}</span>}
                <span className="block text-sm text-ink-2">{dateTime(ready.event.date)}</span>
              </DetailRow>
              <DetailRow label={t("common.proof.version")}><span className="tabular-nums">{licence.version}</span></DetailRow>
              <DetailRow label={t("common.proof.tarId")}><MonoValue value={licence.id} truncate={[6, 7]} what={t("common.proof.tarId")} /></DetailRow>
              {checksum && (
                <DetailRow label={t("issuer.licence.fingerprint")}>
                  <MonoValue value={checksum} truncate={[10, 8]} what={t("issuer.licence.fingerprint")} />
                </DetailRow>
              )}
            </DetailList>
          </SectionCard>

          {openAction && (
            <PendingCard
              key={openAction.id}
              action={openAction}
              holderName={ready.holderName}
              justProposed={justProposed}
              onChanged={async (closed) => {
                setJustProposed(false);
                if (closed) setClosedNote((c) => ({ how: closed, n: (c?.n ?? 0) + 1 }));
                setRefreshKey((k) => k + 1);
                await Promise.all([refresh(), pending.reload()]);
              }}
              // An approval re-reads the records as soon as it ends, while its result is still shown.
              // The pending list is left alone until the result is closed: reading it now would
              // remove the card (the action is no longer open) and its result with it.
              onApproved={async () => {
                setCompletedId(openAction.id);
                setRefreshKey((k) => k + 1);
                await refresh();
              }}
              // The records were read at completion; closing only reads the pending list again.
              onDismissed={async () => {
                setJustProposed(false);
                await pending.reload();
                setCompletedId(null);
              }}
            />
          )}

          {!openAction && closedNote && (
            <StatusNotice key={closedNote.n} tone="neutral">
              {t(closedNote.how === "rejected" ? "issuer.pending.closedRejected" : "issuer.pending.closedCancelled")}
            </StatusNotice>
          )}

          {!withdrawal && (
            <LicenceActions
              licence={licence}
              pendingOpen={waiting !== null}
              correctionWaiting={correctionWaiting}
              onProposed={proposed}
              onRecorded={async () => {
                setRefreshKey((k) => k + 1);
                await refresh();
              }}
            />
          )}

          {!withdrawal && may("licences.read") && (
            <StandingSection licence={licence} refreshKey={refreshKey} statedMeasures={may("measures.read") ? inForce : undefined} />
          )}

          {!withdrawal && may("measures.read") && (
            <MeasuresSection licence={licence} blocked={waiting !== null} onProposed={proposed} refreshKey={refreshKey} onInForce={setInForce} />
          )}

          {!withdrawal && may("pending.propose") && (
            <WithdrawSection licence={licence} blocked={waiting !== null && !correctionWaiting} replacesCorrection={correctionWaiting} onProposed={proposed} />
          )}

          {withdrawal && <WithdrawalPanel tarId={record.id} issuer={record.issuer} withdrawal={withdrawal} erased={record.erased} />}
          {pending.actions && <PendingHistory actions={pending.actions} />}
        </div>

        <SectionCard title={t("issuer.licence.historyTitle")} id="history-title">
          <VersionTimeline tarId={licence.id} refreshKey={refreshKey} />
        </SectionCard>
      </div>
    </Page>
  );
}
