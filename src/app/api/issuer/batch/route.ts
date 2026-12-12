/**
 * Batch issuance. A Registry does not support parallel registrations, so the rows are issued
 * strictly one after another, each awaited, and the stream reports each row as it goes. Every row
 * must name the caller's chamber (a staff member's own; the system actor's is the rows' one).
 * A failed row does not stop the rows after it, except when the Registry or chain is down.
 *
 * DIRECT issuance: the system actor only (`licences.issue`). Issuing takes two people (owner's
 * decision, 2026-11-27): a person is refused 403 `forbidden` (audited `licence.batch` denied) and
 * proposes the same rows through POST /api/issuer/pending (`{ kind: "issue", licences: rows }`).
 */
import { z } from "zod";
import { BATCH_LIMIT, type BatchStreamLine } from "@/lib/api-types";
import { issueInputSchema } from "@/lib/licence/types";
import { auditQuietly } from "@/lib/server/auth/audit";
import { auditActor, officeActor, officeError } from "@/lib/server/auth/guard";
import { issueAs } from "@/lib/server/auth/office";
import { BATCH_BODY_MAX, body } from "@/lib/server/auth/respond";
import { errorResponse, ndjson, toApiError } from "@/lib/server/http";

const batchSchema = z.strictObject({ rows: z.array(z.unknown()).min(1).max(BATCH_LIMIT) });
const FATAL = new Set(["registry_unreachable", "deployment_failed", "chain_unreachable"]);

const issuerOf = (row: unknown) => (row && typeof row === "object" && typeof (row as { issuer?: unknown }).issuer === "string" ? (row as { issuer: string }).issuer : null);

export async function POST(request: Request) {
  // The body is read only once the caller is known (and capped): its first row names the system actor's chamber.
  const read: { raw?: Record<string, unknown> | null } = {};
  const actor = await officeActor(request, "licences.issue", {
    chamber: async () => {
      read.raw = await body(request, BATCH_BODY_MAX);
      return Array.isArray(read.raw?.rows) ? issuerOf(read.raw.rows[0]) : null;
    },
    action: "licence.batch",
  });
  if (actor instanceof Response) return actor;
  let rows: unknown[];
  try {
    rows = batchSchema.parse(read.raw).rows;
  } catch (err) {
    return errorResponse(err);
  }
  // One chamber per batch: the caller's.
  if (rows.some((row) => issuerOf(row) !== null && issuerOf(row) !== actor.chamber)) return officeError("forbidden", 403);
  let issued = 0;
  let failed = 0;
  let index = 0;
  return ndjson<BatchStreamLine>(
    async (send) => {
      for (index = 0; index < rows.length; index += 1) {
        send({ type: "started", index });
        try {
          const input = issueInputSchema.parse(rows[index]);
          const i = index;
          const licence = await issueAs(actor, input, (step) => send({ type: "step", index: i, step }));
          send({ type: "done", index, licence });
          issued += 1;
        } catch (err) {
          const { body: e } = toApiError(err);
          send({ type: "error", index, ...e });
          failed += 1;
          if (FATAL.has(e.error)) {
            failed += rows.length - index - 1;
            break;
          }
        }
      }
      await auditQuietly(auditActor(actor), { action: "licence.batch", outcome: failed === 0 ? "success" : "failure", details: { rows: rows.length, issued, failed } });
      send({ type: "finished", issued, failed });
    },
    (err) => ({ type: "error", index, ...toApiError(err).body }),
  );
}
