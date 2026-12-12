/**
 * The measures of the Ethical Council on a licence: sealed records in the chamber's own Registry
 * (see src/lib/licence/measure.ts). Never public, and never shown to an officer.
 *
 * GET: the licence's measure records, verified on the chain and opened with the app's key, oldest
 * first (`measures.read`: registrars and the system actor). Fails closed: a record that is the
 * licence's but does not verify, or a Registry or chain that cannot be read, answers
 * `measures_unreadable` (503), never an empty list.
 *
 * POST: record a measure DIRECTLY: the system actor of scripts and tests only. People go through a
 * registrar's proposal and a second registrar's approval (/api/issuer/licences/{id}/proposals with
 * `kind: "measure"`). Streams the anchoring steps (of the certificates cancelled with it, then of
 * the measure), then one `done` or `error` line.
 */
import type { MeasureStreamLine } from "@/lib/standing-types";
import { measureInputSchema } from "@/lib/licence/measure";
import { isTarId } from "@/lib/registry/tar-id";
import { officeActor } from "@/lib/server/auth/guard";
import { measureAs, officeApiError, officeFailure, ownLicence } from "@/lib/server/auth/office";
import { body } from "@/lib/server/auth/respond";
import { errorResponse, json, ndjson } from "@/lib/server/http";
import { listMeasures } from "@/lib/server/measure-service";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "measures.read", { chamber: new URL(request.url).searchParams.get("issuer") });
  if (actor instanceof Response) return actor;
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  try {
    const licence = await ownLicence(actor, tarId);
    return json({ measures: await listMeasures(licence.id) });
  } catch (err) {
    return officeFailure(err);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "licences.direct", { chamber: new URL(request.url).searchParams.get("issuer"), action: "measure.record" });
  if (actor instanceof Response) return actor;
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  let input;
  try {
    input = measureInputSchema.parse(await body(request));
  } catch (err) {
    return errorResponse(err);
  }
  return ndjson<MeasureStreamLine>(
    async (send) => {
      const measure = await measureAs(actor, tarId, input, (step) => send({ type: "step", step }));
      send({ type: "done", measure });
    },
    (err) => ({ type: "error", ...officeApiError(err).body }),
  );
}
