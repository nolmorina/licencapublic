"use client";

import { GlyphCheck, GlyphCross, GlyphDash } from "@/components/shared/status-glyphs";
import { Spinner } from "@/components/ui/spinner";
import type { MessageKey, Translate } from "@/i18n";
import { useI18n } from "@/i18n/provider";
import { issuerOfType } from "@/lib/licence/types";
import type { VerificationResult } from "@/lib/licence/verify";
import { TONE_CLASS } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";

/** The three plainly worded checks, in the order the verification makes them. */
export const CHECKS = ["found", "unchanged", "issuer"] as const;
export type CheckName = (typeof CHECKS)[number];
export type CheckState = "ok" | "fail" | "unknown";

const IN_FORCE_OR_NOT = new Set(["valid", "not_yet_valid", "expired", "suspended", "revoked"]);

/**
 * A record that a Chamber's own wallet anchored, unchanged, but that is not a licence: the Chamber's
 * licence profile, a withdrawal notice or a holder key record opened at /v/<id>. Verification calls
 * it "untrusted" (reason `unknown_profile` or `not_a_licence`), but "not issued by the Chamber it
 * names" would be untrue: it is the Chamber's, it is just not a licence. A record of a licence type
 * anchored under the wrong profile is not this case and stays "untrusted".
 */
export function isChamberNonLicence(r: VerificationResult): boolean {
  if (r.verdict !== "untrusted" || !r.trust.ownerTrusted || !r.trust.issuer || !r.latest?.match) return false;
  if (r.reason === "not_a_licence") return true;
  const type = (r.latest.payload as { "@type"?: unknown } | null | undefined)?.["@type"];
  return r.reason === "unknown_profile" && issuerOfType(type) === null;
}

/** What each check concluded, read from the result. "unknown" means it could not be made. */
export function deriveChecks(r: VerificationResult): Record<CheckName, CheckState> {
  const proofs = [r.presented, r.latest].filter((p) => p !== null);
  // Held to a typed number: a record WAS read, but it carries another number, so nothing of it is kept.
  const otherNumber = r.reason === "number_mismatch";
  return {
    found: otherNumber ? "fail" : proofs.length > 0 ? "ok" : r.verdict === "not_found" ? "fail" : "unknown",
    unchanged: r.verdict === "tampered" ? "fail" : proofs.length > 0 && proofs.every((p) => p.match) ? "ok" : "unknown",
    issuer: IN_FORCE_OR_NOT.has(r.verdict) || isChamberNonLicence(r) ? "ok" : r.verdict === "untrusted" ? "fail" : "unknown",
  };
}

/** The sentence of one check in the list, by its state, with the two cases that need their own words. */
export function checkTextKey(r: VerificationResult, name: CheckName, state: CheckState): MessageKey {
  if (name === "found" && state === "fail" && r.reason === "number_mismatch") return "verify.result.checks.found.otherNumber";
  if (name === "issuer" && state === "ok" && isChamberNonLicence(r)) return "verify.result.checks.issuer.notALicence";
  return `verify.result.checks.${name}.${state}`;
}

export const CHECK_ICON = { ok: GlyphCheck, fail: GlyphCross, unknown: GlyphDash } as const;
export const CHECK_TONE = { ok: "valid", fail: "danger", unknown: "neutral" } as const;

/** The version the "found" check names: the file's when one was presented, else the current one. */
export function checkedVersion(r: VerificationResult): { n: number; total: number } {
  const proof = r.presented ?? r.latest;
  const n = proof?.version ?? r.totalVersions ?? 0;
  return { n, total: r.totalVersions ?? n };
}

/**
 * The values the check sentences name: the version, and the chamber whose wallet and profile
 * anchored the record ("Recorded by the Kosovo Chamber of Doctors itself"). The chamber is known
 * whenever the third check passed.
 */
export function checkVars(r: VerificationResult, t: Translate): { n: number; total: number; issuer: string } {
  const issuer = r.trust.issuer;
  return { ...checkedVersion(r), issuer: issuer ? t(`common.issuer.${issuer}.name`) : "" };
}

/**
 * The checks as a list. While the check runs (`ticked` < 3) the next check shows a spinner and
 * later ones wait; each then turns into its outcome, one after another. During the sequence the
 * list is hidden from assistive technology (the page says "Checking the licence" once instead).
 */
export function CheckList({ result, ticked, hidden, className }: {
  result: VerificationResult | null;
  ticked: number;
  hidden: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const states = result ? deriveChecks(result) : null;
  const vars = result ? checkVars(result, t) : { n: 0, total: 0, issuer: "" };

  return (
    <ul role="list" aria-label={t("verify.result.checks.label")} aria-hidden={hidden || undefined} className={cn("flex flex-col divide-y divide-line border-y border-line", className)}>
      {CHECKS.map((name, i) => {
        const done = states !== null && i < ticked;
        const state = done ? states[name] : null;
        const Icon = state ? CHECK_ICON[state] : null;
        return (
          <li key={name} className={cn("flex items-start gap-3 py-3", !done && i > ticked && "opacity-55")}>
            <span className="flex h-[1.625rem] w-5 shrink-0 items-center justify-center">
              {Icon && state ? (
                <Icon aria-hidden="true" className={cn("size-5", TONE_CLASS[CHECK_TONE[state]].text)} />
              ) : i === ticked ? (
                <Spinner role={undefined} aria-label={undefined} aria-hidden="true" className="size-5 text-ink-3" />
              ) : (
                <span aria-hidden="true" className="size-4 rounded-full border-2 border-line-strong" />
              )}
            </span>
            <span className={cn("text-base", state === "fail" ? "font-semibold text-ink" : "text-ink")}>
              {state && result ? t(checkTextKey(result, name, state), vars) : t(`verify.result.checks.${name}.pending`)}
              {state && (
                <span className="sr-only">
                  {" "}({t(state === "ok" ? "verify.result.checks.passed" : state === "fail" ? "verify.result.checks.failed" : "verify.result.checks.notDone")})
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
