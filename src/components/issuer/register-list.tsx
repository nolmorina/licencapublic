"use client";

/**
 * The register as the office sees it: every licence of the signed-in account's chamber, the latest
 * change first, with a search and a status filter; then the records the chamber withdrew from
 * public view, from its withdrawal notices (erased ones no longer appear among the licences).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Page, PageHeader, Panel, Section } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { StatusBadge, Tag } from "@/components/site/status-badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n/provider";
import type { OfficeErrorCode, LicenceSummary, WithdrawalRecord } from "@/lib/api-types";
import { issuerLicencePath, listLicences, listWithdrawals, officeErrorCode } from "@/lib/client/api";
import type { IssuerId } from "@/lib/licence/profile";
import { VERDICT_LOOK, displayStatus } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import { officeHref, prefixOf, useChamber } from "./chamber";
import { RoleGate } from "./issuer-gate";
import { PendingHomeNotice } from "./pending-panel";
import { ChoiceSelect } from "./choice-select";
import { ErrorNotice, Segmented, professionLabel } from "./parts";

type Load =
  | { state: "loading" }
  | { state: "failed"; error: OfficeErrorCode }
  | { state: "ready"; licences: LicenceSummary[] };

type Filter = "all" | "active" | "suspended" | "expired" | "revoked";
const FILTERS: Filter[] = ["all", "active", "suspended", "expired", "revoked"];

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Which filter a licence falls under: a licence not yet in force counts as active; a withdrawn record under none but "all". */
function bucket(l: LicenceSummary): Exclude<Filter, "all"> | null {
  if (l.withdrawal) return null;
  const s = displayStatus(l.data);
  return s === "not_yet_valid" ? "active" : s;
}

/** The status cell: "Withdrawn" for a record withdrawn from public view, else the licence's status. */
function RowStatus({ licence, className }: { licence: LicenceSummary; className?: string }) {
  const { t } = useI18n();
  if (licence.withdrawal)
    return <Tag tone="neutral" icon={VERDICT_LOOK.withdrawn.icon} variant="inline" className={className}>{t("common.status.withdrawn")}</Tag>;
  return <StatusBadge licence={licence.data} dense className={className} />;
}

const TH = "h-11 border-b border-line-strong bg-sunken px-4 text-start align-middle text-sm font-bold whitespace-nowrap text-ink";
const TD = "px-4 py-3 align-middle";

/** Each chamber's register on its own: switching chamber starts with a fresh search and filter. */
export function RegisterList() {
  const { chamber, may } = useChamber();
  const router = useRouter();
  // An administrator has no register: their office starts at the staff accounts.
  const admin = !may("licences.read") && may("staff.manage");
  useEffect(() => {
    if (admin) router.replace("/issuer/staff");
  }, [admin, router]);
  if (admin) return null;
  return (
    <RoleGate permission="licences.read">
      <ChamberRegister key={chamber} issuer={chamber} />
    </RoleGate>
  );
}

function ChamberRegister({ issuer }: { issuer: IssuerId }) {
  const { t, date, dateTime } = useI18n();
  const router = useRouter();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const refresh = useCallback(async () => {
    try {
      const licences = await listLicences();
      // The most recent change first, so a licence just issued or changed is at the top.
      licences.sort((a, b) => (a.data.event.date < b.data.event.date ? 1 : a.data.event.date > b.data.event.date ? -1 : 0));
      setLoad({ state: "ready", licences });
    } catch (err) {
      setLoad({ state: "failed", error: officeErrorCode(err) });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the register is read once on entering the page
    void refresh();
  }, [refresh]);

  const licences = load.state === "ready" ? load.licences : null;
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, active: 0, suspended: 0, expired: 0, revoked: 0 };
    for (const l of licences ?? []) {
      c.all += 1;
      const b = bucket(l);
      if (b) c[b] += 1;
    }
    return c;
  }, [licences]);
  const shown = useMemo(() => {
    if (!licences) return [];
    const q = fold(query.trim());
    // The name, the number, and for a specialist the specialty (by its name in the reader's language or its code).
    const matches = (l: LicenceSummary) => fold(l.data.holderName).includes(q) || fold(l.data.licenceNumber).includes(q)
      || (l.data.specialty !== undefined && (fold(t(`common.specialty.${l.data.specialty}`)).includes(q) || fold(l.data.specialty.replace(/_/g, " ")).includes(q)));
    return licences.filter((l) => (filter === "all" || bucket(l) === filter) && (!q || matches(l)));
  }, [licences, query, filter, t]);

  const filterLabel = (f: Filter) => (f === "all" ? t("issuer.register.filterAll") : t(`common.status.${f}`));
  const narrowed = query.trim() !== "" || filter !== "all";
  const versionText = (n: number) => (n === 1 ? t("issuer.register.versionCountOne") : t("issuer.register.versionCount", { n }));
  const chamberName = t(`common.issuer.${issuer}.name`);
  const licencePath = (id: string) => officeHref(issuerLicencePath(id), issuer);

  return (
    <Page>
      <PageHeader
        title={t("issuer.register.title")}
        lead={t("issuer.register.lead", { chamber: chamberName })}
        aside={(
          <>
            <Link href={officeHref("/issuer/batch", issuer)} className={cn(buttonVariants({ variant: "secondary" }), "max-sm:h-11")}>{t("issuer.register.issueSeveral")}</Link>
            <Link href={officeHref("/issuer/new", issuer)} className={cn(buttonVariants(), "max-sm:h-11")}>{t("issuer.register.issueOne")}</Link>
          </>
        )}
      />

      <PendingHomeNotice />

      {load.state === "failed" && (
        <ErrorNotice
          title={t("issuer.register.loadFailedTitle")}
          code={load.error}
          className="max-w-[68ch]"
          retry={() => { setLoad({ state: "loading" }); void refresh(); }}
        />
      )}

      {load.state === "loading" && <RegisterSkeleton />}

      {licences && licences.length === 0 && (
        <Panel raised className="flex flex-col items-start gap-4">
          <div className="flex w-full flex-col gap-2 pb-4 rule-dotted">
            <h2>{t("issuer.register.emptyTitle")}</h2>
            <p className="max-w-[68ch] text-ink-2">{t("issuer.register.emptyText", { chamber: chamberName })}</p>
          </div>
          <Link href={officeHref("/issuer/new", issuer)} className={buttonVariants()}>{t("issuer.register.emptyAction")}</Link>
        </Panel>
      )}

      {licences && licences.length > 0 && (
        <Section title={t("issuer.register.listTitle")} id="register-list-title">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
              <div className="relative w-full sm:w-72">
                <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-ink-2" strokeWidth={2} />
                <Input
                  type="search"
                  aria-label={t(issuer === "omk" ? "issuer.register.searchLabelSpecialty" : "issuer.register.searchLabel")}
                  placeholder={t(issuer === "omk" ? "issuer.register.searchPlaceholderSpecialty" : "issuer.register.searchPlaceholder", { prefix: prefixOf(issuer) })}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-11 pl-10 sm:h-10"
                />
              </div>
              <Segmented
                className="max-lg:hidden"
                label={t("issuer.register.filterLabel")}
                value={filter}
                onChange={setFilter}
                options={FILTERS.map((f) => ({ value: f, label: filterLabel(f), count: counts[f] }))}
              />
              <div className="lg:hidden">
                <label htmlFor="register-filter" className="sr-only">{t("issuer.register.filterLabel")}</label>
                <ChoiceSelect
                  id="register-filter"
                  value={filter}
                  onChange={(v) => setFilter((FILTERS as string[]).includes(v) ? (v as Filter) : "all")}
                  options={FILTERS.map((f) => ({ value: f, label: `${filterLabel(f)} (${counts[f]})` }))}
                  placeholder={filterLabel("all")}
                  className="max-sm:h-11 sm:w-64"
                />
              </div>
            </div>
            <p role="status" className="text-sm font-bold text-ink-2 tabular-nums">
              {narrowed
                ? t("issuer.register.showing", { shown: shown.length, total: licences.length })
                : licences.length === 1 ? t("issuer.register.countOne") : t("issuer.register.count", { n: licences.length })}
            </p>
          </div>

          <Panel flush className="overflow-clip">
            {shown.length === 0
              ? (
                <div className="flex flex-col items-start gap-2 px-4 py-6 sm:px-6">
                  <p className="text-ink-2">{query.trim() ? t("issuer.register.noMatch", { query: query.trim() }) : t("issuer.register.noMatchFilter")}</p>
                  <Button variant="secondary" size="sm" onClick={() => { setQuery(""); setFilter("all"); }}>{t("issuer.register.clearFilter")}</Button>
                </div>
              )
              : (
                <>
                  {/* Desktop: the table. */}
                  <table className="hidden w-full border-separate border-spacing-0 lg:table">
                    <caption className="sr-only">{t("issuer.register.caption", { chamber: chamberName })}</caption>
                    <thead>
                      <tr>
                        <th scope="col" className={TH}>{t("common.field.holderName")}</th>
                        <th scope="col" className={TH}>{t("common.field.licenceNumber")}</th>
                        <th scope="col" className={TH}>{t("common.field.validUntil")}</th>
                        <th scope="col" className={TH}>{t("common.field.status")}</th>
                        <th scope="col" className={TH}>{t("issuer.register.lastChange")}</th>
                        <th scope="col" className={`${TH} text-right`}>{t("issuer.register.versions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((l) => (
                        <tr
                          key={l.id}
                          className="group cursor-pointer transition-colors duration-150 hover:bg-hover [&:not(:last-child)>td]:border-b [&>td]:border-line"
                          onClick={(e) => {
                            if ((e.target as HTMLElement).closest("a, button")) return;
                            router.push(licencePath(l.id));
                          }}
                        >
                          <td className={cn(TD, "h-16")}>
                            <Link href={licencePath(l.id)} className="block w-fit rounded-xs text-base leading-6 font-bold text-brand underline decoration-1 underline-offset-[0.15em] hover:text-brand-ink hover:decoration-2 group-hover:decoration-2">
                              {l.data.holderName}
                            </Link>
                            <span className="block text-sm text-ink-2">{professionLabel(t, l.data)}</span>
                          </td>
                          <td className={TD}><MonoValue value={l.data.licenceNumber} className="[&_.hash]:text-ink" /></td>
                          <td className={cn(TD, "text-sm whitespace-nowrap text-ink-2 tabular-nums")}>{date(l.data.validUntil)}</td>
                          <td className={TD}><RowStatus licence={l} /></td>
                          <td className={TD}>
                            <span className="block text-sm font-semibold text-ink">{t(`common.event.${l.data.event.type}`)}</span>
                            <span className="block text-sm whitespace-nowrap text-ink-2">{dateTime(l.data.event.date)}</span>
                          </td>
                          <td className={cn(TD, "text-right text-base text-ink tabular-nums")}>
                            <span aria-hidden="true">{l.version}</span>
                            <span className="sr-only">{versionText(l.version)}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>

                  {/* Phone and tablet: one item per licence. */}
                  <ul role="list" className="divide-y divide-line lg:hidden">
                    {shown.map((l) => (
                      <li key={l.id} className="flex flex-col gap-2 px-4 py-4 sm:px-6">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex min-w-0 flex-col">
                            <Link href={licencePath(l.id)} className="inline-flex min-h-11 items-center self-start rounded-xs text-base leading-6 font-bold text-brand underline decoration-1 underline-offset-[0.15em] hover:text-brand-ink hover:decoration-2">
                              {l.data.holderName}
                            </Link>
                            <span className="-mt-2 text-sm text-ink-2">{professionLabel(t, l.data)}</span>
                          </div>
                          <RowStatus licence={l} className="mt-3" />
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-2">
                          <MonoValue value={l.data.licenceNumber} />
                          <span className="tabular-nums">{t("issuer.register.untilShort", { date: date(l.data.validUntil) })}</span>
                        </div>
                        <p className="text-sm text-ink-2">
                          {t(`common.event.${l.data.event.type}`)} · {dateTime(l.data.event.date)} · {versionText(l.version)}
                        </p>
                      </li>
                    ))}
                  </ul>
                </>
              )}
          </Panel>
        </Section>
      )}

      {load.state !== "loading" && <WithdrawnRecords issuer={issuer} />}
    </Page>
  );
}

type Withdrawn =
  | { state: "loading" }
  | { state: "failed"; error: OfficeErrorCode }
  | { state: "ready"; records: WithdrawalRecord[] };

/** The chamber's withdrawal notices, verified on-chain by the server: date, grounds, the record, erased or not. */
function WithdrawnRecords({ issuer }: { issuer: IssuerId }) {
  const { t, dateTime } = useI18n();
  const [load, setLoad] = useState<Withdrawn>({ state: "loading" });
  const chamberName = t(`common.issuer.${issuer}.name`);

  const refresh = useCallback(async () => {
    try {
      setLoad({ state: "ready", records: await listWithdrawals() });
    } catch (err) {
      setLoad({ state: "failed", error: officeErrorCode(err) });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once on entering the page
    void refresh();
  }, [refresh]);

  const erasedText = (r: WithdrawalRecord) => t(r.erased === true ? "issuer.register.erasedYes" : r.erased === false ? "issuer.register.erasedNo" : "issuer.register.erasedUnknown");
  const recordLink = (r: WithdrawalRecord) => (
    <Link
      href={officeHref(issuerLicencePath(r.licence), issuer)}
      aria-label={t("issuer.register.openRecord", { id: r.licence })}
      className="inline-flex min-h-11 items-center rounded-xs text-brand underline decoration-1 underline-offset-[0.15em] hover:text-brand-ink hover:decoration-2 sm:min-h-0"
    >
      <span translate="no" className="hash">{shortId(r.licence)}</span>
    </Link>
  );

  return (
    <Section title={t("issuer.register.withdrawnTitle")} id="withdrawn-title" lead={t("issuer.register.withdrawnLead", { chamber: chamberName })}>
      {load.state === "loading" && <Skeleton className="h-24 w-full rounded-xs" />}
      {load.state === "failed" && (
        <ErrorNotice
          title={t("issuer.register.withdrawnLoadFailed")}
          code={load.error}
          className="max-w-[68ch]"
          retry={() => { setLoad({ state: "loading" }); void refresh(); }}
        />
      )}
      {load.state === "ready" && load.records.length === 0 && <p className="text-ink-2">{t("issuer.register.withdrawnEmpty")}</p>}
      {load.state === "ready" && load.records.length > 0 && (
        <Panel flush className="overflow-clip">
          <table className="hidden w-full border-separate border-spacing-0 md:table">
            <caption className="sr-only">{t("issuer.register.withdrawnCaption", { chamber: chamberName })}</caption>
            <thead>
              <tr>
                <th scope="col" className={TH}>{t("issuer.register.colWithdrawnOn")}</th>
                <th scope="col" className={TH}>{t("issuer.register.colGrounds")}</th>
                <th scope="col" className={TH}>{t("issuer.register.colRecord")}</th>
                <th scope="col" className={TH}>{t("issuer.register.colErased")}</th>
              </tr>
            </thead>
            <tbody>
              {load.records.map((r) => (
                <tr key={r.notice} className="[&:not(:last-child)>td]:border-b [&>td]:border-line">
                  <td className={cn(TD, "text-sm whitespace-nowrap text-ink")}>{dateTime(r.date)}</td>
                  <td className={cn(TD, "text-sm text-ink")}>{t(`common.withdrawalCategory.${r.category}`)}</td>
                  <td className={TD}>{recordLink(r)}</td>
                  <td className={cn(TD, "text-sm font-semibold text-ink")}>{erasedText(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul role="list" className="divide-y divide-line md:hidden">
            {load.records.map((r) => (
              <li key={r.notice} className="flex flex-col gap-1 px-4 py-4 sm:px-6">
                {recordLink(r)}
                <p className="text-sm text-ink">{t(`common.withdrawalCategory.${r.category}`)}</p>
                <p className="text-sm text-ink-2">{t("issuer.register.colWithdrawnOn")}: {dateTime(r.date)}</p>
                <p className="text-sm text-ink-2">{t("issuer.register.colErased")}: <span className="font-semibold text-ink">{erasedText(r)}</span></p>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </Section>
  );
}

/** "urn:tar:eip155.31337:9599…07b1": the id with its contract address shortened in the middle. */
function shortId(id: string): string {
  const cut = id.lastIndexOf(":") + 1;
  const address = id.slice(cut);
  return address.length > 12 ? `${id.slice(0, cut)}${address.slice(0, 6)}…${address.slice(-4)}` : id;
}

/** The table's shape while the register loads. */
function RegisterSkeleton() {
  const { t } = useI18n();
  return (
    <div aria-busy="true" className="flex flex-col gap-4">
      <p role="status" className="sr-only">{t("issuer.register.loading")}</p>
      <div className="flex gap-3">
        <Skeleton className="h-10 w-72 rounded-md" />
        <Skeleton className="hidden h-10 w-96 rounded-md lg:block" />
      </div>
      <Panel flush className="overflow-clip">
        <div className="h-11 border-b border-line-strong bg-sunken" />
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="flex h-16 items-center gap-6 border-b border-line px-4 last:border-0">
            <div className="flex w-48 flex-col gap-1.5"><Skeleton className="h-3.5 w-36 rounded-xs" /><Skeleton className="h-3 w-20 rounded-xs" /></div>
            <Skeleton className="h-3.5 w-24 rounded-xs" />
            <Skeleton className="hidden h-3.5 w-28 rounded-xs sm:block" />
            <Skeleton className="hidden h-5 w-16 rounded-xs sm:block" />
          </div>
        ))}
      </Panel>
    </div>
  );
}
