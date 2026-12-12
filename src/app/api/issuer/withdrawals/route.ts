/** The withdrawal notices of the caller's chamber, each verified on-chain, with the erasure state of its licence. */
import { officeActor, officeErrorResponse } from "@/lib/server/auth/guard";
import { json } from "@/lib/server/http";
import { listWithdrawals } from "@/lib/server/service";

export async function GET(request: Request) {
  const actor = await officeActor(request, "licences.read", { chamber: new URL(request.url).searchParams.get("issuer") });
  if (actor instanceof Response) return actor;
  try {
    return json({ withdrawals: await listWithdrawals(actor.chamber) });
  } catch (err) {
    return officeErrorResponse(err);
  }
}
