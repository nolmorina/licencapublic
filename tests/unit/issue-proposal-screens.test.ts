import { describe, expect, it } from "vitest";
import {
  explainedByFields, issueOutcome, numbersInOpenProposals, openIssueCount, problemFor, resultRows, rowFields, rowOutcome,
} from "@/components/issuer/issue-proposal-logic";
import type { PendingActionDto } from "@/lib/api-types";
import type { IssueInput } from "@/lib/licence/types";

const row = (n: string, name = "Arta Krasniqi"): IssueInput => ({
  issuer: "oik", licenceNumber: n, holderName: name, profession: "nurse", validFrom: "2026-11-27", validUntil: "2031-11-26",
});

function action(over: Partial<PendingActionDto>): PendingActionDto {
  return {
    id: "a", chamber: "oik", kind: "issue", licenceId: null, licenceNumber: null, input: { licences: [] }, state: "pending",
    proposedBy: { id: "p", username: "oik.officer", displayName: "Officer" }, proposedAt: "2026-11-27T10:00:00Z",
    expiresAt: "2026-12-04T10:00:00Z", decidedBy: null, decidedAt: null, result: null, ...over,
  };
}

describe("rowFields: a refusal's fields mapped to the proposal's rows", () => {
  it("groups licences.<i>.<field> by row and keeps each field once", () => {
    const { rows, general } = rowFields(["licences.0.licenceNumber", "licences.2.holderName", "licences.2.validUntil", "licences.2.holderName"]);
    expect([...rows.entries()]).toEqual([[0, ["licenceNumber"]], [2, ["holderName", "validUntil"]]]);
    expect(general).toEqual([]);
  });

  it("puts anything that names no row in general", () => {
    const { rows, general } = rowFields(["licences", "issuer", "licences.x.holderName"]);
    expect(rows.size).toBe(0);
    expect(general).toEqual(["licences", "issuer", "licences.x.holderName"]);
  });

  it("reads no fields as nothing", () => {
    expect(rowFields(undefined).rows.size).toBe(0);
  });
});

describe("problemFor: which message a refused field shows", () => {
  it("tells a number in the register from a number in another proposal", () => {
    expect(problemFor("duplicate_licence", "licenceNumber")).toBe("duplicate");
    expect(problemFor("pending_exists", "licenceNumber")).toBe("inProposal");
  });

  it("gives schema refusals of the number, profession, specialty and chamber their own message", () => {
    expect(problemFor("invalid_input", "licenceNumber")).toBe("schema");
    expect(problemFor("invalid_input", "specialty")).toBe("schema");
    expect(problemFor("invalid_input", "holderName")).toBe("fromServer");
  });

  it("says a refusal is explained by its fields only when they name a row", () => {
    expect(explainedByFields("pending_exists", ["licences.1.licenceNumber"])).toBe(true);
    expect(explainedByFields("invalid_input", ["licences"])).toBe(false);
    expect(explainedByFields("no_approver", undefined)).toBe(false);
    expect(explainedByFields("no_approver", ["licences.0.licenceNumber"])).toBe(false);
  });
});

describe("the result of an approved issue proposal", () => {
  it("names each row's outcome", () => {
    expect(rowOutcome({ id: "urn:tar:x" })).toBe("issued");
    expect(rowOutcome({ error: "duplicate_licence" })).toBe("failed");
    expect(rowOutcome({ error: "registry_unreachable", attempted: false })).toBe("notAttempted");
  });

  it("picks the title: all, partial or none", () => {
    expect(issueOutcome(1, 1)).toBe("all");
    expect(issueOutcome(5, 5)).toBe("all");
    expect(issueOutcome(2, 5)).toBe("partial");
    expect(issueOutcome(0, 5)).toBe("none");
    expect(issueOutcome(0, 0)).toBe("none");
  });

  it("prefers the recorded result, then the stream, and counts a row never reached as not attempted", () => {
    const licences = [row("OIK-000001"), row("OIK-000002"), row("OIK-000003")];
    const recorded = [{ index: 0, licenceNumber: "OIK-000001", id: "urn:tar:a", version: 1 }];
    const streamed = new Map([[0, { id: "urn:tar:ignored" }], [1, { error: "duplicate_licence" as const }]]);
    expect(resultRows(licences, recorded, streamed)).toEqual([
      { index: 0, licenceNumber: "OIK-000001", id: "urn:tar:a", version: 1 },
      { index: 1, licenceNumber: "OIK-000002", error: "duplicate_licence" },
      { index: 2, licenceNumber: "OIK-000003", attempted: false },
    ]);
  });
});

describe("open issue proposals", () => {
  const open = action({ id: "1", input: { licences: [row("OIK-000010"), row("OIK-000011")] } });
  const executing = action({ id: "2", state: "executing", input: { licences: [row("OIK-000012")] } });
  const closed = action({ id: "3", state: "approved", input: { licences: [row("OIK-000013")] } });
  const other = action({ id: "4", kind: "revoke", licenceId: "urn:tar:x", licenceNumber: "OIK-000099", input: { reason: "administrative" } });

  it("collects the numbers held by open proposals only", () => {
    expect([...numbersInOpenProposals([open, executing, closed, other])].sort()).toEqual(["OIK-000010", "OIK-000011", "OIK-000012"]);
  });

  it("counts open issue proposals, not other kinds or closed ones", () => {
    expect(openIssueCount([open, executing, closed, other])).toBe(2);
  });
});
