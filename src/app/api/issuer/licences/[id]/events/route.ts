import type { AnchorStreamLine } from "@/lib/api-types";
import { eventInputSchema } from "@/lib/licence/types";
import { isTarId } from "@/lib/registry/tar-id";
import { can, eventPermission } from "@/lib/server/auth/roles";
import { deny, officeActor } from "@/lib/server/auth/guard";
import { recordEventAs } from "@/lib/server/auth/office";
import { body } from "@/lib/server/auth/respond";
import { errorResponse, json, ndjson, toApiError } from "@/lib/server/http";

/**
 * Record a renewal or reinstatement (officer, registrar), a suspension (registrar), or a revocation
 * or correction (the system actor only: people revoke and correct through a proposal and a second
 * person's approval, /api/issuer/licences/{id}/proposals). A new TAR version of a licence of the
 * caller's chamber.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, null, { chamber: new URL(request.url).searchParams.get("issuer") });
  if (actor instanceof Response) return actor;
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  let input;
  try {
    input = eventInputSchema.parse(await body(request));
  } catch (err) {
    return errorResponse(err);
  }
  if (!can(actor.role, eventPermission(input.type))) return deny(request, actor, `licence.${input.type}`, { event: input.type });
  return ndjson<AnchorStreamLine>(
    async (send) => {
      const licence = await recordEventAs(actor, tarId, input, (step) => send({ type: "step", step }));
      send({ type: "done", licence });
    },
    (err) => ({ type: "error", ...toApiError(err).body }),
  );
}
