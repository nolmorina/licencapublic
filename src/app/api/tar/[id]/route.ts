/**
 * Public read of a TAR's latest version, passed through unchanged from whichever issuer's Registry
 * holds it. A record whose Chamber withdrew it from public view (a verified notice exists) is never
 * served: the answer is 410 with the notice's id, date and category only. A measure record
 * (`@type` "LicenceMeasure") is answered 404 `not_found`, like a TAR that does not exist.
 */
import type { TarVersionDto, WithdrawnBody } from "@/lib/api-types";
import { isMeasureRecord } from "@/lib/licence/measure";
import { isTarId } from "@/lib/registry/tar-id";
import { limitPublic } from "@/lib/server/auth/limits";
import { errorResponse, json } from "@/lib/server/http";
import { findWithdrawal, readAnyTar, withdrawalSummary } from "@/lib/server/service";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // Per-client courtesy limit (429 rate_limited, Retry-After): the browser reads it as a source it could not read.
  const limited = limitPublic(request, "reads");
  if (limited) return limited;
  const { id } = await params;
  const tarId = id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  try {
    const withdrawn = await findWithdrawal(tarId);
    if (withdrawn) return json({ error: "withdrawn", withdrawn: withdrawalSummary(withdrawn) } satisfies WithdrawnBody, 410);
    const tar = await readAnyTar(tarId);
    // A chamber's sealed measure record is never served, not even as ciphertext: it does not exist here.
    if (isMeasureRecord(tar.data)) return json({ error: "not_found" }, 404);
    const body: TarVersionDto = { id: tar.id, version: tar.version, data: tar.data, checksum: tar.checksum };
    return json(body);
  } catch (err) {
    return errorResponse(err);
  }
}
