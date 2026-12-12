/**
 * Public: the withdrawal notice this app holds for a record, or `{ notice: null }`. The notice is
 * passed as stored (it holds no personal data); the caller verifies it against the chain itself
 * (`verifyWithdrawalNotice`), so this route cannot hide a licence by inventing one.
 */
import type { WithdrawalNoticeDto } from "@/lib/api-types";
import { isTarId } from "@/lib/registry/tar-id";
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
    const w = await findWithdrawal(id);
    const body: WithdrawalNoticeDto = {
      notice: w ? { id: w.notice.id, version: w.notice.version, data: w.notice.data, checksum: w.notice.checksum } : null,
    };
    return json(body);
  } catch (err) {
    return errorResponse(err);
  }
}
