import type { AnchorStreamLine } from "@/lib/api-types";
import { issueInputSchema } from "@/lib/licence/types";
import { officeActor, officeErrorResponse } from "@/lib/server/auth/guard";
import { issueAs } from "@/lib/server/auth/office";
import { body } from "@/lib/server/auth/respond";
import { errorResponse, json, ndjson, toApiError } from "@/lib/server/http";
import { ensureProfile, listLicences } from "@/lib/server/service";

/**
 * Every licence of the caller's chamber, latest version each. A staff member's chamber is their
 * account's (`?issuer=` naming another is refused); the system actor must name one.
 */
export async function GET(request: Request) {
  const actor = await officeActor(request, "licences.read", { chamber: new URL(request.url).searchParams.get("issuer") });
  if (actor instanceof Response) return actor;
  try {
    return json({ licences: await listLicences(actor.chamber) });
  } catch (err) {
    return officeErrorResponse(err);
  }
}

/**
 * Issue one licence DIRECTLY for the named chamber (`input.issuer`). Streams the anchoring steps,
 * then the result. The system actor only (`licences.issue`: seed script, integration tests): issuing
 * takes two people (owner's decision, 2026-11-27), so a person is refused 403 `forbidden` (audited
 * `licence.issue` denied) and proposes through POST /api/issuer/pending instead.
 */
export async function POST(request: Request) {
  // The body is read only once the caller is known (and capped): it names the system actor's chamber.
  const read: { raw?: Record<string, unknown> | null } = {};
  const actor = await officeActor(request, "licences.issue", {
    chamber: async () => {
      read.raw = await body(request);
      return typeof read.raw?.issuer === "string" ? read.raw.issuer : null;
    },
    action: "licence.issue",
  });
  if (actor instanceof Response) return actor;
  let input;
  try {
    input = issueInputSchema.parse(read.raw);
  } catch (err) {
    return errorResponse(err);
  }
  return ndjson<AnchorStreamLine>(
    async (send) => {
      await ensureProfile(input.issuer);
      const licence = await issueAs(actor, input, (step) => send({ type: "step", step }));
      send({ type: "done", licence });
    },
    (err) => ({ type: "error", ...toApiError(err).body }),
  );
}
