/**
 * Withdrawal of a licence record from public view.
 *
 * The chambers' registers are public documents, so a licence record is normally permanent: wrong
 * data is corrected with a new version, and a licence issued to the wrong person is revoked. A
 * court order, an order of the Information and Privacy Agency, or a decision of the Chamber may
 * still require a record to be taken out of public view and its personal data deleted. That is a
 * withdrawal, and it has two parts:
 *
 *  1. A withdrawal NOTICE, registered by the Chamber as a TAR of its own in its own Registry (so
 *     it is anchored by the Chamber's wallet like a licence). It names the licence's TAR id and
 *     holds no personal data: no number, no name. It is final; there is one per licence.
 *  2. The ERASURE of the stored copies: an operator overwrites every stored version of the
 *     licence in the Registry's store with a TOMBSTONE (`{"withdrawn":"<notice id>"}`), see
 *     `scripts/erase.ts`. The contract keeps its fingerprints; without the payload they reveal
 *     nothing.
 *
 * A notice counts only when it is verified like a licence (see `verifyWithdrawalNotice` in
 * `./verify`): deployed by the same Chamber wallet that deployed the licence, content matching its
 * contract, and naming exactly that licence.
 */
import { z } from "zod";
import { isTarId } from "../registry/tar-id";
import { isoInstant, nowInstant } from "./types";

export const WITHDRAWAL_TYPE = "LicenceWithdrawal";

/** Why a record was withdrawn: a category only, never the decision itself. */
export const WITHDRAWAL_CATEGORIES = ["court_order", "privacy_authority_order", "chamber_decision"] as const;
export type WithdrawalCategory = (typeof WITHDRAWAL_CATEGORIES)[number];

const tarIdString = z.string().refine((s) => isTarId(s), "tar_id");

/**
 * The notice as stored in its TAR. `strictObject`: anything else in it (a name, a number) makes
 * it not a notice. `@context` is the issuing Chamber's root asset schema TAR id.
 */
export const withdrawalPayloadSchema = z.strictObject({
  "@context": tarIdString,
  "@type": z.literal(WITHDRAWAL_TYPE),
  /** The licence's TAR id, exactly as the Registry returned it. */
  licence: tarIdString,
  /** When the Chamber recorded the withdrawal, UTC, to the second. */
  date: isoInstant,
  category: z.enum(WITHDRAWAL_CATEGORIES),
});
export type WithdrawalPayload = z.infer<typeof withdrawalPayloadSchema>;

/** What the office sends to withdraw a licence. */
export const withdrawalInputSchema = z.strictObject({ category: z.enum(WITHDRAWAL_CATEGORIES) });
export type WithdrawalInput = z.infer<typeof withdrawalInputSchema>;

export function buildWithdrawalPayload(rootId: string, licenceId: string, category: WithdrawalCategory, now: Date = new Date()): WithdrawalPayload {
  return withdrawalPayloadSchema.parse({ "@context": rootId, "@type": WITHDRAWAL_TYPE, licence: licenceId, date: nowInstant(now), category });
}

/** What replaces each stored version of an erased licence: the notice's id and nothing else. */
export const tombstoneSchema = z.strictObject({ withdrawn: tarIdString });
export type Tombstone = z.infer<typeof tombstoneSchema>;

export function tombstoneFor(noticeId: string): Tombstone {
  return { withdrawn: noticeId };
}

export function isTombstone(data: unknown): data is Tombstone {
  return tombstoneSchema.safeParse(data).success;
}

/** The public summary of a withdrawal: what every public path answers instead of the record. */
export interface WithdrawalSummary {
  /** The notice's TAR id. */
  notice: string;
  date: string;
  category: WithdrawalCategory;
}
