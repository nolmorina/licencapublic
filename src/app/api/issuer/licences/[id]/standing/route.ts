/**
 * Good-standing certificates of a licence (see src/lib/licence/standing.ts).
 *
 * GET: the licence's certificates, verified on the chain: id, stage, version and order only
 * (`licences.read`). Their recipient and date are encrypted with a key only the link holds; the
 * server cannot read them.
 *
 * POST `{ recipient }`: issue one (`standing.issue`: officers, registrars, the system actor). Inside
 * the chamber's write unit: the licence verifies as valid today, else `not_in_good_standing`;
 * measures that cannot be read in full: `measures_unreadable`. The certificate STATES every measure
 * in force (imposed); while one is, only a caller whose role may read measures (registrar, system)
 * may issue it, else `registrar_required` (409; decided from the role, never from the body). Streams
 * the anchoring steps, then `done` with the certificate, its KEY, its link's path and the measures
 * it states: shown once, kept nowhere.
 */
import type { StandingIssueStreamLine } from "@/lib/standing-types";
import { standingInputSchema } from "@/lib/licence/standing";
import { isTarId } from "@/lib/registry/tar-id";
import { officeActor } from "@/lib/server/auth/guard";
import { issueStandingAs, officeApiError, officeFailure, ownLicence } from "@/lib/server/auth/office";
import { body } from "@/lib/server/auth/respond";
import { errorResponse, json, ndjson } from "@/lib/server/http";
import { listStanding } from "@/lib/server/standing-service";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "licences.read", { chamber: new URL(request.url).searchParams.get("issuer") });
  if (actor instanceof Response) return actor;
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  try {
    const licence = await ownLicence(actor, tarId);
    return json({ certificates: await listStanding(licence.id) });
  } catch (err) {
    return officeFailure(err);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "standing.issue", { chamber: new URL(request.url).searchParams.get("issuer"), action: "standing.issue" });
  if (actor instanceof Response) return actor;
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  let input;
  try {
    input = standingInputSchema.parse(await body(request));
  } catch (err) {
    return errorResponse(err);
  }
  return ndjson<StandingIssueStreamLine>(
    async (send) => {
      const certificate = await issueStandingAs(actor, tarId, input.recipient, (step) => send({ type: "step", step }));
      send({ type: "done", certificate });
    },
    (err) => ({ type: "error", ...officeApiError(err).body }),
  );
}
