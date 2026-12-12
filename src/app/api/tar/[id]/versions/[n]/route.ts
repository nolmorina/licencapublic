/**
 * Public read of one version of a TAR, passed through unchanged from whichever issuer's Registry
 * holds it. Like the latest version, no version of a withdrawn record is served (410).
 */
import type { TarVersionDto, WithdrawnBody } from "@/lib/api-types";
import { isMeasureRecord } from "@/lib/licence/measure";
import { isTarId } from "@/lib/registry/tar-id";
import { limitPublic } from "@/lib/server/auth/limits";
import { errorResponse, json } from "@/lib/server/http";
import { findWithdrawal, readAnyTarVersion, withdrawalSummary } from "@/lib/server/service";

export async function GET(request: Request, { params }: { params: Promise<{ id: string; n: string }> }) {
  // Per-client courtesy limit (429 rate_limited, Retry-After): the browser reads it as a source it could not read.
  const limited = limitPublic(request, "reads");
  if (limited) return limited;
  const { id, n } = await params;
  const tarId = id;
  const version = Number(n);
  if (!isTarId(tarId) || !Number.isInteger(version) || version < 1 || version > 100_000) return json({ error: "not_found" }, 404);
  try {
    const withdrawn = await findWithdrawal(tarId);
    if (withdrawn) return json({ error: "withdrawn", withdrawn: withdrawalSummary(withdrawn) } satisfies WithdrawnBody, 410);
    const tar = await readAnyTarVersion(tarId, version);
    // A chamber's sealed measure record is never served, not even as ciphertext: it does not exist here.
    if (isMeasureRecord(tar.data)) return json({ error: "not_found" }, 404);
    const body: TarVersionDto = { id: tar.id, version: tar.version, data: tar.data, checksum: tar.checksum };
    return json(body);
  } catch (err) {
    return errorResponse(err);
  }
}
