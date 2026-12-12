/** The audit log of the caller's chamber, newest first, 50 a page (`?page=1`). Admins only. */
import { auditLog } from "@/lib/server/auth/audit";
import { officeActor, officeErrorResponse } from "@/lib/server/auth/guard";
import { json } from "@/lib/server/http";

export async function GET(request: Request) {
  const actor = await officeActor(request, "audit.read");
  if (actor instanceof Response) return actor;
  const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
  try {
    return json(await auditLog(actor.chamber, Number.isSafeInteger(page) && page > 0 && page < 1_000_000 ? page : 1));
  } catch (err) {
    return officeErrorResponse(err);
  }
}
