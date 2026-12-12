/**
 * Public: the holder key record this app holds for a licence, or `{ record: null }`. Passed as
 * stored (it holds no personal data: a licence id, a public key, a day); the caller verifies it
 * against the chain itself (`verifyHolderKey`), so this route can neither invent a key nor make an
 * old one current. Both Chambers' Registries are covered: the licence's contract says whose to ask.
 * A withdrawn licence has no key to show.
 */
import type { HolderKeyRecordDto } from "@/lib/holder-key-types";
import { isTarId } from "@/lib/registry/tar-id";
import { findHolderKey } from "@/lib/server/holder-key-service";
import { limitPublic } from "@/lib/server/auth/limits";
import { errorResponse, json } from "@/lib/server/http";
import { findWithdrawal } from "@/lib/server/service";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // Per-client courtesy limit (429 rate_limited, Retry-After): the browser reads it as a source it could not read.
  const limited = limitPublic(request, "reads");
  if (limited) return limited;
  const { id } = await params;
  if (!isTarId(id)) return json({ error: "not_found" }, 404);
  try {
    if (await findWithdrawal(id)) return json({ record: null } satisfies HolderKeyRecordDto);
    const k = await findHolderKey(id);
    const body: HolderKeyRecordDto = {
      record: k ? { id: k.record.id, version: k.record.version, data: k.record.data, checksum: k.record.checksum } : null,
    };
    return json(body);
  } catch (err) {
    return errorResponse(err);
  }
}
