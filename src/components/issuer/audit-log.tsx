"use client";

/** The audit log of the chamber, newest first, 50 entries a page. Read-only. */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Page, PageHeader, Panel } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n";
import type { AuditEntryDto, AuditPage, OfficeErrorCode } from "@/lib/api-types";
import { getAuditLog, issuerLicencePath, officeErrorCode } from "@/lib/client/api";
import { cn } from "@/lib/utils";
import { auditActionLabel } from "./audit-label";
import { useOffice } from "./chamber";
import { ErrorNotice, usePageTitle } from "./parts";

type Load = { state: "loading" } | { state: "failed"; error: OfficeErrorCode } | { state: "ready"; data: AuditPage };

const TH = "h-11 border-b border-line-strong bg-sunken px-4 text-start align-middle text-sm font-bold whitespace-nowrap text-ink";
const TD = "px-4 py-3 align-top";
const OUTCOME_TONE = { success: "text-ink", failure: "font-bold text-danger-ink", denied: "font-bold text-caution-ink" } as const;

/** Detail keys shown, in this order; values that are codes are translated where a translation exists. */
const DETAIL_ORDER = ["targetUsername", "role", "fromRole", "event", "kind", "proposedBy", "reason", "category", "stage", "cancelledCertificates", "version", "rows", "issued", "failed", "error", "via", "lockedFor", "secondFactor"] as const;
const STAFF_KINDS = ["create", "role", "enable", "reset_password", "reset_totp", "disable"] as const;

export function AuditLog() {
  const { t, dateTime } = useI18n();
  const { chamber } = useOffice();
  const [page, setPage] = useState(1);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const chamberName = t(`common.issuer.${chamber}.name`);
  usePageTitle(t("issuer.audit.title"));

  // While another page is read the current one stays on screen (marked busy), so the paging
  // button that was pressed keeps focus.
  const [turning, setTurning] = useState(false);
  const refresh = useCallback(async (p: number) => {
    setLoad((current) => (current.state === "ready" ? current : { state: "loading" }));
    setTurning(true);
    try {
      setLoad({ state: "ready", data: await getAuditLog(p) });
    } catch (err) {
      setLoad({ state: "failed", error: officeErrorCode(err) });
    }
    setTurning(false);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read on entering the page and on each page change
    void refresh(page);
  }, [refresh, page]);

  const detailValue = (key: string, value: string | number | boolean | null): string => {
    if (value === null) return "";
    if (key === "secondFactor" && value === "off") return t("issuer.audit.secondFactorOff");
    if ((key === "role" || key === "fromRole") && (value === "officer" || value === "registrar" || value === "admin")) return t(`issuer.role.${value}`);
    if (key === "kind" && (value === "revoke" || value === "withdraw" || value === "amend" || value === "measure" || value === "issue")) return t(`issuer.pending.kind.${value}`);
    if (key === "stage" && (value === "opened" || value === "imposed" || value === "closed")) return t(`issuer.measures.stage.${value}`);
    const staffKind = STAFF_KINDS.find((k) => k === value);
    if (key === "kind" && staffKind) return t(`issuer.staff.kind.${staffKind}`);
    if (key === "event" || key === "reason" || key === "category" || key === "error") {
      const candidates = [`common.event.${value}`, `common.eventReason.${value}`, `common.withdrawalCategory.${value}`, `issuer.errors.${value}`, `common.errors.${value}`, `issuer.policy.${value}`] as MessageKey[];
      for (const c of candidates) {
        const text = t(c);
        if (text !== c) return text;
      }
    }
    return String(value);
  };
  const details = (e: AuditEntryDto) =>
    DETAIL_ORDER.filter((k) => e.details[k] !== undefined && e.details[k] !== null && !(k === "event" && e.action.startsWith("licence.")))
      .map((k) => `${t(`issuer.audit.detail.${k === "event" ? "kind" : k}` as MessageKey)}: ${detailValue(k, e.details[k])}`);

  const pages = load.state === "ready" ? Math.max(1, Math.ceil(load.data.total / load.data.pageSize)) : 1;

  return (
    <Page>
      <PageHeader title={t("issuer.audit.title")} lead={t("issuer.audit.lead", { chamber: chamberName })} />
      {load.state === "loading" && (
        <div aria-busy="true"><p role="status" className="sr-only">{t("issuer.audit.loading")}</p><Skeleton className="h-64 w-full rounded-xs" /></div>
      )}
      {load.state === "failed" && (
        <ErrorNotice title={t("issuer.audit.loadFailedTitle")} code={load.error} className="max-w-[68ch]"
          retry={() => void refresh(page)} />
      )}
      {load.state === "ready" && load.data.entries.length === 0 && <p className="text-ink-2">{t("issuer.audit.empty")}</p>}
      {load.state === "ready" && load.data.entries.length > 0 && (
        <>
          <Panel flush className="overflow-x-auto">
            <table className="w-full min-w-[56rem] border-collapse text-base">
              <caption className="sr-only">{t("issuer.audit.caption", { chamber: chamberName })}</caption>
              <thead>
                <tr>
                  <th scope="col" className={TH}>{t("issuer.audit.colWhen")}</th>
                  <th scope="col" className={TH}>{t("issuer.audit.colWho")}</th>
                  <th scope="col" className={TH}>{t("issuer.audit.colAction")}</th>
                  <th scope="col" className={TH}>{t("issuer.audit.colRecord")}</th>
                  <th scope="col" className={TH}>{t("issuer.audit.colOutcome")}</th>
                </tr>
              </thead>
              <tbody>
                {load.data.entries.map((e) => (
                  <tr key={e.id} className="border-b border-line last:border-0">
                    <td className={cn(TD, "text-sm whitespace-nowrap")}>{dateTime(e.at)}</td>
                    <td className={TD}>
                      {e.username === "system" || e.username === "staff-script"
                        ? t("issuer.audit.system")
                        : e.action === "holder.handover" ? t("issuer.audit.holder")
                        : e.username ? <span className="hash text-sm" translate="no">{e.username}</span> : <span className="text-ink-2">{t("issuer.audit.unknownUser")}</span>}
                    </td>
                    <td className={TD}>
                      <span className="block">{auditActionLabel(t, e.action, e.outcome)}</span>
                      {details(e).map((d) => <span key={d} className="block text-sm text-ink-2">{d}</span>)}
                    </td>
                    <td className={TD}>
                      {e.licenceNumber && e.licenceId
                        ? <Link href={issuerLicencePath(e.licenceId)} className="link hash text-sm" translate="no">{e.licenceNumber}</Link>
                        : e.licenceNumber ? <span className="hash text-sm" translate="no">{e.licenceNumber}</span> : null}
                    </td>
                    <td className={cn(TD, OUTCOME_TONE[e.outcome])}>{t(`issuer.audit.outcome.${e.outcome}`)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
          {/* aria-disabled (Button styles it as disabled), not disabled: a button that disables itself while focused drops focus to the page. */}
          <nav aria-label={t("issuer.audit.pagination")} className="flex flex-wrap items-center gap-4">
            <Button variant="secondary" size="sm" className="max-sm:h-11" aria-disabled={page <= 1 || turning || undefined}
              onClick={() => { if (page > 1 && !turning) setPage((p) => Math.max(1, p - 1)); }}>{t("issuer.audit.previous")}</Button>
            <span className="text-sm text-ink-2" aria-live="polite">{t("issuer.audit.pageOf", { page, pages })}</span>
            <Button variant="secondary" size="sm" className="max-sm:h-11" aria-disabled={page >= pages || turning || undefined}
              onClick={() => { if (page < pages && !turning) setPage((p) => p + 1); }}>{t("issuer.audit.next")}</Button>
          </nav>
        </>
      )}
    </Page>
  );
}
