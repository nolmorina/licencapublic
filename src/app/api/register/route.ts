/**
 * Public register lookup: a licence number of either chamber ("OIK-…" nurses, "OMK-…" doctors)
 * in, the TAR id out. The caller then verifies that id
 * like any other; this route makes no statement about authenticity.
 *
 * A number whose record the Chamber withdrew from public view still finds it until its stored
 * copies are erased; the answer then says so (`withdrawn`), and the id leads to a check that
 * answers "withdrawn" and shows nothing. After erasure the number is gone: "no licence".
 */
import { licenceNumberSchema } from "@/lib/licence/types";
import { limitPublic } from "@/lib/server/auth/limits";
import { errorResponse, json } from "@/lib/server/http";
import { findByLicenceNumber } from "@/lib/server/service";

export async function GET(request: Request) {
  // Per-client courtesy limit (429 rate_limited, Retry-After); the browser shows it as "try again", never "no licence".
  const limited = limitPublic(request, "reads");
  if (limited) return limited;
  const number = new URL(request.url).searchParams.get("number")?.trim().toUpperCase() ?? "";
  if (!licenceNumberSchema.safeParse(number).success) return json({ error: "invalid_input", fields: ["number"] }, 400);
  try {
    const found = await findByLicenceNumber(number);
    if (!found) return json({ error: "not_found" }, 404);
    return json(found.withdrawal ? { id: found.id, withdrawn: found.withdrawal } : { id: found.id });
  } catch (err) {
    return errorResponse(err);
  }
}
