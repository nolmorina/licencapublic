import type { WithdrawStreamLine } from "@/lib/api-types";
import { withdrawalInputSchema } from "@/lib/licence/withdrawal";
import { isTarId } from "@/lib/registry/tar-id";
import { officeActor } from "@/lib/server/auth/guard";
import { withdrawAs } from "@/lib/server/auth/office";
import { body } from "@/lib/server/auth/respond";
import { errorResponse, json, ndjson, toApiError } from "@/lib/server/http";

/**
 * Withdraw a licence from public view DIRECTLY: the system actor of scripts and tests only. People
 * withdraw through a proposal and a second registrar's approval (/api/issuer/licences/{id}/proposals).
 * A withdrawal notice is registered as a new TAR in the chamber's own Registry. Final; one per licence.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "licences.direct", { chamber: new URL(request.url).searchParams.get("issuer"), action: "licence.withdraw" });
  if (actor instanceof Response) return actor;
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  let input;
  try {
    input = withdrawalInputSchema.parse(await body(request));
  } catch (err) {
    return errorResponse(err);
  }
  return ndjson<WithdrawStreamLine>(
    async (send) => {
      const notice = await withdrawAs(actor, tarId, input.category, (step) => send({ type: "step", step }));
      send({ type: "done", notice });
    },
    (err) => ({ type: "error", ...toApiError(err).body }),
  );
}
