/**
 * Two-factor enrolment, step one (stage `enrol`): the secret for the authenticator app, as a QR
 * code of the otpauth:// URI and as text. The same secret is offered until it is confirmed.
 */
import QRCode from "qrcode";
import type { TotpSetup } from "@/lib/api-types";
import { pendingTotpSecret } from "@/lib/server/auth/accounts";
import { otpauthUri } from "@/lib/server/auth/crypto";
import { officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { readSession } from "@/lib/server/auth/sessions";
import { denyForeignCaller, json } from "@/lib/server/http";

export async function POST(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  try {
    const session = await readSession(request);
    if (!session || session.stage !== "enrol") return officeError("unauthorised", 401);
    const a = session.account;
    const secret = await pendingTotpSecret(a);
    const uri = otpauthUri(`Licenca ${a.chamber.toUpperCase()}`, a.username, secret);
    const svg = await QRCode.toString(uri, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
    const setup: TotpSetup = { secret, uri, qrDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}` };
    return json(setup);
  } catch (err) {
    return officeErrorResponse(err);
  }
}
