"use client";

/**
 * Warns before the office session ends (audit 2026-11-28, finding 5; WCAG 2.2.1 Timing Adjustable).
 *
 * The server ends a session 30 minutes after its last renewal (idle) and 8 hours after it became
 * active (absolute, never extended); src/lib/server/auth/sessions.ts. Every office call renews the
 * idle time, but the server writes it at most once a minute, so the client cannot know the end
 * exactly from its own calls. So:
 *   - The client keeps the time of its last successful office call (lastOfficeCallAt). The idle end
 *     is at least that time + 30 minutes - 65 seconds (the once-a-minute write, and the request's
 *     travel). A timer (no polling) fires two minutes before the earliest possible end.
 *   - Only then, and once on mounting, the session is PEEKED (GET /api/issuer/session?peek=1): the
 *     server's own seconds left, read without renewing anything. If another tab's work renewed it,
 *     the timer is set again and nothing is shown.
 *   - Two minutes before the idle end: a dialog, "Stay signed in" (one normal session read, which
 *     renews; then a peek confirms the time went up) or "Sign out". Escape counts as "Stay signed
 *     in": the person is there and chose to dismiss it. Typing in a form does NOT renew; only a click
 *     or a real office request does.
 *   - Two minutes before the 8-hour end: a dialog that says it cannot be extended, when it ends, and
 *     that what is typed stays on the page. "Continue working" (or Escape) only closes it.
 *   - The time left is shown as text but not announced each second: the dialog is announced once on
 *     opening, and a status line speaks once more at 30 seconds.
 *   - At the end (after one more peek, in case another tab renewed it) `onEnded` tells the gate,
 *     which keeps the page hidden behind the sign-in.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { StaffSessionPeek } from "@/lib/api-types";
import { getStaffSession, lastOfficeCallAt, peekStaffSession } from "@/lib/client/api";
import { useOffice } from "./chamber";

/** Why the office session ended, as the sign-in then explains it. */
export type SessionEnd = "idle" | "absolute" | "not_renewed" | "ended";

const WARN_MS = 2 * 60_000;
const IDLE_MS = 30 * 60_000;
/** The server renews at most once a minute; 5 seconds more for the request's travel. */
const TOUCH_SLACK_MS = 65_000;
/** A peek that finds more than this left reschedules instead of warning. */
const RESCHEDULE_MARGIN_MS = 5_000;
/** One more announcement when this much is left. */
const LAST_CALL_MS = 30_000;

interface Ends { idleEnd: number; absEnd: number }
interface Warning { kind: "idle" | "absolute"; deadline: number; open: boolean }

export function SessionWatch({ username, expiresAt, onEnded, onSignOut }: {
  username: string;
  /** The session's absolute end as the sign-in answer gave it; used only until the first peek answers. */
  expiresAt?: string;
  onEnded: (why: SessionEnd) => void;
  onSignOut: () => void;
}) {
  const { t, dateTime } = useI18n();
  const { locked } = useOffice();
  const [warning, setWarning] = useState<Warning | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [lastCall, setLastCall] = useState(false);
  const ends = useRef<Ends | null>(null);
  /** The next check (no warning standing). */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The standing warning's deadline. */
  const deadlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warningRef = useRef<Warning | null>(null);
  useEffect(() => { warningRef.current = warning; }, [warning]);
  const actionRef = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  /** Opened with 30 seconds or less left: the opening announcement says it all, no second one. */
  const lastCallSpent = useRef(false);
  const ended = useRef(false);

  const end = useCallback((why: SessionEnd) => {
    if (ended.current) return;
    ended.current = true;
    if (timer.current) clearTimeout(timer.current);
    if (deadlineTimer.current) clearTimeout(deadlineTimer.current);
    onEnded(why);
  }, [onEnded]);

  /** A peek's answer as end times on this browser's clock; null (and the session ended) when it is not ours and active. */
  const read = useCallback((peek: StaffSessionPeek, why: SessionEnd): Ends | null => {
    if (peek.stage !== "active" || peek.username !== username || peek.idleSeconds === undefined || peek.absoluteSeconds === undefined) {
      end(why);
      return null;
    }
    const at = Date.now();
    ends.current = { idleEnd: at + peek.idleSeconds * 1000, absEnd: at + peek.absoluteSeconds * 1000 };
    return ends.current;
  }, [end, username]);

  const schedule = useCallback((at: number, run: () => void) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(run, Math.max(0, at - Date.now()));
  }, []);

  /** The latest `check`, for the timers it sets for itself. */
  const checkRef = useRef<() => Promise<void>>(async () => undefined);

  /** Decides from what is known; asks the server only when the end may be near. */
  const check = useCallback(async () => {
    if (!alive.current || ended.current) return;
    const known = ends.current;
    const lastCallAt = lastOfficeCallAt();
    const idleEnd = Math.max(known?.idleEnd ?? 0, lastCallAt ? lastCallAt + IDLE_MS - TOUCH_SLACK_MS : 0);
    const fallbackAbs = expiresAt ? Date.parse(expiresAt) : Number.POSITIVE_INFINITY;
    const absEnd = known?.absEnd ?? fallbackAbs;
    const soonest = Math.min(idleEnd || Number.POSITIVE_INFINITY, absEnd);
    if (Number.isFinite(soonest) && soonest - Date.now() > WARN_MS) {
      schedule(soonest - WARN_MS, () => void checkRef.current());
      return;
    }
    let fresh: Ends | null;
    try {
      fresh = read(await peekStaffSession(), "ended");
    } catch {
      // The server cannot be asked: warn from the earliest end this browser can be sure of.
      fresh = { idleEnd: idleEnd || Date.now() + WARN_MS, absEnd };
    }
    if (!fresh || !alive.current) return;
    const deadline = Math.min(fresh.idleEnd, fresh.absEnd);
    if (deadline - Date.now() > WARN_MS + RESCHEDULE_MARGIN_MS) {
      schedule(deadline - WARN_MS, () => void checkRef.current());
      return;
    }
    setFailed(false);
    setLastCall(false);
    lastCallSpent.current = deadline - Date.now() <= LAST_CALL_MS;
    setNow(Date.now());
    setWarning({ kind: fresh.absEnd <= fresh.idleEnd ? "absolute" : "idle", deadline, open: true });
  }, [expiresAt, read, schedule]);
  useEffect(() => { checkRef.current = check; }, [check]);

  // Once on mounting: the server's own times (the sign-in's absolute end may be on another clock).
  useEffect(() => {
    alive.current = true;
    ended.current = false;
    let cancelled = false;
    peekStaffSession().then(
      (peek) => { if (!cancelled && read(peek, "ended")) void check(); },
      () => { if (!cancelled) void check(); },
    );
    // A tab coming back to the front may have slept through its timer.
    const visible = () => { if (document.visibilityState === "visible" && !warningRef.current) void check(); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      cancelled = true;
      alive.current = false;
      document.removeEventListener("visibilitychange", visible);
      if (timer.current) clearTimeout(timer.current);
      if (deadlineTimer.current) clearTimeout(deadlineTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount
  }, []);

  // While a warning stands: the deadline, and (only while the dialog is open) the clock shown in it.
  useEffect(() => {
    if (!warning) return;
    const atDeadline = async () => {
      // Another tab may have renewed it in the last two minutes.
      try {
        const fresh = read(await peekStaffSession(), warning.kind);
        if (!fresh) return;
        if (Math.min(fresh.idleEnd, fresh.absEnd) - Date.now() > RESCHEDULE_MARGIN_MS) {
          setWarning(null);
          void check();
          return;
        }
      } catch {
        // Unreachable: the server's own deadline has passed; the session is over by its count.
      }
      end(warning.kind);
    };
    if (timer.current) clearTimeout(timer.current);
    deadlineTimer.current = setTimeout(() => void atDeadline(), Math.max(0, warning.deadline + 1000 - Date.now()));
    const tick = warning.open
      ? setInterval(() => {
        const at = Date.now();
        setNow(at);
        if (warning.deadline - at <= LAST_CALL_MS && !lastCallSpent.current) {
          lastCallSpent.current = true;
          setLastCall(true);
        }
      }, 1000)
      : null;
    return () => {
      if (deadlineTimer.current) clearTimeout(deadlineTimer.current);
      if (tick) clearInterval(tick);
    };
  }, [warning, read, check, end]);

  async function stay() {
    if (busy || !warning) return;
    const before = warning.deadline;
    setBusy(true);
    setFailed(false);
    try {
      // A normal read renews the 30 minutes (last_seen_at is long stale by now) ...
      const session = await getStaffSession();
      if (session.stage !== "active" || session.account?.username !== username) {
        end("not_renewed");
        return;
      }
      // ... and a peek confirms it really did.
      const fresh = read(await peekStaffSession(), "not_renewed");
      if (!fresh) return;
      if (fresh.idleEnd <= before + RESCHEDULE_MARGIN_MS && fresh.absEnd > fresh.idleEnd) {
        end("not_renewed");
        return;
      }
      setWarning(null);
      void check();
    } catch {
      setFailed(true);
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  if (!warning) return null;

  const left = Math.max(0, warning.deadline - now);
  const minutes = Math.floor(left / 60_000);
  const seconds = Math.floor((left % 60_000) / 1000);
  const leftText = minutes > 0 ? t("issuer.sessionWatch.leftMinutes", { m: minutes, s: seconds }) : t("issuer.sessionWatch.leftSeconds", { s: seconds });
  const time = dateTime(new Date(warning.deadline).toISOString());
  const absolute = warning.kind === "absolute";

  return (
    <AlertDialog
      open={warning.open}
      onOpenChange={(open, details) => {
        if (open) return;
        // Escape: the person is here. Idle: the same as "Stay signed in". Absolute: only closes.
        if (details.reason === "escape-key") {
          if (absolute) setWarning((w) => (w ? { ...w, open: false } : w));
          else void stay();
        }
      }}
    >
      <AlertDialogContent
        initialFocus={actionRef}
        className="gap-6 rounded-md border-t-8 border-caution p-6 shadow-lg ring-0 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md"
      >
        <AlertDialogHeader className="place-items-start gap-2 text-left">
          <AlertDialogTitle className="text-lg leading-6 font-bold text-ink">
            {t(absolute ? "issuer.sessionWatch.absoluteTitle" : "issuer.sessionWatch.idleTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription render={<div />} className="flex flex-col gap-2 text-base text-ink-2">
            <p>{t(absolute ? "issuer.sessionWatch.absoluteText" : "issuer.sessionWatch.idleText", { time })}</p>
            {absolute && <p>{t("issuer.sessionWatch.absoluteKept")}</p>}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {/* Shown, not announced: a screen reader hears it when it reads the dialog, not every second. */}
        <p className="text-base font-bold text-ink tabular-nums">{leftText}</p>
        <p role="status" className="sr-only">{lastCall ? t("issuer.sessionWatch.lastCall") : ""}</p>
        {failed && <p role="alert" className="text-base font-semibold text-danger-ink">{t("issuer.sessionWatch.renewFailed")}</p>}
        <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-0 bg-transparent p-0">
          <Button variant="secondary" onClick={onSignOut} disabled={locked || busy}>{t("issuer.office.signOut")}</Button>
          {absolute ? (
            <Button ref={actionRef} variant="default" onClick={() => setWarning((w) => (w ? { ...w, open: false } : w))}>
              {t("issuer.sessionWatch.continue")}
            </Button>
          ) : (
            <Button ref={actionRef} variant="default" onClick={() => void stay()} aria-busy={busy || undefined}>
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
              {busy ? t("issuer.sessionWatch.staying") : t("issuer.sessionWatch.stay")}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
