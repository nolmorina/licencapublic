/**
 * One record as the office sees it: the licence (while its stored copy is readable), whether the
 * Chamber withdrew it from public view, and whether its stored copies have been erased. Only a
 * record of the caller's own chamber; another chamber's is "not found".
 */
import { isTarId } from "@/lib/registry/tar-id";
import { officeActor, officeErrorResponse } from "@/lib/server/auth/guard";
import { json } from "@/lib/server/http";
import { officeRecord } from "@/lib/server/service";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "licences.read", { chamber: new URL(request.url).searchParams.get("issuer") });
  if (actor instanceof Response) return actor;
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  try {
    const record = await officeRecord(tarId);
    if (record.issuer !== actor.chamber) return json({ error: "not_found" }, 404);
    return json({ record });
  } catch (err) {
    return officeErrorResponse(err);
  }
}
