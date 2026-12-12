"use client";

/**
 * Propose several new licences of the signed-in account's chamber, in one sitting (decided by the
 * owner 2026-11-27: a new licence takes two people). Rows are pasted or typed and checked one by
 * one; the whole batch is then sent as ONE proposal, and a registrar other than the proposer checks
 * every row and approves it on the approvals page, where the licences are issued one after another.
 * Nothing reaches the Registry from here. The doctors' chamber has a specialty column; the nurses'
 * has none.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { Page, PageHeader, Panel, Section, SectionCard } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { translate, LOCALES, type MessageKey } from "@/i18n";
import { useI18n } from "@/i18n/provider";
import { BATCH_LIMIT, type OfficeErrorCode, type PendingActionDto } from "@/lib/api-types";
import { OfficeError, listLicences, listPending, officeErrorCode, proposeIssue } from "@/lib/client/api";
import {
  ISSUERS, SPECIALTIES, professionsOf, requiresSpecialty,
  type IssueInput, type IssuerId, type Profession, type Specialty,
} from "@/lib/licence/types";
import { cn } from "@/lib/utils";
import { Indicator } from "./anchor-steps";
import { ChoiceSelect } from "./choice-select";
import { useChamber, useHoldChamber } from "./chamber";
import { checkDraft, errorVars, isFieldName, refusalMessage, type FieldErrors } from "./issue-form";
import { SentForApproval } from "./issue-proposal";
import { explainedByFields, numbersInOpenProposals, problemFor, rowFields } from "./issue-proposal-logic";
import { emptyDraft, nextLicenceNumber, normaliseDate, splitRecords, validUntilFrom, type IssueDraft } from "./licence-helpers";
import { ErrorNotice, FieldError, FormField, countsChanged, describedBy, useRetryWhenResumed } from "./parts";

interface Row {
  key: number;
  draft: IssueDraft;
  /** Errors are shown once the row has been pasted, edited, or sent. */
  touched: boolean;
  /** Pasted text that matched no profession or specialty, kept to say what was not understood. */
  unread?: { profession?: string; specialty?: string };
  /** What the server refused in this row when the batch was last sent; cleared when the row is edited. */
  server?: FieldErrors;
}

type RowStatus = "ready" | "invalid";

/** Example rows of each chamber; the people are fictional. */
const EXAMPLES: Record<IssuerId, { holderName: string; profession: Profession; specialty?: Specialty }[]> = {
  oik: [
    { holderName: "Arta Krasniqi", profession: "nurse" },
    { holderName: "Blerim Gashi", profession: "nurse" },
    { holderName: "Drita Berisha", profession: "midwife" },
    { holderName: "Valon Hoxha", profession: "specialist_nurse" },
  ],
  omk: [
    { holderName: "Liridona Shala", profession: "specialist_doctor", specialty: "cardiology" },
    { holderName: "Arben Morina", profession: "doctor" },
    { holderName: "Vjosa Rexhepi", profession: "specialist_doctor", specialty: "paediatrics" },
    { holderName: "Faton Bytyqi", profession: "doctor" },
  ],
};

/** The columns a row edits. The chamber is the office's, not a column. */
type DraftField = Exclude<keyof IssueDraft, "issuer">;

const FIELDS: DraftField[] = ["licenceNumber", "holderName", "profession", "specialty", "validFrom", "validUntil"];

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[_\s]+/g, " ").trim().toLowerCase();

/**
 * The ways a label may be typed. "Mjek/e specialist/e" is also "mjek specialist" and "mjeke
 * specialiste"; "Infermier/e" is also "infermier" and "infermiere".
 */
function spellings(label: string): string[] {
  const text = plain(label);
  if (!text.includes("/")) return [text];
  return [text, text.replace(/\/e\b/g, ""), text.replace(/\/e\b/g, "e")];
}

/** The code whose code or label (English or Albanian, any case, with or without diacritics) is `text`; "" when none is. */
function codeFrom<C extends string>(text: string, codes: readonly C[], labelKey: (code: C) => MessageKey): C | "" {
  const wanted = plain(text);
  if (!wanted) return "";
  for (const code of codes) {
    if (plain(code) === wanted) return code;
    for (const locale of LOCALES) if (spellings(translate(locale, labelKey(code))).includes(wanted)) return code;
  }
  return "";
}

const looksLikeDate = (text: string) => /^\d{1,4}[-./]\d{1,2}[-./]\d{1,4}$/.test(text.trim());

/**
 * Licences of "* number; name; profession; [specialty;] from; until" (or commas, or tabs; see
 * splitRecords for where one licence ends and the next begins) -> drafts of this chamber. The specialty column is optional: a fourth cell that is not a date is the specialty.
 */
function parseRows(text: string, issuer: IssuerId): { draft: IssueDraft; unread: Row["unread"] }[] {
  const rows: { draft: IssueDraft; unread: Row["unread"] }[] = [];
  for (const [i, line] of splitRecords(text).entries()) {
    const cells = (line.includes(";") ? line.split(";") : line.includes("\t") ? line.split("\t") : line.split(",")).map((c) => c.trim());
    if (i === 0 && /licen/i.test(cells[0] ?? "")) continue; // a header line
    const withSpecialty = cells.length >= 6 || (cells.length >= 4 && cells[3] !== "" && !looksLikeDate(cells[3]));
    const [from, until] = withSpecialty ? [cells[4], cells[5]] : [cells[3], cells[4]];
    const draft = emptyDraft(issuer);
    const unread: NonNullable<Row["unread"]> = {};
    draft.licenceNumber = (cells[0] ?? "").toUpperCase();
    draft.holderName = cells[1] ?? "";
    draft.profession = codeFrom(cells[2] ?? "", professionsOf(issuer), (p) => `common.profession.${p}`);
    if (!draft.profession && cells[2]) unread.profession = cells[2];
    if (withSpecialty) {
      draft.specialty = codeFrom(cells[3] ?? "", SPECIALTIES, (s) => `common.specialty.${s}`);
      if (!draft.specialty && cells[3]) unread.specialty = cells[3];
    }
    if (from) draft.validFrom = normaliseDate(from);
    if (until) draft.validUntil = normaliseDate(until);
    else if (from) draft.validUntil = validUntilFrom(draft.validFrom);
    rows.push({ draft, unread: Object.keys(unread).length > 0 ? unread : undefined });
  }
  return rows;
}

/** The select's way of saying "no specialty": a value no specialty has. */
const NO_SPECIALTY = "none";

/* The rows are one table on a wide screen and stacked blocks below it; the same elements serve both. */
const TH = "h-11 border-b border-line-strong bg-sunken px-2 text-left align-middle text-sm font-bold whitespace-nowrap text-ink first:pl-4 last:pr-4";
const TD = "min-w-0 xl:px-2 xl:py-2 xl:align-top";
const CELL_LABEL = "mb-1.5 block text-sm font-bold text-ink xl:sr-only";

/** The rows belong to one chamber: switching chamber starts a new batch. */
export function BatchIssue() {
  const { chamber } = useChamber();
  return <ChamberBatch key={chamber} issuer={chamber} />;
}

function ChamberBatch({ issuer }: { issuer: IssuerId }) {
  const { t, locale } = useI18n();
  const [rows, setRows] = useState<Row[]>([]);
  const [pasted, setPasted] = useState("");
  const [notice, setNotice] = useState<MessageKey | null>(null);
  const [existing, setExisting] = useState<string[]>([]);
  /** Numbers already in one of the chamber's proposals waiting for approval. */
  const [proposed, setProposed] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState(false);
  const [sent, setSent] = useState<PendingActionDto | null>(null);
  const [requestError, setRequestError] = useState<OfficeErrorCode | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const nextKey = useRef(1);
  useHoldChamber(running);
  const hasSpecialty = ISSUERS[issuer].specialties.length > 0;
  const vars = errorVars(issuer);

  // A read that failed because the session had ended is made again once the same account is back.
  const [readFailed, setReadFailed] = useState<OfficeErrorCode | null>(null);
  const [readAgain, setReadAgain] = useState(0);
  useRetryWhenResumed(readFailed, () => { setReadFailed(null); setReadAgain((n) => n + 1); });
  useEffect(() => {
    let alive = true;
    const failed = (err: unknown) => { if (alive) setReadFailed(officeErrorCode(err)); };
    listLicences().then((licences) => {
      if (alive) setExisting(licences.map((l) => l.data.licenceNumber));
    }, failed);
    listPending().then((open) => {
      if (alive) setProposed(numbersInOpenProposals(open));
    }, failed);
    return () => { alive = false; };
  }, [sent, issuer, readAgain]);

  const professions = useMemo(() => professionsOf(issuer).map((p) => ({ value: p, label: t(`common.profession.${p}`) })), [issuer, t]);
  const specialties = useMemo(
    () => SPECIALTIES.map((s) => ({ value: s, label: t(`common.specialty.${s}`) })).sort((a, b) => a.label.localeCompare(b.label, locale)),
    [locale, t],
  );

  /**
   * Per row: the field errors, including numbers used twice in the batch, already in the register,
   * or already in a proposal waiting for approval, and what the server refused when it was last sent.
   */
  const checks = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const number = row.draft.licenceNumber.trim().toUpperCase();
      counts.set(number, (counts.get(number) ?? 0) + 1);
    }
    const taken = new Set(existing);
    return new Map(rows.map((row) => {
      const { input, errors } = checkDraft(row.draft);
      // Fields whose server refusal was cleared by an edit are left out (their value is undefined).
      const found: FieldErrors = Object.fromEntries(Object.entries({ ...row.server, ...errors }).filter(([, v]) => v));
      // Pasted words that matched nothing: say which.
      if (found.profession && row.unread?.profession) found.profession = "issuer.batch.unreadProfession";
      if (row.unread?.specialty && requiresSpecialty(row.draft.profession) && !row.draft.specialty) found.specialty = "issuer.batch.unreadSpecialty";
      if (input) {
        if (taken.has(input.licenceNumber)) found.licenceNumber = "issuer.form.errors.duplicate";
        else if (proposed.has(input.licenceNumber)) found.licenceNumber = "issuer.form.errors.inProposal";
        else if ((counts.get(input.licenceNumber) ?? 0) > 1) found.licenceNumber = "issuer.batch.duplicateInBatch";
      }
      const valid = Boolean(input) && Object.keys(found).length === 0;
      return [row.key, { input: valid ? input : null, errors: found }] as const;
    }));
  }, [rows, existing, proposed]);

  const sendable = rows.filter((row) => checks.get(row.key)?.input);
  const blocked = rows.length - sendable.length;

  function newRow(draft: IssueDraft, touched: boolean, unread?: Row["unread"]): Row {
    const key = nextKey.current;
    nextKey.current += 1;
    return { key, draft, touched, unread };
  }

  /** Appends the rows that fit; returns the keys of those added. */
  function append(added: { draft: IssueDraft; unread?: Row["unread"] }[], touched: boolean): number[] {
    const room = BATCH_LIMIT - rows.length;
    setNotice(added.length > room ? "issuer.batch.limitReached" : null);
    const fresh = added.slice(0, Math.max(room, 0)).map((a) => newRow(a.draft, touched, a.unread));
    setRows([...rows, ...fresh]);
    setRequestError(null);
    return fresh.map((row) => row.key);
  }

  /**
   * The pasted rows just added, once their checks have run: focus moves to the first field that
   * needs correcting among them, or to the first new row, and the count is announced. "Add these
   * licences" disables itself once the text is taken, so focus must go somewhere on purpose.
   */
  const justAdded = useRef<{ keys: number[]; truncated: boolean } | null>(null);
  useEffect(() => {
    const added = justAdded.current;
    if (!added) return;
    justAdded.current = null;
    const fresh = rows.filter((row) => added.keys.includes(row.key));
    const bad = fresh.filter((row) => !checks.get(row.key)?.input);
    const n = fresh.length;
    const m = bad.length;
    const counted = n === 1
      ? (m === 0 ? t("issuer.batch.addedOne") : t("issuer.batch.addedOneFix"))
      : m === 0 ? t("issuer.batch.addedMany", { n }) : m === 1 ? t("issuer.batch.addedManyFixOne", { n }) : t("issuer.batch.addedManyFixMany", { n, m });
    const text = added.truncated ? `${counted} ${t("issuer.batch.limitReached", { limit: BATCH_LIMIT })}` : counted;
    const first = bad[0];
    const field = first && FIELDS.find((f) => checks.get(first.key)?.errors[f]);
    const target = first && field ? `batch-${first.key}-${field}` : fresh[0] ? `batch-${fresh[0].key}-licenceNumber` : null;
    setAnnouncement("");
    requestAnimationFrame(() => {
      setAnnouncement(text);
      if (target) document.getElementById(target)?.focus();
    });
  }, [rows, checks, t]);

  function addPasted() {
    const parsed = parseRows(pasted, issuer);
    if (parsed.length === 0) {
      setNotice("issuer.batch.nothingPasted");
      return;
    }
    const keys = append(parsed, true);
    if (keys.length > 0) justAdded.current = { keys, truncated: keys.length < parsed.length };
    setPasted("");
  }

  function fillExample() {
    const taken = rows.map((r) => r.draft.licenceNumber.trim().toUpperCase());
    const drafts: IssueDraft[] = [];
    for (const example of EXAMPLES[issuer]) {
      const number = nextLicenceNumber(issuer, existing, [...taken, ...drafts.map((d) => d.licenceNumber)]);
      drafts.push({ ...emptyDraft(issuer, number), ...example });
    }
    append(drafts.map((draft) => ({ draft })), true);
  }

  function edit(key: number, field: DraftField, value: string) {
    setRows((current) => current.map((row) => {
      if (row.key !== key) return row;
      const draft = { ...row.draft, [field]: value };
      // A specialty belongs only to the profession that requires one.
      if (field === "profession" && !requiresSpecialty(value)) draft.specialty = "";
      const unread = row.unread && { ...row.unread, [field]: undefined };
      // The server's refusal of this field no longer holds once it is changed.
      const server = row.server && { ...row.server, [field]: undefined };
      if (server && field === "profession") server.specialty = undefined;
      return { ...row, draft, unread, server, touched: true };
    }));
  }

  /** Take the person to the first field that needs correcting, and say how many rows do. */
  function showFirstProblem(withErrors: Map<number, FieldErrors>, count: number) {
    const first = rows.find((row) => Object.values(withErrors.get(row.key) ?? {}).some(Boolean));
    const field = first && FIELDS.find((f) => withErrors.get(first.key)?.[f]);
    setAnnouncement("");
    requestAnimationFrame(() => {
      setAnnouncement(count === 1 ? t("issuer.batch.fixOne") : t("issuer.batch.fixMany", { n: count }));
      if (first && field) document.getElementById(`batch-${first.key}-${field}`)?.focus();
    });
  }

  async function start() {
    if (running) return;
    setRows((current) => current.map((row) => ({ ...row, touched: true })));
    if (blocked > 0) {
      // The batch is one proposal: every row must be right before it is sent.
      showFirstProblem(new Map(rows.map((row) => [row.key, checks.get(row.key)?.errors ?? {}])), blocked);
      return;
    }
    const inputs = sendable.map((row) => checks.get(row.key)?.input).filter((input): input is IssueInput => Boolean(input));
    const keys = sendable.map((row) => row.key);
    setRunning(true);
    setRequestError(null);
    setNotice(null);
    try {
      const action = await proposeIssue(inputs);
      setSent(action);
      countsChanged();
    } catch (err) {
      const code = officeErrorCode(err);
      const fields = err instanceof OfficeError ? err.fields : undefined;
      const { rows: perRow } = rowFields(fields);
      const marked = new Map<number, FieldErrors>();
      for (const [index, names] of perRow) {
        const key = keys[index];
        if (key === undefined) continue;
        const errors: FieldErrors = {};
        for (const name of names) if (isFieldName(name) && name !== "issuer") errors[name] = refusalMessage(problemFor(code, name), name);
        marked.set(key, errors);
      }
      setRows((current) => current.map((row) => ({ ...row, server: marked.get(row.key) })));
      if (marked.size > 0 && explainedByFields(code, fields)) showFirstProblem(marked, marked.size);
      else setRequestError(code);
    }
    setRunning(false);
  }

  function startAgain() {
    setRows([]);
    setSent(null);
    setRequestError(null);
    setNotice(null);
  }

  const startLabel = running
    ? t("issuer.batch.running")
    : rows.length === 1 ? t("issuer.batch.startOne") : rows.length > 1 ? t("issuer.batch.start", { n: rows.length }) : t("issuer.batch.startNone");

  const full = rows.length >= BATCH_LIMIT;
  /** How many licences the text holds as it stands, so the count is seen before anything is added. */
  const found = useMemo(() => splitRecords(pasted).length, [pasted]);

  return (
    <Page>
      <PageHeader title={t("issuer.batch.title")} lead={t("issuer.batch.lead")} />

      <p className="sr-only" role="status" aria-live="polite">{announcement}</p>

      {sent ? (
        <div className="max-w-[60rem]">
          <SentForApproval action={sent} anotherLabel={t("issuer.proposal.anotherBatch")} onAnother={startAgain} />
        </div>
      ) : (
      <>
      <SectionCard title={t("issuer.batch.addTitle")} id="batch-add-title">
        <div className="flex max-w-[68ch] flex-col gap-4">
          <FormField id="batch-paste" label={t("issuer.batch.pasteLabel")} hint={t(hasSpecialty ? "issuer.batch.pasteHintSpecialty" : "issuer.batch.pasteHint")} error={notice ? t(notice, { limit: BATCH_LIMIT }) : undefined}>
            <Textarea
              id="batch-paste"
              className="hash min-h-32 leading-6"
              value={pasted}
              onChange={(e) => { setPasted(e.target.value); setNotice(null); }}
              placeholder={t(hasSpecialty ? "issuer.batch.pastePlaceholderSpecialty" : "issuer.batch.pastePlaceholder")}
              aria-describedby={describedBy("batch-paste", true, Boolean(notice))}
              aria-invalid={notice ? true : undefined}
              spellCheck={false}
              translate="no"
              readOnly={running}
            />
          </FormField>
          {found > 0 && <p className="text-sm text-ink-2" role="status">{found === 1 ? t("issuer.batch.foundOne") : t("issuer.batch.foundMany", { n: found })}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" className="max-sm:h-11" onClick={addPasted} disabled={running || !pasted.trim() || full}>{t("issuer.batch.addPasted")}</Button>
            <Button variant="ghost" className="max-sm:h-11" onClick={fillExample} disabled={running || full}>{t("issuer.batch.fillExample")}</Button>
            <Button variant="ghost" className="max-sm:h-11" onClick={() => append([{ draft: emptyDraft(issuer) }], false)} disabled={running || full}>{t("issuer.batch.addRow")}</Button>
          </div>
        </div>
      </SectionCard>

      <Section
        title={t("issuer.batch.rowsTitle")}
        id="batch-rows-title"
        lead={rows.length > 0 ? t("issuer.batch.rowsCount", { n: rows.length, limit: BATCH_LIMIT }) : undefined}
        aside={rows.length > 0 && !running && (
          <Button variant="ghost" size="sm" onClick={() => { setRows([]); setNotice(null); setRequestError(null); }}>
            {t("issuer.batch.clear")}
          </Button>
        )}
      >
        {requestError && <ErrorNotice key={`${requestError}-${announcement}`} title={t("issuer.batch.requestFailedTitle")} code={requestError} focusOnMount className="max-w-[68ch]" />}

        {rows.length === 0
          ? <Panel><p className="max-w-[68ch] text-ink-2">{t("issuer.batch.empty")}</p></Panel>
          : (
            <div className="flex flex-col gap-4">
              <Panel flush className="overflow-clip">
                <table className="block w-full border-separate border-spacing-0 xl:table xl:table-fixed">
                  <caption className="sr-only">{t("issuer.batch.rowsTitle")}</caption>
                  {hasSpecialty
                    ? (
                      // Nine columns in the same width: the fixed ones narrower, the holder takes the rest.
                      <colgroup className="hidden xl:table-column-group">
                        <col className="w-10" />
                        <col className="w-[7.5rem]" />
                        <col className="w-[8.5rem]" />
                        <col />
                        <col className="w-[11.5rem]" />
                        <col className="w-48" />
                        <col className="w-[8.5rem]" />
                        <col className="w-[8.5rem]" />
                        <col className="w-12" />
                      </colgroup>
                    )
                    : (
                      <colgroup className="hidden xl:table-column-group">
                        <col className="w-12" />
                        <col className="w-[10.5rem]" />
                        <col className="w-[9.5rem]" />
                        <col className="min-w-[16rem]" />
                        <col className="w-[12.5rem]" />
                        <col className="w-[9.5rem]" />
                        <col className="w-[9.5rem]" />
                        <col className="w-14" />
                      </colgroup>
                    )}
                  <thead className="hidden xl:table-header-group">
                    <tr>
                      <th scope="col" className={TH}>#</th>
                      <th scope="col" className={TH}>{t("issuer.batch.stateColumn")}</th>
                      <th scope="col" className={TH}>{t("common.field.licenceNumber")}</th>
                      <th scope="col" className={TH}>{t("common.field.holderName")}</th>
                      <th scope="col" className={TH}>{t("common.field.profession")}</th>
                      {hasSpecialty && <th scope="col" className={TH}>{t("common.field.specialty")}</th>}
                      <th scope="col" className={TH}>{t("common.field.validFrom")}</th>
                      <th scope="col" className={TH}>{t("common.field.validUntil")}</th>
                      <th scope="col" className={TH}><span className="sr-only">{t("issuer.batch.remove")}</span></th>
                    </tr>
                  </thead>
                  {rows.map((row, i) => {
                    const check = checks.get(row.key);
                    const errors = row.touched ? check?.errors ?? {} : {};
                    const canEdit = !running;
                    const status: RowStatus = check?.input ? "ready" : "invalid";
                    const id = (field: string) => `batch-${row.key}-${field}`;
                    const described = (field: DraftField) => (errors[field] ? id(`${field}-error`) : undefined);
                    const fieldErrors = FIELDS.filter((f) => errors[f]);
                    const rowVars = { ...vars, profession: row.unread?.profession ?? "", specialty: row.unread?.specialty ?? "" };
                    // The specialty select: for a specialist; or to take away a specialty pasted for anyone else.
                    const specialtyApplies = requiresSpecialty(row.draft.profession) || row.draft.specialty !== "";
                    const hasDetail = fieldErrors.length > 0;
                    // The row number is part of every field's name ("Licence number in row 2"); on screen the row header says it.
                    const label = (field: DraftField) => (
                      <label htmlFor={id(field)} className={CELL_LABEL}>
                        {t(`common.field.${field}`)}<span className="sr-only"> {t("issuer.batch.inRow", { n: i + 1 })}</span>
                      </label>
                    );
                    const dateType = (value: string) => (/^$|^\d{4}-\d{2}-\d{2}$/.test(value) ? "date" : "text");
                    const inputClass = "h-11 xl:h-10 xl:text-sm";
                    return (
                      <tbody
                        key={row.key}
                        className="block border-b border-line px-4 py-4 last:border-0 sm:px-6 xl:table-row-group xl:border-0 xl:p-0 xl:[&>tr:last-child>*]:border-b xl:last:[&>tr:last-child>*]:border-b-0"
                      >
                        <tr className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:table-row">
                          <th scope="row" className="col-span-2 flex items-center justify-between gap-3 text-left font-normal sm:col-span-4 xl:table-cell xl:py-2 xl:pl-4 xl:align-top">
                            <span className="text-base font-bold text-ink xl:inline-flex xl:h-10 xl:items-center xl:text-sm xl:text-ink-2">
                              <span className="xl:hidden">{t("issuer.batch.rowLabel", { n: i + 1 })}</span>
                              <span className="hidden xl:inline">{i + 1}</span>
                            </span>
                            <span className="xl:hidden"><RowStateLine status={status} /></span>
                          </th>
                          <td className={cn(TD, "hidden xl:table-cell")}>
                            <RowStateLine status={status} />
                          </td>
                          <>
                                <td className={TD}>
                                  {label("licenceNumber")}
                                  <Input id={id("licenceNumber")} className={cn(inputClass, "hash uppercase xl:px-2")} value={row.draft.licenceNumber} onChange={(e) => edit(row.key, "licenceNumber", e.target.value.toUpperCase())} aria-invalid={errors.licenceNumber ? true : undefined} aria-describedby={described("licenceNumber")} maxLength={10} spellCheck={false} translate="no" autoComplete="off" readOnly={!canEdit} />
                                </td>
                                <td className={cn(TD, "col-span-2 sm:col-span-3 xl:col-span-1")}>
                                  {label("holderName")}
                                  <Input id={id("holderName")} className={inputClass} value={row.draft.holderName} onChange={(e) => edit(row.key, "holderName", e.target.value)} aria-invalid={errors.holderName ? true : undefined} aria-describedby={described("holderName")} maxLength={80} autoComplete="off" readOnly={!canEdit} />
                                </td>
                                <td className={cn(TD, "col-span-2 sm:col-span-2 xl:col-span-1")}>
                                  {label("profession")}
                                  <ChoiceSelect id={id("profession")} value={row.draft.profession} onChange={(value) => edit(row.key, "profession", value)} options={professions} placeholder={t("issuer.form.professionPlaceholder")} invalid={Boolean(errors.profession)} describedBy={described("profession")} disabled={!canEdit} className={cn("max-xl:h-11", hasSpecialty && "xl:text-sm")} />
                                </td>
                                {hasSpecialty && (
                                  <td className={cn(TD, "col-span-2 sm:col-span-2 xl:col-span-1")}>
                                    {label("specialty")}
                                    {specialtyApplies
                                      ? (
                                        <ChoiceSelect
                                          id={id("specialty")}
                                          value={row.draft.specialty}
                                          onChange={(value) => edit(row.key, "specialty", value === NO_SPECIALTY ? "" : value)}
                                          options={requiresSpecialty(row.draft.profession) ? specialties : [{ value: NO_SPECIALTY, label: t("issuer.batch.noSpecialty") }, ...specialties]}
                                          placeholder={t("issuer.batch.choose")}
                                          invalid={Boolean(errors.specialty)}
                                          describedBy={described("specialty")}
                                          disabled={!canEdit}
                                          className="max-xl:h-11 xl:text-sm"
                                        />
                                      )
                                      : <span id={id("specialty")} className="flex h-11 items-center text-sm text-ink-2 xl:h-10">{t("issuer.batch.noSpecialtyShort")}</span>}
                                  </td>
                                )}
                                <td className={TD}>
                                  {label("validFrom")}
                                  <Input id={id("validFrom")} className={inputClass} type={dateType(row.draft.validFrom)} value={row.draft.validFrom} onChange={(e) => edit(row.key, "validFrom", e.target.value)} aria-invalid={errors.validFrom ? true : undefined} aria-describedby={described("validFrom")} readOnly={!canEdit} />
                                </td>
                                <td className={TD}>
                                  {label("validUntil")}
                                  <Input id={id("validUntil")} className={inputClass} type={dateType(row.draft.validUntil)} value={row.draft.validUntil} onChange={(e) => edit(row.key, "validUntil", e.target.value)} aria-invalid={errors.validUntil ? true : undefined} aria-describedby={described("validUntil")} readOnly={!canEdit} />
                                </td>
                                <td className={cn(TD, "col-span-2 flex justify-end sm:col-span-4 xl:table-cell xl:pr-4")}>
                                  {canEdit && (
                                    <Button variant="ghost" size="icon" className="max-xl:h-11 max-xl:w-auto max-xl:px-3" onClick={() => setRows(rows.filter((r) => r.key !== row.key))} aria-label={t("issuer.batch.removeRow", { n: i + 1 })}>
                                      <X strokeWidth={1.75} aria-hidden="true" />
                                      <span className="xl:hidden">{t("issuer.batch.remove")}</span>
                                    </Button>
                                  )}
                                </td>
                          </>
                        </tr>
                        {hasDetail && (
                          <tr className="block pt-3 xl:table-row xl:pt-0">
                            <td colSpan={hasSpecialty ? 9 : 8} className={cn("block xl:table-cell xl:pt-0 xl:pr-4 xl:pb-3", hasSpecialty ? "xl:pl-[10.5rem]" : "xl:pl-[14rem]")}>
                              {fieldErrors.length > 0 && (
                                <ul role="list" className="flex flex-col gap-1">
                                  {fieldErrors.map((f) => (
                                    <li key={f}><FieldError id={id(`${f}-error`)}>{t(`common.field.${f}`)}: {t(errors[f] as MessageKey, rowVars)}</FieldError></li>
                                  ))}
                                </ul>
                              )}
                            </td>
                          </tr>
                        )}
                      </tbody>
                    );
                  })}
                </table>
              </Panel>
            </div>
          )}

        {rows.length > 0 && (
          <div className="flex flex-col gap-2 max-sm:sticky max-sm:bottom-0 max-sm:z-20 max-sm:-mx-4 max-sm:border-t max-sm:border-line-strong max-sm:bg-surface max-sm:px-4 max-sm:py-3 sm:flex-row sm:items-center sm:gap-4">
            <Button size="lg" onClick={() => void start()} aria-busy={running || undefined} className="max-sm:w-full">
              {running && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
              {startLabel}
            </Button>
            {blocked > 0 && !running
              ? <p className="text-sm text-ink-2">{blocked === 1 ? t("issuer.batch.fixOne") : t("issuer.batch.fixMany", { n: blocked })}</p>
              : <p className="text-sm text-ink-2">{t("issuer.batch.sendNote")}</p>}
          </div>
        )}
      </Section>
      </>
      )}
    </Page>
  );
}

/** A row's state: the indicator and the word. */
function RowStateLine({ status }: { status: RowStatus }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-start gap-2 xl:py-2.5">
      <Indicator state={status === "ready" ? "pending" : "attention"} className="mt-0.5" />
      <span className={cn("text-sm font-bold", status === "invalid" ? "text-caution-ink" : "text-ink-2")}>
        {t(`issuer.batch.state.${status}`)}
      </span>
    </span>
  );
}
