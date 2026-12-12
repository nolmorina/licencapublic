/**
 * The label of an audit entry's action. A completed action reads as done ("Licence issued"); one that
 * failed or was refused reads as the attempt ("Issuing a licence"), so the row never says that
 * something happened when its outcome says it did not.
 */
import type { MessageKey, Translate } from "@/i18n";
import type { AuditEntryDto } from "@/lib/api-types";

export function auditActionLabel(t: Translate, action: string, outcome: AuditEntryDto["outcome"]): string {
  const done = `issuer.audit.action.${action}` as MessageKey;
  const attempt = `issuer.audit.attempt.${action}` as MessageKey;
  if (outcome !== "success") {
    const text = t(attempt);
    if (text !== attempt) return text;
    // An action with no attempt wording (a new one the screens do not know yet): its raw code, never the past tense.
    return action;
  }
  const text = t(done);
  return text === done ? action : text;
}
