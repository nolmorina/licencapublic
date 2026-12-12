"use client";

import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { FingerprintCompare } from "@/components/shared/fingerprint-compare";
import { HashSeal } from "@/components/shared/hash-seal";
import { Panel } from "@/components/shared/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n/provider";
import {
  ISSUERS, LICENCE_STATUSES, issuerOfLicence, requiresSpecialty,
  type LicencePayload, type LicenceStatus, type Specialty,
} from "@/lib/licence/types";
import { recheck, type Verdict, type VersionProof } from "@/lib/licence/verify";
import { TONE_CLASS, VERDICT_LOOK } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";

interface Edits {
  holderName: string;
  validUntil: string;
  status: LicenceStatus;
  /** Only for a licence that carries a specialty (a specialist doctor's); absent otherwise. */
  specialty?: Specialty;
}

const DEBOUNCE_MS = 120;

/** A label with the small "Edited" caption beside it once its field differs from the record. */
function FieldLabel({ htmlFor, edited, children, as = "label" }: { htmlFor?: string; edited: boolean; children: ReactNode; as?: "label" | "legend" }) {
  const { t } = useI18n();
  const Tag = as;
  return (
    <Tag {...(as === "label" ? { htmlFor } : {})} className="flex items-baseline gap-2 font-semibold text-ink">
      {children}
      {edited && <span className="type-caption rounded-xs border border-caution-border bg-caution-surface px-1.5 text-caution-ink">{t("verify.tamper.edited")}</span>}
    </Tag>
  );
}

/**
 * The tamper demonstration: a copy of the verified record
 * as inputs on the left; on the right, live, the recorded seal beside the seal of this copy, the
 * comparison and a small verdict. Each change is hashed again (debounced 120ms) and compared with
 * the checksum already read from the contract; the copy's seal is redrawn and turns red as soon as
 * one character differs. The flip is announced once, politely.
 *
 * A specialist doctor's specialty is one of the entries that can be changed ("Cardiology" to
 * "General surgery"); it is not offered for any other licence, which has no specialty to change.
 * The profession is never offered: changing it would make the copy a different kind of licence.
 */
export function TamperDemo({ payload, proof, verdict }: { payload: LicencePayload; proof: VersionProof; verdict: Verdict }) {
  const { t, date } = useI18n();
  const ids = useId();
  const original = useMemo<Edits>(() => ({
    holderName: payload.holderName,
    validUntil: payload.validUntil,
    status: payload.status,
    ...(payload.specialty !== undefined ? { specialty: payload.specialty } : {}),
  }), [payload]);
  const specialties = requiresSpecialty(payload.profession) && payload.specialty !== undefined
    ? ISSUERS[issuerOfLicence(payload)].specialties.map((code) => ({ value: code, label: t(`common.specialty.${code}`) }))
    : null;
  const [edits, setEdits] = useState<Edits>(original);
  const [live, setLive] = useState<{ proof: VersionProof; flipped: boolean }>(() => ({ proof: recheck(payload, proof.onChain, proof.version), flipped: false }));

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setLive((prev) => {
        const next = recheck({ ...payload, ...edits }, proof.onChain, proof.version);
        return { proof: next, flipped: prev.flipped || next.match !== prev.proof.match };
      });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [edits, payload, proof.onChain, proof.version]);

  const match = live.proof.match;
  const shown: Verdict = match ? verdict : "tampered";
  const { tone, icon: Icon } = VERDICT_LOOK[shown];
  const sentence = t(match ? "verify.tamper.intact" : "verify.tamper.altered");
  const edited = {
    holderName: edits.holderName !== original.holderName,
    validUntil: edits.validUntil !== original.validUntil,
    status: edits.status !== original.status,
    specialty: edits.specialty !== original.specialty,
  };
  const changed = edited.holderName || edited.validUntil || edited.status || edited.specialty;

  return (
    <Panel raised>
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left: change something. */}
        <div className="flex flex-col gap-6 lg:col-span-5">
          <h3 id={`${ids}-change`} className="pb-3 rule-dotted">{t("verify.tamper.change")}</h3>
          <div role="group" aria-labelledby={`${ids}-change`} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <FieldLabel htmlFor={`${ids}-name`} edited={edited.holderName}>{t("common.field.holderName")}</FieldLabel>
              <Input
                id={`${ids}-name`}
                value={edits.holderName}
                onChange={(e) => setEdits((prev) => ({ ...prev, holderName: e.target.value }))}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            {specialties && (
              <div className="flex flex-col gap-1.5">
                <FieldLabel htmlFor={`${ids}-specialty`} edited={edited.specialty}>{t("common.field.specialty")}</FieldLabel>
                <Select
                  items={specialties}
                  value={edits.specialty ?? null}
                  onValueChange={(next) => {
                    const code = specialties.find((s) => s.value === next)?.value;
                    if (code) setEdits((prev) => ({ ...prev, specialty: code }));
                  }}
                >
                  <SelectTrigger id={`${ids}-specialty`} className="w-full sm:w-72">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent alignItemWithTrigger={false}>
                    <SelectGroup>
                      {specialties.map((option) => (
                        <SelectItem key={option.value} value={option.value} className="min-h-9 text-sm">{option.label}</SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              <FieldLabel htmlFor={`${ids}-until`} edited={edited.validUntil}>{t("common.field.validUntil")}</FieldLabel>
              {/* The native date field stays for editing (keyboard and screen reader support); the browser
                  draws it in its own numeric format, so the date is also written out as everywhere else. */}
              <Input
                id={`${ids}-until`}
                type="date"
                value={edits.validUntil}
                onChange={(e) => setEdits((prev) => ({ ...prev, validUntil: e.target.value }))}
                aria-describedby={/^\d{4}-\d{2}-\d{2}$/.test(edits.validUntil) ? `${ids}-until-text` : undefined}
                className="tabular-nums sm:w-56"
              />
              {/^\d{4}-\d{2}-\d{2}$/.test(edits.validUntil) && (
                <p id={`${ids}-until-text`} className="text-sm text-ink-2">{date(edits.validUntil)}</p>
              )}
            </div>
            <fieldset className="flex flex-col gap-1.5">
              <FieldLabel as="legend" edited={edited.status}>{t("common.field.status")}</FieldLabel>
              <div className="mt-1.5 grid grid-cols-3 gap-0.5 rounded-md border border-control bg-sunken p-0.5">
                {LICENCE_STATUSES.map((status) => (
                  <label
                    key={status}
                    className={cn(
                      "flex min-h-11 cursor-pointer items-center justify-center rounded-xs px-2 text-center text-sm font-semibold text-ink-2 transition-[background-color,color,box-shadow] duration-150 hover:text-ink sm:min-h-9",
                      "has-[:checked]:bg-surface has-[:checked]:font-bold has-[:checked]:text-brand has-[:checked]:shadow-[inset_0_0_0_2px_var(--brand)]",
                      "has-[:focus-visible]:outline-4 has-[:focus-visible]:outline-offset-0 has-[:focus-visible]:outline-focus",
                    )}
                  >
                    <input
                      type="radio"
                      name={`${ids}-status`}
                      value={status}
                      checked={edits.status === status}
                      onChange={() => setEdits((prev) => ({ ...prev, status }))}
                      className="sr-only"
                    />
                    {t(`common.status.${status}`)}
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
          <Button type="button" variant="secondary" disabled={!changed} onClick={() => setEdits(original)} className="self-start">
            <RotateCcw data-icon="inline-start" aria-hidden="true" strokeWidth={1.75} />
            {t("verify.tamper.restore")}
          </Button>
        </div>

        {/* Right: what the check says about this copy, live. */}
        <div className="flex min-w-0 flex-col gap-6 border-t border-line pt-6 lg:col-span-7 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
          <h3 className="sr-only">{t("verify.tamper.result")}</h3>
          <div className="flex items-start gap-6" aria-hidden="true">
            <figure className="flex flex-col items-center gap-2">
              <HashSeal hash={proof.onChain} tone="valid" size={96} decorative />
              <figcaption className="type-caption text-ink-2">{t("verify.tamper.recorded")}</figcaption>
            </figure>
            <figure className="flex flex-col items-center gap-2">
              <span key={live.proof.computed} className="flex animate-in fade-in duration-200">
                <HashSeal hash={live.proof.computed} tone={match ? "valid" : "danger"} size={96} decorative />
              </span>
              <figcaption className={`type-caption ${match ? "text-ink-2" : "text-danger-ink"}`}>{t("verify.tamper.copy")}</figcaption>
            </figure>
          </div>

          <FingerprintCompare
            computed={live.proof.computed}
            onChain={live.proof.onChain}
            version={live.proof.version}
            seals={false}
          />

          <div className="flex flex-col gap-1">
            <p className={cn("flex items-center gap-2 text-[1.375rem] leading-7 font-bold", TONE_CLASS[tone].text)}>
              <Icon aria-hidden="true" className="size-6 shrink-0" />
              {t(`common.verdict.${shown}`)}
            </p>
            <p className="text-ink-2">{sentence}</p>
          </div>
          {/* Changes only when the answer flips, so it is announced once per flip, never per keystroke. */}
          <p role="status" aria-live="polite" className="sr-only">
            {live.flipped ? `${t(`common.verdict.${shown}`)}. ${sentence}` : ""}
          </p>
        </div>
      </div>
      <p className="mt-6 border-t border-line pt-4 text-sm text-ink-2">{t("verify.tamper.note")}</p>
    </Panel>
  );
}
