"use client";

/**
 * Signing in to the Chamber office, one step per screen:
 *   1. username and password;
 *   2. first sign-in only: choose one's own password, then set up the authenticator app (QR code
 *      and key, confirmed with a code);
 *   2'. later sign-ins: the 6-digit code from the app.
 * Under the local test setting DEV_NO_AUTHENTICATOR (the server says so in `authenticatorOff`) there
 * is no step 2: every step says so, and a sign-in left at the code or enrolment step continues
 * without a code.
 * The office page the person asked for stays in the address; once signed in it opens.
 */
import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Notice, Page, PageHeader } from "@/components/shared/layout";
import { MonoValue } from "@/components/shared/mono-value";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { MessageKey } from "@/i18n";
import type { OfficeErrorCode, StaffSession, TotpSetup } from "@/lib/api-types";
import { OfficeError, changePassword, officeErrorCode, signIn, signOut, submitCode, totpConfirm, totpSetup } from "@/lib/client/api";
import { FormField, describedBy, officeErrorText, usePageTitle } from "./parts";
import type { SessionEnd } from "./session-watch";

type Problem = { code: OfficeErrorCode; retryAfter?: number; fields?: string[] };

const problemOf = (err: unknown): Problem =>
  err instanceof OfficeError ? { code: err.code, retryAfter: err.retryAfter, fields: err.fields } : { code: officeErrorCode(err) };

function Busy({ busy, idle, working }: { busy: boolean; idle: string; working: string }) {
  return (
    <>
      {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
      {busy ? working : idle}
    </>
  );
}

/** A refused step: the reason, and for a lock how long it lasts. Takes focus so it is announced. */
function StepError({ problem, title }: { problem: Problem; title?: string }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), [problem]);
  const minutes = problem.retryAfter ? Math.ceil(problem.retryAfter / 60) : 0;
  return (
    <div ref={ref} tabIndex={-1} className="outline-none">
      <Notice tone="danger" role="alert" title={title}>
        <p>{officeErrorText(t, problem.code)}</p>
        {(problem.code === "locked" || problem.code === "rate_limited") && minutes > 0 && (
          <p>{minutes === 1 ? t("issuer.gate.lockedForOne") : t("issuer.gate.lockedFor", { n: minutes })}</p>
        )}
        {problem.code === "locked" && <p>{t("issuer.gate.forgot")}</p>}
      </Notice>
    </div>
  );
}

/** The frame every step shares: the page title, a step counter on the first sign-in, a card with the form. */
function StepPage({ title, lead, step, children, footer }: {
  title: string; lead: string; step?: { n: number; total: number }; children: React.ReactNode; footer?: React.ReactNode;
}) {
  const { t } = useI18n();
  // The page's own title comes back once the sign-in gives way to it (usePageTitle gives it back).
  usePageTitle(title);
  return (
    <Page>
      <PageHeader
        title={title}
        lead={lead}
        back={step ? <span className="font-bold text-ink-2">{t("issuer.gate.stepOf", step)}</span> : undefined}
      />
      <div className="flex w-full max-w-xl flex-col gap-6">
        {children}
        {footer && <div className="flex flex-col items-start gap-2">{footer}</div>}
      </div>
    </Page>
  );
}

function CancelSignIn({ onDone }: { onDone: (s: StaffSession) => void }) {
  const { t } = useI18n();
  return (
    <Button variant="ghost" size="sm" className="max-sm:h-11 px-0" onClick={async () => onDone(await signOut().catch(() => ({ stage: "signed_out" as const })))}>
      {t("common.action.cancel")}
    </Button>
  );
}

/** `why` is "step_expired" when a sign-in step ran out (10 minutes) or was ended elsewhere. */
type OnChange = (next: StaffSession, why?: "step_expired") => void;

/** A sign-in step lasts 10 minutes on the server (PRE_AUTH_SECONDS); a little more here, so never early. */
const STEP_MS = 10 * 60_000 + 2_000;

/**
 * The sign-in for whatever stage the session is at. `onChange` receives each next stage.
 * `ended`: why the previous session ended on its own; `kept`: its page is still there, hidden, for
 * the same account; `stepExpired`: a later step ran out, so the first step says so.
 */
export function SignInFlow({ session, ended, stepExpired, kept, onChange }: {
  session: StaffSession; ended: SessionEnd | null; stepExpired: boolean; kept: boolean; onChange: OnChange;
}) {
  const off = session.authenticatorOff === true;
  const stage = session.stage;
  // A step that runs out says so, instead of failing at the next click. The timer starts when this
  // browser got the step, after the server did, so it never fires before the server's end.
  useEffect(() => {
    if (stage !== "password" && stage !== "enrol" && stage !== "code") return;
    const timer = setTimeout(() => onChange({ stage: "signed_out", authenticatorOff: session.authenticatorOff }, "step_expired"), STEP_MS);
    return () => clearTimeout(timer);
  }, [stage, onChange, session.authenticatorOff]);
  switch (stage) {
    case "password":
      return <FirstPassword onChange={onChange} off={off} />;
    case "enrol":
      return off ? <ContinueWithoutCode onChange={onChange} /> : <Enrol onChange={onChange} />;
    case "code":
      return off ? <ContinueWithoutCode onChange={onChange} /> : <CodeStep onChange={onChange} />;
    default:
      return <Credentials ended={ended} stepExpired={stepExpired} kept={kept} onChange={onChange} off={off} />;
  }
}

/** Why the sign-in is shown again, said first and focused, so it is the first thing read. */
function ReturnNotice({ title, children }: { title: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div ref={ref} tabIndex={-1} className="outline-none">
      <Notice tone="caution" role="status" title={title}>{children}</Notice>
    </div>
  );
}

/** The local test setting is on: said plainly on every sign-in step. */
function TestSwitchNotice() {
  const { t } = useI18n();
  return <Notice tone="caution" title={t("issuer.testSwitch.title")}>{t("issuer.testSwitch.signInNotice")}</Notice>;
}

/**
 * A sign-in begun before the test setting was turned on, left at the code or enrolment step: the
 * password was checked, so it continues to the office without a code. Nothing is enrolled.
 */
function ContinueWithoutCode({ onChange }: { onChange: OnChange }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    setBusy(true);
    try {
      onChange(await submitCode(""));
    } catch (err) {
      const p = problemOf(err);
      if (p.code === "unauthorised") {
        setBusy(false);
        onChange({ stage: "signed_out" }, "step_expired");
        return;
      }
      setProblem(p);
    }
    setBusy(false);
  }

  return (
    <StepPage title={t("issuer.testSwitch.continueTitle")} lead={t("issuer.testSwitch.continueIntro")} footer={<CancelSignIn onDone={onChange} />}>
      <TestSwitchNotice />
      {problem && <StepError problem={problem} />}
      <form onSubmit={submit} noValidate className="card-civic flex flex-col gap-6 p-4 sm:p-6">
        <div>
          <Button type="submit" aria-busy={busy || undefined} className="max-sm:h-11">
            <Busy busy={busy} idle={t("issuer.testSwitch.continue")} working={t("issuer.testSwitch.continuing")} />
          </Button>
        </div>
      </form>
    </StepPage>
  );
}

function Credentials({ ended, stepExpired, kept, onChange, off }: {
  ended: SessionEnd | null; stepExpired: boolean; kept: boolean; onChange: OnChange; off: boolean;
}) {
  const { t } = useI18n();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    if (!username.trim() || !password) {
      setEmpty(true);
      (username.trim() ? passRef : userRef).current?.focus();
      return;
    }
    setEmpty(false);
    setBusy(true);
    try {
      const next = await signIn(username.trim(), password);
      setPassword("");
      onChange(next);
    } catch (err) {
      setPassword("");
      setProblem(problemOf(err));
    }
    setBusy(false);
  }

  return (
    <StepPage
      title={t("issuer.gate.title")}
      lead={t("issuer.gate.intro")}
      footer={<Link href="/" className="link inline-flex min-h-11 items-center">{t("issuer.gate.toVerify")}</Link>}
    >
      {off && <TestSwitchNotice />}
      {ended && !stepExpired && !problem && (
        <ReturnNotice title={t("issuer.gate.sessionEnded")}>
          <p>{t(`issuer.gate.endedWhy.${ended}`)}</p>
          {kept && <p>{t("issuer.gate.endedKept")}</p>}
        </ReturnNotice>
      )}
      {stepExpired && !problem && (
        <ReturnNotice title={t("issuer.gate.stepExpired")}>
          <p>{t("issuer.gate.stepExpiredText")}</p>
          {kept && <p>{t("issuer.gate.endedKept")}</p>}
        </ReturnNotice>
      )}
      {problem && <StepError problem={problem} />}
      <form onSubmit={submit} noValidate className="card-civic flex flex-col gap-6 p-4 sm:p-6" aria-busy={busy || undefined}>
        <FormField id="staff-username" label={t("issuer.gate.username")} error={empty && !username.trim() ? t("issuer.gate.empty") : undefined}>
          <Input
            ref={userRef}
            id="staff-username"
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            onChange={(e) => { setUsername(e.target.value); setEmpty(false); }}
            aria-invalid={empty && !username.trim() ? true : undefined}
            aria-describedby={describedBy("staff-username", false, empty && !username.trim())}
            readOnly={busy}
            className="max-sm:h-11"
          />
        </FormField>
        <FormField id="staff-password" className="[&>#staff-password-hint]:max-w-none [&>#staff-password-hint]:text-pretty" label={t("issuer.gate.password")} hint={t("issuer.gate.passwordHint")} error={empty && username.trim() && !password ? t("issuer.gate.empty") : undefined}>
          <Input
            ref={passRef}
            id="staff-password"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); setEmpty(false); }}
            // Also after a refused password, until a new one is typed (the field is cleared then).
            aria-invalid={(empty && username.trim() && !password) || (problem?.code === "invalid_credentials" && !password) ? true : undefined}
            aria-describedby={describedBy("staff-password", true, Boolean(empty && username.trim() && !password))}
            readOnly={busy}
            className="max-sm:h-11"
          />
        </FormField>
        <div className="flex flex-col items-start gap-3">
          <Button type="submit" aria-busy={busy || undefined} className="max-sm:h-11">
            <Busy busy={busy} idle={t("issuer.gate.submit")} working={t("issuer.gate.submitting")} />
          </Button>
          <p className="text-sm text-ink-2">{t("issuer.gate.forgot")}</p>
        </div>
      </form>
    </StepPage>
  );
}

/** A 6-digit code field: numeric keyboard, one-time-code autofill, spaces ignored. */
export function CodeInput({ id, value, onChange, invalid, describedBy: described, readOnly, inputRef }: {
  id: string; value: string; onChange: (v: string) => void; invalid?: boolean; describedBy?: string; readOnly?: boolean;
  inputRef?: React.Ref<HTMLInputElement>;
}) {
  return (
    <Input
      ref={inputRef}
      id={id}
      name="one-time-code"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9]*"
      maxLength={7}
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/[^\d ]/g, ""))}
      aria-invalid={invalid || undefined}
      aria-describedby={described}
      readOnly={readOnly}
      className="hash-lg w-40 tracking-[0.3em] max-sm:h-11"
    />
  );
}

const sixDigits = (v: string) => /^\d{6}$/.test(v.replace(/\s/g, ""));
/** A code the server refused: the cleared field is marked invalid until a new code is typed. */
const refusedCode = (problem: Problem | null) => problem?.code === "invalid_code" || problem?.code === "code_used";

function CodeStep({ onChange }: { onChange: OnChange }) {
  const { t } = useI18n();
  const uid = useId();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    if (!sixDigits(code)) {
      setEmpty(true);
      input.current?.focus();
      return;
    }
    setBusy(true);
    try {
      onChange(await submitCode(code.replace(/\s/g, "")));
    } catch (err) {
      const p = problemOf(err);
      setCode("");
      // The step ran out or was ended (a lock answers 423, not 401): back to the first step, which says so.
      if (p.code === "unauthorised") {
        setBusy(false);
        onChange({ stage: "signed_out" }, "step_expired");
        return;
      }
      setProblem(p);
      input.current?.focus();
    }
    setBusy(false);
  }

  return (
    <StepPage title={t("issuer.code.title")} lead={t("issuer.code.intro")} footer={<CancelSignIn onDone={onChange} />}>
      {problem && <StepError problem={problem} />}
      <form onSubmit={submit} noValidate className="card-civic flex flex-col gap-6 p-4 sm:p-6">
        <FormField id={`${uid}-code`} label={t("issuer.code.label")} hint={t("issuer.code.hint")} error={empty && !sixDigits(code) ? t("issuer.code.empty") : undefined}>
          <CodeInput
            id={`${uid}-code`}
            inputRef={input}
            value={code}
            onChange={(v) => { setCode(v); setEmpty(false); }}
            invalid={(empty && !sixDigits(code)) || (refusedCode(problem) && !code)}
            describedBy={describedBy(`${uid}-code`, true, empty && !sixDigits(code))}
            readOnly={busy}
          />
        </FormField>
        <div>
          <Button type="submit" aria-busy={busy || undefined} className="max-sm:h-11">
            <Busy busy={busy} idle={t("issuer.code.submit")} working={t("issuer.code.submitting")} />
          </Button>
        </div>
      </form>
    </StepPage>
  );
}

/** New password + repeat, with the policy as the hint and the server's verdict as the error. */
export function NewPasswordFields({ uid, next, setNext, again, setAgain, problem, readOnly, firstRef }: {
  uid: string; next: string; setNext: (v: string) => void; again: string; setAgain: (v: string) => void;
  problem: { field: "next" | "again"; message: string } | null; readOnly: boolean; firstRef?: React.Ref<HTMLInputElement>;
}) {
  const { t } = useI18n();
  return (
    <>
      <FormField id={`${uid}-next`} label={t("issuer.firstPassword.newLabel")} hint={t("issuer.firstPassword.hint")} error={problem?.field === "next" ? problem.message : undefined}>
        <Input
          ref={firstRef}
          id={`${uid}-next`}
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          aria-invalid={problem?.field === "next" || undefined}
          aria-describedby={describedBy(`${uid}-next`, true, problem?.field === "next")}
          readOnly={readOnly}
          className="max-sm:h-11"
        />
      </FormField>
      <FormField id={`${uid}-again`} label={t("issuer.firstPassword.confirmLabel")} error={problem?.field === "again" ? problem.message : undefined}>
        <Input
          id={`${uid}-again`}
          type="password"
          autoComplete="new-password"
          value={again}
          onChange={(e) => setAgain(e.target.value)}
          aria-invalid={problem?.field === "again" || undefined}
          aria-describedby={describedBy(`${uid}-again`, false, problem?.field === "again")}
          readOnly={readOnly}
          className="max-sm:h-11"
        />
      </FormField>
    </>
  );
}

/** The policy problem a server answer names, as a message for the new-password field. */
export function policyMessage(t: (k: MessageKey) => string, p: Problem): string | null {
  if (p.code !== "password_policy") return null;
  const rule = p.fields?.[0];
  const known = ["too_short", "too_long", "same_as_username", "same_as_initial", "same_as_current"] as const;
  const match = known.find((k) => k === rule);
  return match ? t(`issuer.policy.${match}`) : t("issuer.errors.password_policy");
}

function FirstPassword({ onChange, off }: { onChange: OnChange; off: boolean }) {
  const { t } = useI18n();
  const uid = useId();
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [fieldProblem, setFieldProblem] = useState<{ field: "next" | "again"; message: string } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    if ([...next].length < 12) {
      setFieldProblem({ field: "next", message: t("issuer.policy.too_short") });
      first.current?.focus();
      return;
    }
    if (next !== again) {
      setFieldProblem({ field: "again", message: t("issuer.firstPassword.mismatch") });
      document.getElementById(`${uid}-again`)?.focus();
      return;
    }
    setFieldProblem(null);
    setBusy(true);
    try {
      const result = await changePassword(next);
      if ("stage" in result) onChange(result);
    } catch (err) {
      const p = problemOf(err);
      const message = policyMessage(t, p);
      if (message) {
        setFieldProblem({ field: "next", message });
        first.current?.focus();
      } else if (p.code === "unauthorised") {
        onChange({ stage: "signed_out" }, "step_expired");
      } else setProblem(p);
    }
    setBusy(false);
  }

  return (
    <StepPage title={t("issuer.firstPassword.title")} lead={t("issuer.firstPassword.intro")} step={off ? undefined : { n: 1, total: 2 }} footer={<CancelSignIn onDone={onChange} />}>
      {off && <TestSwitchNotice />}
      {problem && <StepError problem={problem} />}
      <form onSubmit={submit} noValidate className="card-civic flex flex-col gap-6 p-4 sm:p-6">
        <NewPasswordFields
          uid={uid} next={next} again={again} readOnly={busy} problem={fieldProblem} firstRef={first}
          setNext={(v) => { setNext(v); setFieldProblem(null); }} setAgain={(v) => { setAgain(v); setFieldProblem(null); }}
        />
        <div>
          <Button type="submit" aria-busy={busy || undefined} className="max-sm:h-11">
            <Busy busy={busy} idle={t("issuer.firstPassword.submit")} working={t("issuer.firstPassword.submitting")} />
          </Button>
        </div>
      </form>
    </StepPage>
  );
}

function Enrol({ onChange }: { onChange: OnChange }) {
  const { t } = useI18n();
  const uid = useId();
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [loadProblem, setLoadProblem] = useState<Problem | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    totpSetup().then(
      (s) => { if (alive) setSetup(s); },
      (err: unknown) => {
        if (!alive) return;
        const p = problemOf(err);
        if (p.code === "unauthorised") onChange({ stage: "signed_out" }, "step_expired");
        else setLoadProblem(p);
      },
    );
    return () => { alive = false; };
  }, [onChange]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    if (!sixDigits(code)) {
      setEmpty(true);
      input.current?.focus();
      return;
    }
    setBusy(true);
    try {
      onChange(await totpConfirm(code.replace(/\s/g, "")));
    } catch (err) {
      const p = problemOf(err);
      setCode("");
      if (p.code === "unauthorised") {
        setBusy(false);
        onChange({ stage: "signed_out" }, "step_expired");
        return;
      }
      setProblem(p);
      input.current?.focus();
    }
    setBusy(false);
  }

  return (
    <StepPage title={t("issuer.enrol.title")} lead={t("issuer.enrol.intro")} step={{ n: 2, total: 2 }} footer={<CancelSignIn onDone={onChange} />}>
      {loadProblem && <StepError problem={loadProblem} />}
      {problem && <StepError problem={problem} />}
      <form onSubmit={submit} noValidate className="card-civic flex flex-col gap-6 p-4 sm:p-6">
        <ol className="flex list-decimal flex-col gap-6 pl-6 marker:font-bold">
          <li className="pl-1">{t("issuer.enrol.step1")}</li>
          <li className="pl-1">
            <div className="flex flex-col gap-3">
            <span>{t("issuer.enrol.step2")}</span>
            {setup ? (
              <>
                {/* The QR code is generated by this app's server from the otpauth URI alone. */}
                {/* eslint-disable-next-line @next/next/no-img-element -- a data URL, nothing to optimise */}
                <img src={setup.qrDataUrl} alt={t("issuer.enrol.qrAlt")} width={200} height={200} className="size-[200px] rounded-xs border border-line-strong bg-white" />
                <div className="flex flex-col gap-1.5">
                  <span className="text-sm text-ink-2">{t("issuer.enrol.manual")}</span>
                  <MonoValue value={setup.secret.replace(/(.{4})/g, "$1 ").trim()} what={t("issuer.enrol.keyLabel")} />
                </div>
              </>
            ) : !loadProblem && (
              <div aria-busy="true">
                <p role="status" className="sr-only">{t("issuer.enrol.loading")}</p>
                <Skeleton className="size-[200px] rounded-xs" />
              </div>
            )}
            </div>
          </li>
          <li className="pl-1">
            <FormField id={`${uid}-code`} label={t("issuer.enrol.step3")} error={empty && !sixDigits(code) ? t("issuer.code.empty") : undefined}>
              <CodeInput
                id={`${uid}-code`}
                inputRef={input}
                value={code}
                onChange={(v) => { setCode(v); setEmpty(false); }}
                invalid={(empty && !sixDigits(code)) || (refusedCode(problem) && !code)}
                describedBy={describedBy(`${uid}-code`, false, empty && !sixDigits(code))}
                readOnly={busy || !setup}
              />
            </FormField>
          </li>
        </ol>
        <div>
          <Button type="submit" aria-busy={busy || undefined} disabled={!setup} className="max-sm:h-11">
            <Busy busy={busy} idle={t("issuer.enrol.submit")} working={t("issuer.enrol.submitting")} />
          </Button>
        </div>
      </form>
    </StepPage>
  );
}
