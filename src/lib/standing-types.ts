/**
 * Shapes of the measure and good-standing endpoints, between the server routes and the browser.
 * Pattern: ./holder-key-types. Screens import from here, from ./licence/standing (verification,
 * links), ./licence/standing-recipients (the list) and ./licence/measure (categories, stages).
 */
import type { OfficeErrorBody } from "./api-types";
import type { IssuerId } from "./licence/profile";
import type { MeasureAction, MeasureCategory, MeasureClosing, MeasureStage } from "./licence/measure";
import type { StandingStage, StatedMeasure } from "./licence/standing";
import type { AnchorStep } from "./server/service";

export type { MeasureAction, MeasureCategory, MeasureClosing, MeasureStage, StandingStage, StatedMeasure };
export type { StandingResult, StandingVerdict, StandingReason } from "./licence/standing";
export { MAX_STATED_MEASURES, STANDING_VERDICTS, standingLink, parseStandingLink, standingPath } from "./licence/standing";
export { MEASURE_ACTIONS, MEASURE_CATEGORIES, MEASURE_CLOSINGS, MEASURE_STAGES } from "./licence/measure";
export { RECIPIENTS, recipientById, recipientAccepts, type Recipient } from "./licence/standing-recipients";

// --- Measures (registrars and the system actor only) ----------------------------------------------

/**
 * One measure record as the office sees it (`GET /api/issuer/licences/<id>/measures`, permission
 * `measures.read`: registrars). Decrypted by the server; never sent to an officer, never public.
 */
export interface MeasureDto {
  /** The measure record's TAR id. */
  id: string;
  /** Its current version (each change of stage is one). */
  version: number;
  /** The licence's TAR id, as the record names it. */
  licence: string;
  stage: MeasureStage;
  measure: MeasureCategory | null;
  /** The day of the council's decision (or of opening the procedure), "YYYY-MM-DD". */
  decided: string;
  closedAs: MeasureClosing | null;
  /** When this version was written (instant, UTC). */
  date: string;
  /** Which transaction of the chamber's wallet created the record: its order among the chamber's records. */
  deployedAtNonce: number;
}

/**
 * What the office sends for a measure: the system actor's direct write (`POST .../measures`) and a
 * registrar's proposal (`POST .../proposals` with `kind: "measure"` and these fields).
 *  - open:   { action: "open", measureId: null, measure: null, decided, closedAs: null }
 *  - impose: { action: "impose", measureId: null (new record) or the opened record's id, measure, decided, closedAs: null }
 *  - close:  { action: "close", measureId, measure: null, decided, closedAs } (opened -> "dismissed"; imposed -> "overturned" | "served")
 */
export interface MeasureRequest {
  action: MeasureAction;
  measureId: string | null;
  measure: MeasureCategory | null;
  decided: string;
  closedAs: MeasureClosing | null;
}

/** A measure record as written, once confirmed on-chain. */
export interface AnchoredMeasure {
  /** The measure record's TAR id. */
  id: string;
  version: number;
  issuer: IssuerId;
  /** The licence's TAR id. */
  licence: string;
  stage: MeasureStage;
  checksum: string;
  contract: string;
  /**
   * The good-standing certificates cancelled in the same unit (their TAR ids): every issued one of
   * the licence when this write changed the measures in force (imposed, or an imposed one closed);
   * none when it opened a procedure or dismissed one.
   */
  cancelledCertificates: string[];
  /**
   * False when the record was written but could not be listed in the app's measure index (the
   * database failed). The measure counts all the same; the index is completed at the next read.
   */
  indexed: boolean;
}

/** `POST /api/issuer/licences/<id>/measures?issuer=<oik|omk>` (system actor): a stream of JSON lines. */
export type MeasureStreamLine =
  | { type: "step"; step: AnchorStep }
  | { type: "done"; measure: AnchoredMeasure }
  | ({ type: "error" } & OfficeErrorBody);

// --- Good-standing certificates --------------------------------------------------------------------

/**
 * One certificate as the office lists it (`GET /api/issuer/licences/<id>/standing`). Only its id,
 * stage and version: its recipient and date of issue are ENCRYPTED with a key only the link holds,
 * so the server cannot read them.
 */
export interface StandingDto {
  id: string;
  stage: StandingStage;
  version: number;
  /** Which transaction of the chamber's wallet created it: newer certificates have higher numbers. */
  deployedAtNonce: number;
}

/** A certificate record as written (issued or cancelled), once confirmed on-chain. */
export interface AnchoredStanding {
  /** The certificate's TAR id. */
  id: string;
  version: number;
  issuer: IssuerId;
  /** The licence's TAR id when the server knows it (issuing); null for a cancellation. */
  licence: string | null;
  stage: StandingStage;
  checksum: string;
  contract: string;
}

/**
 * The answer to issuing, shown ONCE: the key exists nowhere else. `path` is `/c/<id>#k=<key>`;
 * the full link is `standingLink(publicBaseUrl || origin, id, key)`.
 */
export interface IssuedStanding extends AnchoredStanding {
  licence: string;
  stage: "issued";
  recipient: string;
  issued: string;
  /**
   * The measures in force the certificate states (category and decision day), ordered by decision
   * day; empty when none is. Never non-empty for an officer: with a measure in force an officer is
   * refused `registrar_required`.
   */
  measures: StatedMeasure[];
  /** 32 random bytes, unpadded base64url (43 characters). */
  key: string;
  path: string;
  /**
   * False when the certificate was issued but could not be listed in the app's certificate index
   * (the database failed). The certificate is valid all the same; the index is completed at the next
   * read of the licence's certificates.
   */
  indexed: boolean;
}

/** `POST /api/issuer/licences/<id>/standing`, body `{ recipient }`: a stream of JSON lines. */
export type StandingIssueStreamLine =
  | { type: "step"; step: AnchorStep }
  | { type: "done"; certificate: IssuedStanding }
  | ({ type: "error" } & OfficeErrorBody);

/** `POST /api/issuer/standing/<id>/cancel`: a stream of JSON lines. */
export type StandingCancelStreamLine =
  | { type: "step"; step: AnchorStep }
  | { type: "done"; certificate: AnchoredStanding }
  | ({ type: "error" } & OfficeErrorBody);
