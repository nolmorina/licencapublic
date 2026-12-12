/**
 * Pure helpers of the screens that propose new licences and approve them (the two-person rule for
 * issuing, decided 2026-11-27): which row and field a refusal names, what became of each row of an
 * approved proposal, and which title the result gets. No React, so they are unit-tested.
 */
import type { IssueResultRow, OfficeErrorCode, PendingActionDto } from "@/lib/api-types";
import type { IssueInput } from "@/lib/licence/types";

/**
 * The server names a refused row's field as "licences.<i>.<field>" (a proposal's rows are
 * `licences`). Returns, per row index, the fields named; anything else ("licences" alone, a field of
 * no row) is in `general`.
 */
export function rowFields(fields: readonly string[] | undefined): { rows: Map<number, string[]>; general: string[] } {
  const rows = new Map<number, string[]>();
  const general: string[] = [];
  for (const f of fields ?? []) {
    const m = /^licences\.(\d+)\.([A-Za-z]+)$/.exec(f);
    if (!m) {
      general.push(f);
      continue;
    }
    const index = Number(m[1]);
    const list = rows.get(index) ?? [];
    if (!list.includes(m[2])) list.push(m[2]);
    rows.set(index, list);
  }
  return { rows, general };
}

/**
 * The message key a refusal puts on a field of a proposed row. A number already in the register (or
 * retired) and a number already in another proposal waiting for approval read differently; a field
 * the schema refused gets the form's own message for it (`schema`), anything else the general one.
 */
export type RowProblem = "duplicate" | "inProposal" | "schema" | "fromServer";
export function problemFor(code: OfficeErrorCode, field: string): RowProblem {
  if (field === "licenceNumber" && code === "duplicate_licence") return "duplicate";
  if (field === "licenceNumber" && code === "pending_exists") return "inProposal";
  if (code === "invalid_input" && (field === "issuer" || field === "licenceNumber" || field === "profession" || field === "specialty")) return "schema";
  return "fromServer";
}

/** Codes a proposal's refusal explains through its fields alone, with no sentence of its own. */
export function explainedByFields(code: OfficeErrorCode, fields: readonly string[] | undefined): boolean {
  return (code === "duplicate_licence" || code === "pending_exists" || code === "invalid_input") && rowFields(fields).rows.size > 0;
}

export type RowOutcome = "issued" | "failed" | "notAttempted";

export function rowOutcome(row: Pick<IssueResultRow, "id" | "error" | "attempted">): RowOutcome {
  if (row.id) return "issued";
  if (row.attempted === false) return "notAttempted";
  return "failed";
}

/** The result title: every licence issued, some, or none. */
export type IssueOutcome = "all" | "partial" | "none";
export function issueOutcome(issued: number, total: number): IssueOutcome {
  if (total > 0 && issued >= total) return "all";
  if (issued > 0) return "partial";
  return "none";
}

/**
 * What became of each proposed row, in the proposal's order. From the recorded action's
 * `result.licences` when there is one; otherwise from what the approval stream said (`streamed`),
 * and a row the stream never reached counts as not attempted.
 */
export function resultRows(
  licences: readonly IssueInput[],
  recorded: readonly IssueResultRow[] | undefined,
  streamed: ReadonlyMap<number, { id?: string; error?: OfficeErrorCode }> = new Map(),
): IssueResultRow[] {
  return licences.map((l, index) => {
    const fromAction = recorded?.find((r) => r.index === index);
    if (fromAction) return fromAction;
    const s = streamed.get(index);
    if (s?.id) return { index, licenceNumber: l.licenceNumber, id: s.id, version: 1 };
    if (s?.error) return { index, licenceNumber: l.licenceNumber, error: s.error };
    return { index, licenceNumber: l.licenceNumber, attempted: false };
  });
}

/** The licence numbers held by the chamber's open issue proposals (a number may be in one at most). */
export function numbersInOpenProposals(actions: readonly PendingActionDto[]): Set<string> {
  const numbers = new Set<string>();
  for (const a of actions) {
    if (a.kind !== "issue" || (a.state !== "pending" && a.state !== "executing")) continue;
    for (const l of a.input.licences ?? []) numbers.add(l.licenceNumber);
  }
  return numbers;
}

/** How many open issue proposals the chamber has. */
export const openIssueCount = (actions: readonly PendingActionDto[]) =>
  actions.filter((a) => a.kind === "issue" && (a.state === "pending" || a.state === "executing")).length;
