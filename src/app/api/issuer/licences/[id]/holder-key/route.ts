import type { HolderKeyStreamLine } from "@/lib/holder-key-types";
import { holderKeyInputSchema, publicKeyBytes } from "@/lib/licence/holder-key";
import { isTarId } from "@/lib/registry/tar-id";
import { officeActor } from "@/lib/server/auth/guard";
import { holderKeyAs } from "@/lib/server/auth/office";
import { body } from "@/lib/server/auth/respond";
import { NoHolderKeyError } from "@/lib/server/holder-key-service";
import { errorResponse, json, ndjson, toApiError } from "@/lib/server/http";

/**
 * Register the public key of a new holder letter (`{ publicKey }`), replacing the registered one,
 * or cancel it (`{ publicKey: null }`). The browser made the key pair and keeps the private half;
 * only the public key arrives here. Written as the licence's Chamber's holder key record (a TAR in
 * its own Registry): the first time a new record, after that a new version of it.
 *
 * Officers and registrars of the licence's own Chamber (the chamber comes from the session; a
 * licence of the other Chamber answers as not found). Every attempt is written to the audit log.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "holder.letter", { chamber: new URL(request.url).searchParams.get("issuer"), action: "holder.letter" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return json({ error: "forbidden" }, 403); // a letter is handed over by a person
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  let publicKey: string | null;
  try {
    const raw = await body(request);
    publicKey = holderKeyInputSchema.parse(raw).publicKey;
    if (publicKey !== null && !(await onCurve(publicKey))) return json({ error: "invalid_input", fields: ["publicKey"] }, 400);
  } catch (err) {
    return errorResponse(err);
  }
  return ndjson<HolderKeyStreamLine>(
    async (send) => {
      const key = await holderKeyAs(actor, tarId, publicKey, (step) => send({ type: "step", step }));
      send({ type: "done", key });
    },
    (err) => (err instanceof NoHolderKeyError ? { type: "error", error: "not_found" } : { type: "error", ...toApiError(err).body }),
  );
}

/** True when the 65 bytes are a point on P-256 (WebCrypto refuses anything else). */
async function onCurve(publicKey: string): Promise<boolean> {
  const bytes = publicKeyBytes(publicKey);
  if (!bytes) return false;
  try {
    await crypto.subtle.importKey("raw", bytes as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return true;
  } catch {
    return false;
  }
}
