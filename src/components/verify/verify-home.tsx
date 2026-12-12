"use client";

import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { FileJson, FileUp, ScanLine } from "lucide-react";
import { GlyphAlert, GlyphNotFound } from "@/components/shared/status-glyphs";
import { ANSWER_ICON, IconBadgeClipboard, IconChamberOffice, IconHospitalAbroad } from "@/components/shared/civic-icons";
import { Band, Callout, FRAME, Notice, Page, Section, ServiceCard } from "@/components/shared/layout";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { ApiErrorCode } from "@/lib/api-types";
import { ApiError, lookupLicenceNumber, parseCredentialFile, verifyPath } from "@/lib/client/api";
import { ISSUER_LIST, issuerOfNumber } from "@/lib/licence/profile";
import { cn } from "@/lib/utils";
import { clearPresented, storePresented } from "./presented-store";

/** "OIK" or "OMK", then six digits: the prefix names the issuing chamber. */
const NUMBER_INPUT = new RegExp(`^(${ISSUER_LIST.map((i) => i.numberPrefix).join("|")})(\\d{6})$`);

/**
 * "omk 100002", "OMK100002" and "Omk-100002" all mean OMK-100002. Six digits alone are ambiguous
 * (either chamber could have issued them), so they are not a number. Null when it is not one.
 */
function normaliseNumber(raw: string): string | null {
  const m = NUMBER_INPUT.exec(raw.toUpperCase().replace(/[^A-Z0-9]/g, ""));
  return m ? `${m[1]}-${m[2]}` : null;
}

type Lookup =
  | { state: "idle" }
  | { state: "searching" }
  | { state: "format" }
  | { state: "not_found"; number: string }
  | { state: "failed"; code: ApiErrorCode };

type FileState = { state: "idle" } | { state: "reading" } | { state: "invalid"; name: string };

const MAX_FILE_BYTES = 256 * 1024;
const MARK = "\u0000";
/** A translated sentence with one value set in monospace, wherever the language puts it. */
function withValue(text: string, value: ReactNode) {
  const [before, after = ""] = text.split(MARK);
  return <>{before}{value}{after}</>;
}
const spinnerProps = { role: undefined, "aria-label": undefined, "aria-hidden": true } as const;

/**
 * The public register's front door: a rounded navy hero with the big
 * licence-number search (colorado.gov) and an example of the answer, a "How do I…" box overlapping
 * its bottom edge (usa.gov), how the check works, the possible answers as cards on the pale teal
 * band, who uses it, and a call-out for the Chamber office.
 *
 * `initialNumber` comes from `?number=`: the short link `/n/<number>` sends an unknown number here.
 * The number is looked up once on arrival, so the page states the answer without a click.
 */
export function VerifyHome({ initialNumber }: { initialNumber: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const ids = useId();
  const arriving = initialNumber ? normaliseNumber(initialNumber) : null;
  const [number, setNumber] = useState(arriving ?? initialNumber);
  const [lookup, setLookup] = useState<Lookup>(() =>
    arriving ? { state: "searching" } : initialNumber ? { state: "format" } : { state: "idle" },
  );
  const [file, setFile] = useState<FileState>({ state: "idle" });
  const [dragging, setDragging] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [fileOpen, setFileOpen] = useState(false);
  const [formatTries, setFormatTries] = useState(0);
  const numberRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // A number from the short link: look it up once. Found means the link was typed by hand; leave it ready to check.
  useEffect(() => {
    if (!arriving) return;
    let live = true;
    lookupLicenceNumber(arriving).then(
      (id) => live && setLookup(id ? { state: "idle" } : { state: "not_found", number: arriving }),
      (err) => live && setLookup({ state: "failed", code: err instanceof ApiError ? err.code : "unexpected" }),
    );
    return () => {
      live = false;
    };
  }, [arriving]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (lookup.state === "searching") return;
    const wanted = normaliseNumber(number);
    if (!wanted) {
      setLookup({ state: "format" });
      setFormatTries((n) => n + 1);
      numberRef.current?.focus();
      return;
    }
    setNumber(wanted);
    setLookup({ state: "searching" });
    try {
      const id = await lookupLicenceNumber(wanted);
      if (!id) {
        setLookup({ state: "not_found", number: wanted });
        return;
      }
      // A check by number is a check of the register's record, not of a file dropped earlier.
      clearPresented(id);
      // The page then holds the verified licence to this number: the lookup only suggests the record.
      router.push(verifyPath(id, wanted));
    } catch (err) {
      setLookup({ state: "failed", code: err instanceof ApiError ? err.code : "unexpected" });
    }
  };

  const takeFile = async (chosen: File | undefined) => {
    if (!chosen) return;
    setFile({ state: "reading" });
    const text = chosen.size <= MAX_FILE_BYTES ? await chosen.text().catch(() => null) : null;
    const credential = text === null ? null : parseCredentialFile(text);
    if (!credential) {
      setFile({ state: "invalid", name: chosen.name });
      return;
    }
    storePresented(credential);
    router.push(verifyPath(credential.id));
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void takeFile(event.dataTransfer.files[0]);
  };

  const searching = lookup.state === "searching";
  const invalid = lookup.state === "format";
  const reading = file.state === "reading";

  const openFile = () => {
    setFileOpen(true);
    requestAnimationFrame(() => document.getElementById(`${ids}-file`)?.scrollIntoView({ block: "center" }));
  };

  const onDarkLink = "inline-flex min-h-11 cursor-pointer items-center gap-2 text-white underline decoration-1 underline-offset-[0.15em] hover:decoration-2 sm:min-h-8";

  return (
    <>
      <div className={cn(FRAME, "pt-4 sm:pt-6")}>
        {/* The hero: one rounded navy container, the title and the search. */}
        <section aria-labelledby={`${ids}-title`} className="on-dark relative overflow-hidden rounded-2xl bg-ink-deep text-white">
          {/* The identity's rosette, engraved into the navy. */}
          <div aria-hidden="true" className="pointer-events-none absolute -top-10 -right-15 size-[420px] bg-[url(/brand/emblem-reversed.svg)] bg-contain bg-no-repeat opacity-[0.12] max-md:hidden" />
          <div className="relative grid gap-8 px-5 pt-7 pb-18 sm:px-10 sm:pt-10 sm:pb-20 lg:grid-cols-12 lg:gap-8 lg:px-12 lg:pt-12">
            <div className="flex min-w-0 flex-col gap-6 lg:col-span-7">
              <div className="flex flex-col gap-3">
                <h1 id={`${ids}-title`} className="type-display max-w-[22ch] text-white">{t("verify.home.title")}</h1>
                <p className="type-body-lg max-w-[52ch] text-white/90">{t("verify.home.lead")}</p>
              </div>

              <div className="flex max-w-[38rem] flex-col gap-3">
                <form onSubmit={onSubmit} noValidate className="flex flex-col gap-2">
                  <label htmlFor={`${ids}-number`} className="font-bold text-white">{t("verify.home.number.label")}</label>
                  <div className={cn("on-light flex flex-col gap-1 rounded-md bg-surface p-1 sm:flex-row", invalid && "shadow-[0_0_0_3px_var(--danger-border)]")}>
                    <Input
                      ref={numberRef}
                      id={`${ids}-number`}
                      name="licenceNumber"
                      value={number}
                      onChange={(e) => {
                        setNumber(e.target.value);
                        if (lookup.state !== "idle" && lookup.state !== "searching") setLookup({ state: "idle" });
                      }}
                      placeholder={t("verify.home.number.placeholder")}
                      autoComplete="off"
                      autoCapitalize="characters"
                      spellCheck={false}
                      enterKeyHint="search"
                      maxLength={16}
                      translate="no"
                      aria-invalid={invalid || undefined}
                      aria-describedby={invalid ? `${ids}-error` : `${ids}-hint`}
                      className="h-12 flex-1 border-transparent bg-transparent px-3 font-mono text-lg tracking-[0.02em] text-ink tabular-nums uppercase placeholder:text-base placeholder:tracking-normal placeholder:normal-case aria-invalid:shadow-none sm:text-xl sm:placeholder:text-lg"
                    />
                    <Button type="submit" size="lg" disabled={searching} aria-busy={searching || undefined} className="sm:min-w-40">
                      {searching && <Spinner data-icon="inline-start" {...spinnerProps} />}
                      {t(searching ? "verify.home.number.searching" : "verify.home.number.submit")}
                    </Button>
                  </div>
                  {invalid ? (
                    // role="alert": Enter leaves focus in the field, so only an alert makes the error heard.
                    // The key remounts it on every refused try, so a second Enter is announced too.
                    <p key={formatTries} id={`${ids}-error`} role="alert" className="flex items-start gap-2 text-sm font-bold text-white">
                      <GlyphAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 [--glyph-cut:var(--ink-deep)]" />
                      {t("verify.home.number.formatError")}
                    </p>
                  ) : (
                    <p id={`${ids}-hint`} className="text-sm text-white/85">{t("verify.home.number.hint")}</p>
                  )}
                </form>

                <div role="status" aria-live="polite" className="empty:hidden">
                  {lookup.state === "not_found" && (
                    <Notice tone="neutral" icon={GlyphNotFound} title={withValue(t("verify.home.number.notFoundTitle", { number: MARK }), <span translate="no" className="font-mono">{lookup.number}</span>)}>
                      {t("verify.home.number.notFoundBody", { chamber: t(`common.issuer.${issuerOfNumber(lookup.number) ?? "oik"}.name`) })}
                    </Notice>
                  )}
                  {lookup.state === "failed" && (
                    <Notice tone="danger" title={t("verify.home.number.failedTitle")}>{t(`common.errors.${lookup.code}`)}</Notice>
                  )}
                </div>
              </div>

              <div className="flex max-w-[38rem] flex-col gap-4">
                <div className="flex flex-col items-start gap-1 sm:flex-row sm:flex-wrap sm:gap-x-6">
                  <button type="button" aria-expanded={qrOpen} aria-controls={`${ids}-qr`} onClick={() => setQrOpen((o) => !o)} className={onDarkLink}>
                    <ScanLine aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
                    {t("verify.home.qr.toggle")}
                  </button>
                  <button type="button" aria-expanded={fileOpen} aria-controls={`${ids}-file`} onClick={() => setFileOpen((o) => !o)} className={onDarkLink}>
                    <FileJson aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
                    {t("verify.home.file.toggle")}
                  </button>
                </div>

                <p id={`${ids}-qr`} hidden={!qrOpen} className="max-w-[60ch] text-white/90">{t("verify.home.qr.body")}</p>

                <div id={`${ids}-file`} hidden={!fileOpen} className="flex scroll-mt-8 flex-col gap-3">
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragging(true);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
                    }}
                    onDrop={onDrop}
                    className={cn(
                      "flex flex-col items-start gap-3 rounded-md border-2 border-dashed border-white/50 p-4 transition-colors duration-150 sm:p-5",
                      dragging && "border-white bg-white/10",
                    )}
                  >
                    <p className="flex items-center gap-2 font-bold text-white">
                      <FileUp aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.75} />
                      {t(dragging ? "verify.home.file.dropActive" : "verify.home.file.drop")}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <input
                        ref={fileRef}
                        type="file"
                        accept=".json,application/json"
                        tabIndex={-1}
                        aria-hidden="true"
                        className="sr-only"
                        onChange={(e) => {
                          void takeFile(e.target.files?.[0]);
                          e.target.value = "";
                        }}
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={reading}
                        aria-busy={reading || undefined}
                        aria-describedby={`${ids}-accepts`}
                        onClick={() => fileRef.current?.click()}
                      >
                        {reading && <Spinner data-icon="inline-start" {...spinnerProps} />}
                        {t(reading ? "verify.home.file.reading" : "verify.home.file.choose")}
                      </Button>
                      <span id={`${ids}-accepts`} className="text-sm text-white/85">{t("verify.home.file.accepts")}</span>
                    </div>
                  </div>
                  <div role="status" aria-live="polite" className="empty:hidden">
                    {file.state === "invalid" && (
                      <Notice tone="danger" title={t("verify.home.file.invalidTitle")}>
                        <span className="[overflow-wrap:anywhere]">{t("verify.home.file.invalidBody", { name: file.name })}</span>
                      </Notice>
                    )}
                  </div>
                </div>
              </div>

            </div>
          </div>
        </section>

        {/* usa.gov's "How do I…" box, overlapping the hero's bottom edge. */}
        <nav aria-labelledby={`${ids}-quick`} className="relative z-10 mx-3 -mt-12 rounded-md bg-surface px-5 py-5 shadow-card sm:mx-6 sm:px-8 sm:py-6 lg:mx-10">
          <h2 id={`${ids}-quick`} className="mb-4">{t("verify.home.quick.title")}</h2>
          <ul role="list" className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4">
            <li><QuickLink href={`#${ids}-number`} onClick={(e) => { e.preventDefault(); numberRef.current?.focus(); numberRef.current?.scrollIntoView({ block: "center" }); }}>{t("verify.home.quick.number")}</QuickLink></li>
            <li><QuickLink href={`#${ids}-file`} onClick={(e) => { e.preventDefault(); openFile(); }}>{t("verify.home.quick.file")}</QuickLink></li>
            <li><QuickLink href="#answers">{t("verify.home.quick.answers")}</QuickLink></li>
            <li><QuickLink href="/issuer" internal>{t("verify.home.quick.office")}</QuickLink></li>
          </ul>
        </nav>
      </div>

      <Page className="flex-none">
        <HowItWorks />
      </Page>

      <Band>
        <Answers />
      </Band>

      <Page>
        <Audience />
        <Callout
          id="office-title"
          icon={<IconChamberOffice className="w-20" />}
          title={t("verify.home.office.title")}
          action={<Link href="/issuer" className={buttonVariants({ size: "lg" })}>{t("common.nav.issuerShort")}</Link>}
        >
          {t("verify.home.office.body")}
        </Callout>
      </Page>
    </>
  );
}

/** One quick link in the "How do I…" box: a 4px teal rule at the left, the words as a blue link. */
function QuickLink({ href, internal, onClick, children }: { href: string; internal?: boolean; onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void; children: ReactNode }) {
  const cls = "flex min-h-12 items-center border-l-4 border-accent py-1 pl-4 text-base text-brand underline decoration-1 underline-offset-[0.15em] hover:text-brand-ink hover:decoration-2";
  return internal ? (
    <Link href={href} className={cls}>{children}</Link>
  ) : (
    <a href={href} onClick={onClick} className={cls}>{children}</a>
  );
}

/** The possible answers, as usa.gov cards on the pale teal band: what each means and what to do. */
function Answers() {
  const { t } = useI18n();
  const rows = ["valid", "suspended", "revoked", "expired", "tampered", "not_found"] as const;
  return (
    <Section id="answers" title={t("verify.home.answers.title")} lead={t("verify.home.answers.lead")} className="scroll-mt-8">
      <ul role="list" className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((row) => {
          const Icon = ANSWER_ICON[row];
          return (
            // Each card's four parts sit on the list's shared rows (subgrid), so the icon, the answer,
            // its meaning and "What to do" start at the same height in every card of a row.
            <li key={row} className="card-civic row-span-4 grid min-w-0 grid-rows-subgrid gap-3 px-4 pt-5 pb-7 sm:px-5">
              <div className="flex min-h-8 items-end justify-center pb-3 rule-dotted"><Icon className="sm:w-16" /></div>
              <h3 className="font-serif text-lg leading-[1.625rem] text-ink">{t(`common.verdict.${row}`)}</h3>
              <p>{t(`verify.home.answers.${row}.means`)}</p>
              <p className="text-ink-2">
                <span className="font-bold text-ink">{t("verify.home.answers.colDo")}: </span>
                {t(`verify.home.answers.${row}.act`)}
              </p>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** Who the register serves, abroad and at home: two cards. */
function Audience() {
  const { t } = useI18n();
  return (
    <Section id="audience-title" title={t("verify.home.audience.title")}>
      <ul role="list" className="grid gap-6 md:grid-cols-2">
        {([["abroad", IconHospitalAbroad], ["home", IconBadgeClipboard]] as const).map(([who, Icon]) => (
          <li key={who}>
            <ServiceCard icon={<Icon className="sm:w-16" />} title={t(`verify.home.audience.${who}Title`)}>
              <p className="max-w-[60ch] text-ink-2">{t(`verify.home.audience.${who}Body`)}</p>
            </ServiceCard>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** The explanation at the left, the three steps as a numbered process list (USWDS) at the right. */
function HowItWorks() {
  const { t } = useI18n();
  const steps = ["read", "compare", "answer"] as const;
  return (
    <section id="how" aria-labelledby="how-title" className="flex scroll-mt-8 flex-col gap-6 pt-6 sm:pt-4">
      <div className="flex items-center gap-4">
        <h2 id="how-title">{t("verify.home.how.title")}</h2>
        <span aria-hidden="true" className="h-px flex-1 bg-line-strong" />
      </div>
      <div className="grid gap-10 lg:grid-cols-12 lg:gap-8">
        <div className="flex max-w-[68ch] flex-col gap-4 text-ink-2 lg:col-span-7">
          <p className="type-body-lg text-ink">{t("verify.home.how.record")}</p>
          <p>{t("verify.home.how.browser")}</p>
          <p>{t("verify.home.how.today")}</p>
        </div>
        <ol role="list" aria-label={t("verify.home.how.stepsLabel")} className="flex flex-col lg:col-span-5">
          {steps.map((step, i) => (
            <li key={step} className="relative flex flex-col gap-1 pb-8 pl-14 last:pb-0">
              {i < steps.length - 1 && <span aria-hidden="true" className="absolute top-10 bottom-0 left-[1.1875rem] w-0.5 bg-line-strong" />}
              <span aria-hidden="true" className="absolute top-0 left-0 flex size-10 items-center justify-center rounded-full border-4 border-ink-deep bg-surface font-bold text-ink-deep">{i + 1}</span>
              <h3 className="pt-1.5">{t(`verify.home.how.steps.${step}.title`)}</h3>
              <p className="text-ink-2">{t(`verify.home.how.steps.${step}.body`)}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
