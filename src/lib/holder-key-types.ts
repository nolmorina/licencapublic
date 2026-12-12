/** Shapes of the holder key endpoints, between the server routes and the browser (and the iOS app). */
import type { ApiErrorBody } from "./api-types";
import type { HolderKeyPayload } from "./licence/holder-key";
import type { IssuerId } from "./licence/types";
import type { AnchorStep } from "./server/service";

/**
 * `GET /api/tar/<licence id>/holder-key`: the key record this app holds for a licence, as stored,
 * or `{ record: null }`. The caller verifies it on the chain itself (`verifyHolderKey`).
 */
export interface HolderKeyRecordDto {
  record: { id: string; version: number; data: unknown; checksum: string } | null;
}

/** The key record as written, reported when the office's write is confirmed on-chain. */
export interface AnchoredHolderKey {
  /** The key record's TAR id. */
  id: string;
  version: number;
  issuer: IssuerId;
  /** The licence's TAR id. */
  licence: string;
  data: HolderKeyPayload;
  checksum: string;
  contract: string;
}

/** `POST /api/issuer/licences/<id>/holder-key?issuer=<oik|omk>`, body `{ publicKey }`: a stream of JSON lines. */
export type HolderKeyStreamLine =
  | { type: "step"; step: AnchorStep }
  | { type: "done"; key: AnchoredHolderKey }
  | ({ type: "error" } & ApiErrorBody);

/** Codes of the public key handover, beyond the API's own. */
export type HandoverErrorCode = ApiErrorBody["error"] | "rate_limited" | "handover_refused";

/** `POST /api/tar/<licence id>/holder-key/handover`, body `{ version, publicKey, signature }`. */
export type HandoverAnswer = { key: AnchoredHolderKey; error?: never } | { error: HandoverErrorCode; key?: never };
