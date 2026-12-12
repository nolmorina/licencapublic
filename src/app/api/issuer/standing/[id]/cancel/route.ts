/**
 * Cancel a good-standing certificate of the caller's chamber (`standing.cancel`: one registrar, or
 * the system actor naming the chamber). Writes its final version, `stage: "cancelled"`, with a date
 * and no reason. A certificate that is not the chamber's answers `not_found`; one already cancelled,
 * `not_allowed_now`. Streams the anchoring steps, then one `done` or `error` line. Audited.
 */
import type { StandingCancelStreamLine } from "@/lib/standing-types";
import { isTarId } from "@/lib/registry/tar-id";
import { officeActor } from "@/lib/server/auth/guard";
import { cancelStandingAs, officeApiError } from "@/lib/server/auth/office";
import { json, ndjson } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "standing.cancel", { chamber: new URL(request.url).searchParams.get("issuer"), action: "standing.cancel" });
  if (actor instanceof Response) return actor;
  const certificateId = (await params).id;
  if (!isTarId(certificateId)) return json({ error: "not_found" }, 404);
  return ndjson<StandingCancelStreamLine>(
    async (send) => {
      const certificate = await cancelStandingAs(actor, certificateId, (step) => send({ type: "step", step }));
      send({ type: "done", certificate });
    },
    (err) => ({ type: "error", ...officeApiError(err).body }),
  );
}
