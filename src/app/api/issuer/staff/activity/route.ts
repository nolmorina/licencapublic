/**
 * The chamber's successful account changes of the last 7 days, newest first, at most 100
 * (administrators see each other's work): proposals, approvals, rejections, cancellations,
 * expiries and disablings, the staff script's included.
 */
import { staffActivity } from "@/lib/server/auth/audit";
import { officeActor, officeErrorResponse } from "@/lib/server/auth/guard";
import { json } from "@/lib/server/http";

export async function GET(request: Request) {
  const actor = await officeActor(request, "staff.manage");
  if (actor instanceof Response) return actor;
  try {
    return json({ entries: await staffActivity(actor.chamber) });
  } catch (err) {
    return officeErrorResponse(err);
  }
}
