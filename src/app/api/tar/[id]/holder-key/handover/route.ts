/**
 * Public: the holder's phone takes over the licence's key from the letter (single-use letter). The
 * only public route that writes to a Registry, so it is tight: a small body of a strict shape, a
 * courtesy limit per client, then `handOverThroughGate`: the signature must be the licence's current
 * letter key's before the attempt counts against the licence's limit or reaches the Chamber's
 * serialised write unit, where everything is checked against the chain again. Someone without the
 * letter can therefore neither use up the holder's attempts nor queue work in front of the Chamber.
 * No CORS headers: only the app (not a web page on another site) has a reason to call it, and a
 * browser on another origin cannot read the answer.
 *
 * Answers: 200 `{ key }` when the phone's key is anchored; 400 `invalid_input` (413 when the body is
 * over 1 KB); 429 `rate_limited`
 * (with Retry-After); 403 `handover_refused` for ANY reason about the key, the letter, the signature
 * or a licence that has no letter (never which); 409 `withdrawn`; 404 `not_found` for an id that is
 * not a TAR id (or a licence that vanished between gate and unit); the usual Registry and chain codes.
 */
import type { HandoverAnswer } from "@/lib/holder-key-types";
import { handoverInputSchema } from "@/lib/licence/holder-key";
import { isTarId } from "@/lib/registry/tar-id";
import { HandoverRateLimitedError, HandoverRefusedError, handOverThroughGate } from "@/lib/server/holder-key-service";
import { auditQuietly } from "@/lib/server/auth/audit";
import { BodyTooLargeError, json, readBodyText, toApiError } from "@/lib/server/http";
import { readLicence } from "@/lib/server/service";

const MAX_BODY = 1024;

/**
 * The client's address as the server sees it (the first forwarded hop when behind a proxy). The
 * header is caller-controlled unless a proxy overwrites it: it keys a courtesy limit only.
 */
function clientOf(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (forwarded || request.headers.get("x-real-ip") || "unknown").slice(0, 64);
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isTarId(id)) return json({ error: "not_found" } satisfies HandoverAnswer, 404);
  let input;
  try {
    // Read as a stream and stopped at the cap, with or without Content-Length.
    const parsed = handoverInputSchema.safeParse(JSON.parse(await readBodyText(request, MAX_BODY)));
    if (!parsed.success) return json({ error: "invalid_input" } satisfies HandoverAnswer, 400);
    input = parsed.data;
  } catch (err) {
    return json({ error: "invalid_input" } satisfies HandoverAnswer, err instanceof BodyTooLargeError ? 413 : 400);
  }
  try {
    // Courtesy limit per client, then the letter-signature gate (a wrong signature stops there and
    // counts against nothing of the holder's), then the per-licence limit, then the write unit.
    const key = await handOverThroughGate(id, input, clientOf(request));
    // No account: the holder is nobody the office knows. The chamber's log still shows that the letter was used.
    const licenceNumber = await readLicence(key.licence).then((l) => l.data.licenceNumber, () => null);
    await auditQuietly({ accountId: null, username: null, chamber: key.issuer }, { action: "holder.handover", outcome: "success", licenceId: key.licence, licenceNumber, details: { version: key.version } });
    return json({ key } satisfies HandoverAnswer);
  } catch (err) {
    if (err instanceof HandoverRateLimitedError)
      return Response.json({ error: "rate_limited" } satisfies HandoverAnswer, { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(err.retryAfter) } });
    if (err instanceof HandoverRefusedError) {
      console.warn(`[handover] refused: ${err.why}`); // the reason stays in the server log
      return json({ error: "handover_refused" } satisfies HandoverAnswer, 403);
    }
    const { status, body } = toApiError(err);
    return json({ error: body.error } satisfies HandoverAnswer, status);
  }
}
