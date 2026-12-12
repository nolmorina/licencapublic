/**
 * Pure helpers behind fixes on the office screens (2026-11-27 browser check):
 * the audit log's attempt labels (src/components/issuer/audit-label.ts) and the licence page's
 * waiting action and certificate form (src/components/issuer/licence-page-logic.ts).
 */
import { describe, expect, it } from "vitest";
import { auditActionLabel } from "@/components/issuer/audit-label";
import { pendingCardTitleKey, standingIssuable, waitingAction } from "@/components/issuer/licence-page-logic";
import { messages, translate, type Locale, type MessageKey } from "@/i18n";
import type { PendingActionDto } from "@/lib/api-types";

const LOCALES: Locale[] = ["en", "sq"];

describe("audit log labels", () => {
  const actions = Object.keys(messages.en.issuer.audit.action);

  it("has an attempt wording for every action, in both languages", () => {
    for (const locale of LOCALES) {
      const attempts = messages[locale].issuer.audit.attempt as Record<string, string>;
      for (const action of actions) expect(attempts[action], `${locale}: ${action}`).toBeTruthy();
      expect(Object.keys(attempts).sort()).toEqual([...actions].sort());
    }
  });

  it("never shows the completed wording for a failed or refused entry", () => {
    for (const locale of LOCALES) {
      const t = (key: MessageKey, vars?: Record<string, string | number>) => translate(locale, key, vars);
      const done = messages[locale].issuer.audit.action as Record<string, string>;
      const attempt = messages[locale].issuer.audit.attempt as Record<string, string>;
      for (const action of actions) {
        expect(auditActionLabel(t, action, "success")).toBe(done[action]);
        expect(auditActionLabel(t, action, "failure")).toBe(attempt[action]);
        expect(auditActionLabel(t, action, "denied")).toBe(attempt[action]);
      }
    }
  });

  it("reads the refused certificate as an attempt", () => {
    const t = (key: MessageKey) => translate("en", key);
    expect(auditActionLabel(t, "standing.issue", "failure")).toBe("Issuing a good-standing certificate");
    expect(auditActionLabel(t, "standing.issue", "success")).toBe("Good-standing certificate issued");
  });

  it("shows an unknown action's code, whatever its outcome", () => {
    const t = (key: MessageKey) => translate("en", key);
    expect(auditActionLabel(t, "something.new", "success")).toBe("something.new");
    expect(auditActionLabel(t, "something.new", "failure")).toBe("something.new");
  });
});

function action(id: string, state: PendingActionDto["state"] = "pending"): PendingActionDto {
  return { id, state } as PendingActionDto;
}

describe("the waiting action on a licence page", () => {
  it("is the open action", () => {
    const open = action("a");
    expect(waitingAction(open, null)).toBe(open);
    expect(waitingAction(open, "other")).toBe(open);
  });
  it("is none once that action was approved here, while its result is still shown", () => {
    expect(waitingAction(action("a", "executing"), "a")).toBeNull();
  });
  it("is none when nothing is open", () => {
    expect(waitingAction(null, null)).toBeNull();
    expect(waitingAction(null, "a")).toBeNull();
  });
});

describe("the heading of the pending card", () => {
  it("waits for a second person until the approval has ended", () => {
    expect(pendingCardTitleKey("idle")).toBe("issuer.pending.panelTitle");
    expect(pendingCardTitleKey("running")).toBe("issuer.pending.panelTitle");
  });
  it("names the decision once only its result is left", () => {
    expect(pendingCardTitleKey("done")).toBe("issuer.pending.panelTitleRecorded");
    expect(pendingCardTitleKey("failed")).toBe("issuer.pending.panelTitleDecided");
  });
  it("has the headings in both languages", () => {
    for (const locale of LOCALES) {
      for (const status of ["idle", "done", "failed"] as const) {
        const key = pendingCardTitleKey(status);
        expect(translate(locale, key), `${locale}: ${key}`).not.toBe(key);
      }
      expect(translate(locale, "issuer.pending.panelTitleRecorded")).not.toBe(translate(locale, "issuer.pending.panelTitle"));
    }
  });
});

describe("notes on a two-person rule under the local test setting", () => {
  it("name an authenticator code only while codes are asked", () => {
    const code: Record<Locale, RegExp> = { en: /code/i, sq: /kod/i };
    for (const locale of LOCALES) {
      expect(translate(locale, "issuer.measures.form.twoPerson")).toMatch(code[locale]);
      expect(translate(locale, "issuer.measures.form.twoPersonNoCode")).not.toMatch(code[locale]);
    }
  });
});

describe("the certificate form", () => {
  const now = new Date("2026-11-27T12:00:00Z");
  const base = { status: "active" as const, validFrom: "2026-01-01", validUntil: "2028-12-31" };
  it("is offered for a licence valid today", () => {
    expect(standingIssuable(base, now)).toBe(true);
  });
  it("is not offered for a suspended, revoked, expired or not yet valid licence", () => {
    expect(standingIssuable({ ...base, status: "suspended" }, now)).toBe(false);
    expect(standingIssuable({ ...base, status: "revoked" }, now)).toBe(false);
    expect(standingIssuable({ ...base, validUntil: "2026-11-26" }, now)).toBe(false);
    expect(standingIssuable({ ...base, validFrom: "2026-12-01" }, now)).toBe(false);
  });
});

describe("tab titles held by a screen", async () => {
  const { holdTitle } = await import("@/components/shared/tab-title");

  /** A fake tab: a title, an address, and the observers a write wakes (as a MutationObserver would). */
  function tab(title: string, where = "/issuer/licences/x") {
    const env = {
      title, at: where, watchers: new Set<() => void>(),
      get: () => env.title,
      set: (next: string) => { env.title = next; for (const w of [...env.watchers]) w(); },
      where: () => env.at,
      observe: (changed: () => void) => { env.watchers.add(changed); return () => { env.watchers.delete(changed); }; },
      /** Something else writes the title (React's metadata after a refresh or a navigation). */
      write(next: string) { env.set(next); },
    };
    return env;
  }

  it("survives a refresh that writes the page's metadata title again (language switch)", () => {
    const env = tab("Licence · Licenca");
    const release = holdTitle(env, "Arta Krasniqi · Licenca");
    expect(env.title).toBe("Arta Krasniqi · Licenca");
    env.write("Licenca · Licenca");
    expect(env.title).toBe("Arta Krasniqi · Licenca");
    // Released on the same address (signed out, or a refused view): the page's own title, as last written.
    release();
    expect(env.title).toBe("Licenca · Licenca");
  });

  it("leaves the next page's title alone after a navigation", () => {
    const env = tab("Licence · Licenca");
    const release = holdTitle(env, "Arta Krasniqi · Licenca");
    env.at = "/issuer/audit";
    env.write("Audit log · Licenca");
    expect(env.title).toBe("Audit log · Licenca");
    release();
    expect(env.title).toBe("Audit log · Licenca");
  });

  it("gives the generic title back when the next page has the same metadata text", () => {
    const env = tab("Licence · Licenca");
    const release = holdTitle(env, "Arta Krasniqi · Licenca");
    env.at = "/issuer/licences/y";
    release();
    expect(env.title).toBe("Licence · Licenca");
  });

  it("lets the screen that took the title last own it, without a fight", () => {
    const env = tab("Licence · Licenca");
    const first = holdTitle(env, "A · Licenca");
    const second = holdTitle(env, "B · Licenca");
    expect(env.title).toBe("B · Licenca");
    env.write("Licence · Licenca");
    expect(env.title).toBe("B · Licenca");
    second();
    first();
    expect(env.watchers.size).toBe(0);
  });
});
