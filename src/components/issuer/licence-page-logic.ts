/**
 * Pure helpers of the office's licence page. No React, so they are unit-tested.
 */
import type { LicencePayload } from "@/lib/licence/types";
import type { PendingActionDto } from "@/lib/api-types";
import { displayStatus } from "@/lib/ui/verdict";

/**
 * The action that still WAITS on the licence. `open` is the one the pending list last named as
 * open; `completedId` is an action approved on this page a moment ago, whose result card is still
 * shown (the list is read again only when that card is closed, or the card would vanish). That one
 * no longer waits, so it holds nothing back: the other cards may offer their forms again.
 */
export function waitingAction(open: PendingActionDto | null, completedId: string | null): PendingActionDto | null {
  if (!open) return null;
  return open.id === completedId ? null : open;
}

/**
 * The heading of the pending card on the licence page. While the proposal waits (and while the
 * approval is being written) it waits for a second person; once the approval has ended, the card
 * holds only its result until Close, so the heading names that: a decision recorded, or, when the
 * write failed part-way, a neutral "Decision" (the card says what happened).
 */
export function pendingCardTitleKey(runStatus: "idle" | "running" | "done" | "failed"):
  "issuer.pending.panelTitle" | "issuer.pending.panelTitleRecorded" | "issuer.pending.panelTitleDecided" {
  if (runStatus === "done") return "issuer.pending.panelTitleRecorded";
  if (runStatus === "failed") return "issuer.pending.panelTitleDecided";
  return "issuer.pending.panelTitle";
}

/**
 * Whether the certificate form is offered: only for a licence that the page shows as valid today.
 * Decided from the licence's public status alone, never from measures (an officer must get no hint
 * of a measure before submitting); the server still refuses with `not_in_good_standing` on its own
 * check.
 */
export function standingIssuable(licence: Pick<LicencePayload, "status" | "validUntil" | "validFrom">, now: Date = new Date()): boolean {
  return displayStatus(licence, now) === "active";
}

