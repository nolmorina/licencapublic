"use client";

/**
 * Measures of the Ethical Council on one licence: rendered only for roles that may read them
 * (registrars). The sealed records, oldest first, and the actions each one allows, as
 * `applyMeasure` (src/lib/licence/measure.ts) allows them:
 *   - a new record: open a procedure, or record a measure;
 *   - an opened procedure: record its measure, or close it (dismissed);
 *   - a measure in force: close it (overturned or served);
 *   - a closed record: nothing.
 * Every action is PROPOSED; a second registrar approves it on the pending card, as for a
 * revocation. Nothing here is shown on the licence's public page; the measures in force (imposed,
 * with their kind and date) are what a good-standing certificate states, and `onInForce` hands them
 * to the page for the certificates card.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { GlyphCheck, GlyphWarning } from "@/components/shared/status-glyphs";
import { Notice, SectionCard } from "@/components/shared/layout";
import { Tag } from "@/components/site/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { LicenceSummary, OfficeErrorCode } from "@/lib/api-types";
import { listMeasures, officeErrorCode, proposeAction } from "@/lib/client/api";
import { todayDate } from "@/lib/licence/types";
import { MEASURE_CATEGORIES, type MeasureAction, type MeasureCategory, type MeasureClosing, type MeasureDto } from "@/lib/standing-types";
import { cn } from "@/lib/utils";
import { useOffice } from "./chamber";
import { ChoiceSelect } from "./choice-select";
import { ErrorNotice, FormField, describedBy } from "./parts";

type Load =
  | { state: "loading" }
  | { state: "unreadable" }
  | { state: "failed"; error: OfficeErrorCode }
  | { state: "ready"; measures: MeasureDto[] };

/** The form that is open: an action on a new record (`record` null) or on an existing one. */
interface Active {
  action: MeasureAction;
  record: MeasureDto | null;
}

type Problem = "decided" | "decidedEarly" | "category" | "closing";

/** The actions a record allows in its stage. */
function actionsFor(record: MeasureDto): MeasureAction[] {
  if (record.stage === "opened") return ["impose", "close"];
  if (record.stage === "imposed") return ["close"];
  return [];
}

/** The closings that fit a record: a procedure ends without a measure; a measure is overturned or served. */
function closingsFor(record: MeasureDto): MeasureClosing[] {
  return record.stage === "opened" ? ["dismissed"] : ["overturned", "served"];
}

/** The measures in force among a licence's records: imposed and not closed, with a kind. What a new certificate would state. */
export function measuresInForce(records: readonly MeasureDto[]): { measure: MeasureCategory; decided: string }[] {
  return records.flatMap((m) => (m.stage === "imposed" && m.measure ? [{ measure: m.measure, decided: m.decided }] : []));
}

export function MeasuresSection({ licence, blocked, onProposed, refreshKey = 0, onInForce }: {
  licence: LicenceSummary;
  /** Another decision already waits on this licence: one open proposal per licence, so nothing can be proposed. */
  blocked: boolean;
  /** Called once the proposal is stored: the page shows it as the pending card. */
  onProposed: () => void | Promise<void>;
  /** Changes when the page's records may have changed (an approval): the measures are read again. */
  refreshKey?: number;
  /** Told the measures in force after every read; null while they are not known (loading, unreadable, failed). */
  onInForce?: (measures: { measure: MeasureCategory; decided: string }[] | null) => void;
}) {
  const { t, date } = useI18n();
  // The local test setting DEV_NO_AUTHENTICATOR: the approval asks no code, so the note names none.
  const { account } = useOffice();
  const noCode = account.authenticatorOff === true;
  const uid = useId();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [active, setActive] = useState<Active | null>(null);
  const [decided, setDecided] = useState("");
  const [category, setCategory] = useState("");
  const [closing, setClosing] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [failure, setFailure] = useState<OfficeErrorCode | null>(null);
  const [sending, setSending] = useState(false);
  const formHeading = useRef<HTMLHeadingElement>(null);
  const triggers = useRef<Record<string, HTMLButtonElement | null>>({});

  const refresh = useCallback(async () => {
    try {
      setLoad({ state: "ready", measures: await listMeasures(licence.id) });
    } catch (err) {
      const code = officeErrorCode(err);
      setLoad(code === "measures_unreadable" ? { state: "unreadable" } : { state: "failed", error: code });
    }
  }, [licence.id]);

  useEffect(() => {
    // Read on entering the page and after an approval.
    void refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    if (active) formHeading.current?.focus();
  }, [active]);

  useEffect(() => {
    onInForce?.(load.state === "ready" ? measuresInForce(load.measures) : null);
  }, [load, onInForce]);

  const categories = useMemo(() => MEASURE_CATEGORIES.map((c) => ({ value: c, label: t(`issuer.measures.category.${c}`) })), [t]);
  const triggerKey = (action: MeasureAction, record: MeasureDto | null) => `${record?.id ?? "new"}:${action}`;
  const isActive = (action: MeasureAction, record: MeasureDto | null) =>
    active !== null && active.action === action && (active.record?.id ?? null) === (record?.id ?? null);

  function choose(action: MeasureAction, record: MeasureDto | null) {
    if (sending) return;
    if (isActive(action, record)) {
      close();
      return;
    }
    setDecided(todayDate());
    setCategory("");
    // A procedure closes one way only: it is chosen for the reader.
    setClosing(record && action === "close" && record.stage === "opened" ? "dismissed" : "");
    setProblem(null);
    setFailure(null);
    setActive({ action, record });
  }

  function close() {
    if (sending || !active) return;
    const key = triggerKey(active.action, active.record);
    setActive(null);
    setProblem(null);
    setFailure(null);
    requestAnimationFrame(() => triggers.current[key]?.focus());
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!active || sending) return;
    const { action, record } = active;
    const pickedCategory = MEASURE_CATEGORIES.find((c) => c === category) as MeasureCategory | undefined;
    const pickedClosing = record ? closingsFor(record).find((c) => c === closing) : undefined;
    let found: Problem | null = null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(decided) || decided > todayDate()) found = "decided";
    else if (record && decided < record.decided) found = "decidedEarly";
    else if (action === "impose" && !pickedCategory) found = "category";
    else if (action === "close" && !pickedClosing) found = "closing";
    if (found) {
      setProblem(found);
      document.getElementById(found === "category" ? `${uid}-category` : found === "closing" ? `${uid}-closing` : `${uid}-decided`)?.focus();
      return;
    }
    setProblem(null);
    setFailure(null);
    setSending(true);
    try {
      await proposeAction(licence.id, {
        kind: "measure",
        action,
        measureId: record?.id ?? null,
        measure: action === "impose" ? (pickedCategory ?? null) : null,
        decided,
        closedAs: action === "close" ? (pickedClosing ?? null) : null,
      });
      setActive(null);
      await onProposed();
    } catch (err) {
      setFailure(officeErrorCode(err));
    }
    setSending(false);
  }

  /** The open form, shown under the button that opened it. */
  function form() {
    if (!active) return null;
    const { action, record } = active;
    const title = action === "open" ? t("issuer.measures.form.openTitle")
      : action === "impose" ? (record ? t("issuer.measures.form.imposeOnTitle") : t("issuer.measures.form.imposeTitle"))
        : t("issuer.measures.form.closeTitle");
    const text = action === "open" ? t("issuer.measures.form.openText")
      : action === "impose" ? (record ? t("issuer.measures.form.imposeOnText", { date: date(record.decided) }) : t("issuer.measures.form.imposeText"))
        : record?.stage === "opened" ? t("issuer.measures.form.closeOpenedText", { date: date(record.decided) })
          : t("issuer.measures.form.closeImposedText", { date: date(record?.decided ?? decided) });
    const decidedError = problem === "decided" ? t("issuer.measures.form.decidedRequired")
      : problem === "decidedEarly" && record ? t("issuer.measures.form.decidedTooEarly", { date: date(record.decided) }) : undefined;
    const refusal = failure === "transition_not_allowed" ? t("issuer.measures.form.notAllowed")
      : failure === "transition_validity" ? t("issuer.measures.form.decidedRefused") : null;
    const closings = record ? closingsFor(record) : [];

    return (
      <form id={`${uid}-form`} onSubmit={submit} noValidate className="flex flex-col gap-6 border-t border-line pt-6">
        <div className="flex flex-col gap-2">
          <h3 ref={formHeading} tabIndex={-1} className="outline-none">{title}</h3>
          <p className="max-w-[68ch] text-ink-2">{text}</p>
        </div>
        <Notice tone="neutral">{t(noCode ? "issuer.measures.form.twoPersonNoCode" : "issuer.measures.form.twoPerson")}</Notice>
        {failure && (refusal
          ? <Notice tone="danger" role="alert" title={t("issuer.measures.form.errorTitle")}>{refusal}</Notice>
          : <ErrorNotice title={t("issuer.measures.form.errorTitle")} code={failure} focusOnMount />)}

        {action === "impose" && (
          <FormField id={`${uid}-category`} label={t("issuer.measures.form.categoryField")} error={problem === "category" ? t("issuer.measures.form.categoryRequired") : undefined}>
            <ChoiceSelect
              id={`${uid}-category`}
              value={category}
              onChange={(value) => { setCategory(value); setProblem(null); }}
              options={categories}
              placeholder={t("issuer.measures.form.categoryPlaceholder")}
              invalid={problem === "category"}
              describedBy={describedBy(`${uid}-category`, false, problem === "category")}
              className="sm:max-w-96"
            />
          </FormField>
        )}

        {action === "close" && closings.length > 1 && (
          <FormField id={`${uid}-closing`} label={t("issuer.measures.form.closingField")} error={problem === "closing" ? t("issuer.measures.form.closingRequired") : undefined}>
            <ChoiceSelect
              id={`${uid}-closing`}
              value={closing}
              onChange={(value) => { setClosing(value); setProblem(null); }}
              options={closings.map((c) => ({ value: c, label: t(`issuer.measures.closing.${c}`) }))}
              placeholder={t("issuer.measures.form.closingPlaceholder")}
              invalid={problem === "closing"}
              describedBy={describedBy(`${uid}-closing`, false, problem === "closing")}
              className="sm:max-w-96"
            />
          </FormField>
        )}
        {action === "close" && closings.length === 1 && (
          <p className="font-bold text-ink">{t(`issuer.measures.closing.${closings[0]}`)}</p>
        )}

        <FormField
          id={`${uid}-decided`}
          label={action === "open" ? t("issuer.measures.form.decidedOpenField") : t("issuer.measures.form.decidedField")}
          hint={record ? t("issuer.measures.form.decidedHintAfter", { date: date(record.decided) }) : t("issuer.measures.form.decidedHint")}
          error={decidedError}
        >
          <Input
            id={`${uid}-decided`}
            type="date"
            className="sm:max-w-56"
            value={decided}
            max={todayDate()}
            min={record?.decided}
            onChange={(e) => { setDecided(e.target.value); setProblem(null); }}
            aria-invalid={decidedError ? true : undefined}
            aria-describedby={describedBy(`${uid}-decided`, true, decidedError !== undefined)}
            required
          />
        </FormField>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" className="max-sm:h-11" aria-busy={sending || undefined}>
            {sending && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
            {t("issuer.measures.form.submit")}
          </Button>
          <Button type="button" variant="ghost" className="max-sm:h-11" onClick={close}>{t("common.action.cancel")}</Button>
        </div>
      </form>
    );
  }

  /**
   * One action button. It stays `secondary` while its form is open (the form's submit is the one
   * navy button of the card); a quiet hover tint and `aria-expanded` say that it is the open one.
   */
  function trigger(action: MeasureAction, record: MeasureDto | null) {
    const expanded = isActive(action, record);
    const label = action === "open" ? t("issuer.measures.openProcedure") : action === "impose" ? t("issuer.measures.recordMeasure") : t("issuer.measures.close");
    return (
      <Button
        key={action}
        ref={(el: HTMLButtonElement | null) => { triggers.current[triggerKey(action, record)] = el; }}
        type="button"
        variant="secondary"
        size={record ? "sm" : "default"}
        aria-expanded={expanded}
        aria-controls={expanded ? `${uid}-form` : undefined}
        aria-disabled={sending || undefined}
        className={cn("max-sm:h-11", expanded && "bg-hover")}
        onClick={() => choose(action, record)}
      >
        {label}
      </Button>
    );
  }

  return (
    <SectionCard title={t("issuer.measures.title")} id={`${uid}-title`} lead={t("issuer.measures.lead")}>
      {load.state === "loading" && (
        <div aria-busy="true" className="flex flex-col gap-3">
          <p role="status" className="sr-only">{t("issuer.measures.loading")}</p>
          <Skeleton className="h-12 w-full rounded-xs" />
        </div>
      )}
      {load.state === "unreadable" && (
        <Notice tone="caution" title={t("issuer.measures.unreadableTitle")}
          actions={<Button variant="secondary" size="sm" onClick={() => { setLoad({ state: "loading" }); void refresh(); }}>{t("common.action.retry")}</Button>}>
          <p className="max-w-[68ch]">{t("issuer.measures.unreadableText")}</p>
        </Notice>
      )}
      {load.state === "failed" && (
        <ErrorNotice title={t("issuer.measures.loadFailedTitle")} code={load.error}
          retry={() => { setLoad({ state: "loading" }); void refresh(); }} />
      )}

      {load.state === "ready" && (
        <>
          {load.measures.length === 0
            ? <p className="max-w-[68ch] text-ink-2">{t("issuer.measures.empty")}</p>
            : (
              <ul role="list" aria-label={t("issuer.measures.listLabel")} className="flex flex-col divide-y divide-line border-y border-line">
                {load.measures.map((m) => {
                  const actions = blocked ? [] : actionsFor(m);
                  const formHere = active?.record?.id === m.id;
                  return (
                    <li key={m.id} className="flex flex-col gap-3 py-4">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span className="font-bold text-ink">{m.measure ? t(`issuer.measures.category.${m.measure}`) : t("issuer.measures.procedure")}</span>
                            <Tag variant="inline" tone={m.stage === "closed" ? "neutral" : "caution"} icon={m.stage === "closed" ? GlyphCheck : GlyphWarning}>
                              {t(`issuer.measures.stage.${m.stage}`)}
                            </Tag>
                          </div>
                          <span className="text-sm text-ink-2">
                            {m.stage === "opened" ? t("issuer.measures.openedOn", { date: date(m.decided) }) : t("issuer.measures.decidedOn", { date: date(m.decided) })}
                          </span>
                          {m.closedAs && <span className="text-sm text-ink-2">{t("issuer.measures.closedAs", { closing: t(`issuer.measures.closing.${m.closedAs}`) })}</span>}
                        </div>
                        {actions.length > 0 && (
                          <div role="group" aria-label={t("issuer.measures.choose")} className="flex shrink-0 flex-wrap gap-2">
                            {actions.map((a) => trigger(a, m))}
                          </div>
                        )}
                      </div>
                      {formHere && form()}
                    </li>
                  );
                })}
              </ul>
            )}

          {blocked ? (
            <p className="max-w-[68ch] text-ink-2">{t("issuer.measures.pendingNote")}</p>
          ) : (
            <div className="flex flex-col gap-6">
              <div role="group" aria-label={t("issuer.measures.choose")} className="flex flex-wrap gap-2">
                {trigger("open", null)}
                {trigger("impose", null)}
              </div>
              {active && active.record === null && form()}
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}
