"use client";

/**
 * The door of the Chamber office. Asks the server where this browser's sign-in stands and shows the
 * step it is at (./sign-in); once signed in, frames the office pages: a sub-navigation band with
 * the pages the account's role may open and the account menu (who is signed in, chamber, role,
 * own account, sign out); and a notice per Registry (each chamber has its own), the chain or the
 * account database when one is down.
 *
 * When the session ends on its own (any office call answers 401, or its time runs out; ./session-watch
 * warns two minutes before), the sign-in appears in place of the page, while the page itself stays
 * MOUNTED but `hidden` and `inert`, so what was typed in it survives (audit 2026-11-28, finding 5).
 * When the SAME account signs in again the page is shown as it was (focus back where it was, else on
 * its h1; reads that failed for want of a session made again, see OFFICE_RESUMED); another account gets a fresh
 * page (remounted, nothing of the previous person's input kept). Signing out by choice, from the
 * menu or from the warning, drops the page.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronDown, LogOut, Menu, TriangleAlert, UserRound } from "lucide-react";
import { FRAME, Notice, Page, PageHeader } from "@/components/shared/layout";
import { Tag } from "@/components/site/status-badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/i18n/provider";
import type { Health, OfficeErrorCode, Permission, StaffSession } from "@/lib/api-types";
import { OFFICE_SESSION_ENDED, getHealth, getStaff, getStaffSession, listPending, officeErrorCode, signOut } from "@/lib/client/api";
import { ISSUER_LIST } from "@/lib/licence/profile";
import { cn } from "@/lib/utils";
import { ChamberProvider, useOffice, type SignedIn } from "./chamber";
import { ErrorNotice, OFFICE_COUNTS_CHANGED, OFFICE_RESUMED, officeResumed, usePageTitle } from "./parts";
import { SessionWatch, type SessionEnd } from "./session-watch";
import { SignInFlow } from "./sign-in";

type Gate =
  | { state: "checking" }
  | { state: "failed"; error: OfficeErrorCode }
  | {
    state: "ready";
    session: StaffSession;
    /** Why the last session ended on its own (the sign-in says so); null otherwise. */
    ended: SessionEnd | null;
    /** A sign-in step (10 minutes) ran out or was ended: the first step says so. */
    stepExpired: boolean;
    /** The office page of the last signed-in account, kept mounted (hidden) while its session is over. */
    kept: Kept | null;
  };

/** `key` changes when another account signs in, so nothing of the previous person's page survives. */
interface Kept { account: SignedIn; key: number }

const signedInOf = (session: StaffSession): SignedIn | null =>
  session.stage === "active" && session.account
    ? { ...session.account, expiresAt: session.expiresAt, authenticatorOff: session.authenticatorOff === true }
    : null;

let keptKeys = 0;

/** Focuses the page's main heading (its h1), made focusable by script only. */
function focusHeading(root: HTMLElement | null) {
  const heading = root?.querySelector("h1");
  if (!(heading instanceof HTMLElement)) return;
  if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
  heading.focus();
}

/**
 * Closes the page's open dialogs and menus (Base UI portals them to <body>, outside the hidden
 * page): a modal left open would cover the sign-in and make it inert. Escape is what closes them.
 */
function closeOpenPopups() {
  for (let i = 0; i < 3 && document.querySelector("body > [data-base-ui-portal]"); i += 1) {
    const target = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  }
}

export function IssuerGate({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  const [gate, setGate] = useState<Gate>({ state: "checking" });
  const officeRef = useRef<HTMLDivElement>(null);
  /** What had focus in the page when its session ended; focused again when the same account is back. */
  const lastFocus = useRef<HTMLElement | null>(null);
  /** The page is on screen (kept in step by the effect below; set false at once by endSession). */
  const showingRef = useRef(false);

  const check = useCallback(async () => {
    try {
      const session = await getStaffSession();
      const account = signedInOf(session);
      setGate({ state: "ready", session, ended: null, stepExpired: false, kept: account ? { account, key: (keptKeys += 1) } : null });
    } catch (err) {
      setGate({ state: "failed", error: officeErrorCode(err) });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the session is asked of the server once, on entering
    void check();
  }, [check]);

  /** The session is over (a 401, or its time ran out): the page stays, hidden, under the sign-in. */
  const endSession = useCallback((why: SessionEnd) => {
    if (!showingRef.current) return;
    showingRef.current = false;
    // What had focus, unless it is in a dialog or menu (portalled to <body>; closed just below).
    const focused = document.activeElement;
    lastFocus.current = focused instanceof HTMLElement && focused !== document.body && !focused.closest("[data-base-ui-portal]") ? focused : null;
    closeOpenPopups();
    setGate((g) => (g.state === "ready" && g.session.stage === "active"
      ? { ...g, session: { stage: "signed_out", authenticatorOff: g.session.authenticatorOff }, ended: why, stepExpired: false }
      : g));
  }, []);

  // Any office call that finds the session gone: show the sign-in here, keeping the page's address and its input.
  useEffect(() => {
    const ended = () => endSession("ended");
    window.addEventListener(OFFICE_SESSION_ENDED, ended);
    return () => window.removeEventListener(OFFICE_SESSION_ENDED, ended);
  }, [endSession]);

  const onChange = useCallback((session: StaffSession, why?: "step_expired") => {
    setGate((g) => {
      const prior = g.state === "ready" ? g : null;
      const account = signedInOf(session);
      if (account) {
        // The same account again: its page comes back as it was. Anyone else: a fresh page.
        const same = prior?.kept && prior.kept.account.username === account.username;
        const kept = same && prior.kept ? { account, key: prior.kept.key } : { account, key: (keptKeys += 1) };
        return { state: "ready", session, ended: null, stepExpired: false, kept };
      }
      return {
        state: "ready",
        session,
        ended: session.stage === "signed_out" && !why ? prior?.ended ?? null : null,
        stepExpired: why === "step_expired",
        kept: prior?.kept ?? null,
      };
    });
  }, []);

  /** Signing out by choice: the page and everything typed in it go. */
  const signOutByChoice = useCallback(async () => {
    await signOut().catch(() => undefined);
    lastFocus.current = null;
    setGate({ state: "ready", session: { stage: "signed_out" }, ended: null, stepExpired: false, kept: null });
  }, []);

  const showing = gate.state === "ready" && gate.kept !== null && signedInOf(gate.session)?.username === gate.kept.account.username;

  // Back from a sign-in (React has already removed `hidden` and `inert`): focus where it was, and
  // when that is gone (a menu item, a dialog, a notice replaced by its reload), the page's heading.
  // After the SAME account's return, reads that failed for want of a session are made again.
  const wasShown = useRef(false);
  useEffect(() => {
    showingRef.current = showing;
    if (!showing) return;
    const resumed = wasShown.current;
    wasShown.current = true;
    const el = lastFocus.current;
    lastFocus.current = null;
    if (!resumed) return;
    if (el?.isConnected) el.focus();
    if (document.activeElement !== el) focusHeading(officeRef.current);
    officeResumed();
    // A reload replaces its error notice; if focus was in it, it would fall to <body>.
    const timer = window.setTimeout(() => {
      if (document.activeElement === document.body || document.activeElement === null) focusHeading(officeRef.current);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [showing]);

  if (gate.state === "checking") return <GateSkeleton />;

  if (gate.state === "failed") {
    return (
      <Page>
        <PageHeader title={t("issuer.office.title")} />
        <ErrorNotice
          title={t("issuer.office.sessionFailedTitle")}
          code={gate.error}
          className="max-w-[68ch]"
          actions={<Button variant="secondary" size="sm" onClick={() => { setGate({ state: "checking" }); void check(); }}>{t("common.action.retry")}</Button>}
        />
      </Page>
    );
  }

  const { session, kept } = gate;
  // Shown: the current account's page. Hidden and inert: the page of a session that ended, kept
  // for the same account's return; nothing of it can be seen, focused or read meanwhile.
  const account = kept?.account;
  return (
    <>
      {kept && account && (
        <div key={kept.key} ref={officeRef} hidden={!showing} inert={!showing} className="contents">
          <ChamberProvider account={account}>
            <OfficeNav shown={showing} onSignOut={() => void signOutByChoice()} />
            <OfficeNotices />
            {children}
            {showing && (
              <SessionWatch
                username={account.username}
                expiresAt={account.expiresAt}
                onEnded={endSession}
                onSignOut={() => void signOutByChoice()}
              />
            )}
          </ChamberProvider>
        </div>
      )}
      {!showing && (
        <SignInFlow session={session} ended={gate.ended} stepExpired={gate.stepExpired} kept={kept !== null} onChange={onChange} />
      )}
    </>
  );
}

/**
 * Shows the page only to a role that has `permission`; otherwise a short notice (the links in the
 * band lead on). The API refuses the page's calls regardless.
 */
export function RoleGate({ permission, children }: { permission: Permission; children: React.ReactNode }) {
  const { t } = useI18n();
  const { may, account } = useOffice();
  const allowed = may(permission);
  // A refused page names nothing of what it would have shown: its tab says only that it is refused.
  usePageTitle(allowed ? null : t("issuer.office.notForRoleTitle"));
  if (allowed) return <>{children}</>;
  return (
    <Page>
      <PageHeader title={t("issuer.office.notForRoleTitle")} lead={t("issuer.office.notForRoleText", { role: t(`issuer.role.${account.role}`) })} />
    </Page>
  );
}

/** The office's shape while it opens. */
export function GateSkeleton() {
  const { t } = useI18n();
  return (
    <Page>
      <div aria-busy="true" className="flex flex-col gap-3">
        <p role="status" className="sr-only">{t("issuer.office.checking")}</p>
        <Skeleton className="h-10 w-64 rounded-xs" />
        <Skeleton className="h-5 w-96 max-w-full rounded-xs" />
      </div>
    </Page>
  );
}

/**
 * How many waiting actions this account could decide: licence proposals of others (registrars) and
 * account changes it may approve (administrators: not its own, not about itself). Read on entering
 * each office page and whenever a screen says something was proposed or decided. A failed read
 * shows no count; the pages themselves are the authority.
 */
function useWaitingCounts(): { approvals: number; staff: number } {
  const pathname = usePathname();
  const { may, account } = useOffice();
  const [counts, setCounts] = useState({ approvals: 0, staff: 0 });
  const decides = may("pending.propose");
  const manages = may("staff.manage");
  useEffect(() => {
    let alive = true;
    let failed = false;
    const read = async () => {
      failed = false;
      const none = () => { failed = true; return 0; };
      const [approvals, staff] = await Promise.all([
        decides
          ? listPending().then((list) => list.filter((a) => a.state === "pending" && a.proposedBy.username !== account.username).length, none)
          : 0,
        manages
          ? getStaff().then((o) => o.actions.filter((a) => a.state === "pending" && a.proposedBy.username !== account.username && a.target.username !== account.username).length, none)
          : 0,
      ]);
      if (alive) setCounts({ approvals, staff });
    };
    void read();
    const again = () => void read();
    // A read that found the session gone is made again once the same account is back.
    const resumed = () => { if (failed) void read(); };
    window.addEventListener(OFFICE_COUNTS_CHANGED, again);
    window.addEventListener(OFFICE_RESUMED, resumed);
    return () => { alive = false; window.removeEventListener(OFFICE_COUNTS_CHANGED, again); window.removeEventListener(OFFICE_RESUMED, resumed); };
  }, [pathname, decides, manages, account.username]);
  return counts;
}

/**
 * The number beside a page's name in the band, followed by words for screen readers only, so the
 * link's name holds its visible text in order: "Approvals 1 waiting for you" (WCAG 2.5.3).
 */
function NavCount({ n }: { n: number }) {
  const { t } = useI18n();
  if (n <= 0) return null;
  return (
    <>
      <span className="inline-flex"><Tag tone="caution" className="tabular-nums">{n}</Tag></span>
      <span className="sr-only"> {n === 1 ? t("issuer.office.navWaitingOne") : t("issuer.office.navWaiting")}</span>
    </>
  );
}

/**
 * The office's own toolbar: a bordered grey bar inside the page frame, set 16px below a hairline
 * under the header, so it reads as the office's and not as a second row of the site's menu. The
 * pages this role may open are bold blue links, the current one with a 4px bar (under 640px, one
 * menu named after the open page); at the right, the account menu.
 */
function OfficeNav({ shown, onSignOut }: { shown: boolean; onSignOut: () => void }) {
  const { t } = useI18n();
  const pathname = usePathname();
  const { may, account } = useOffice();
  const waiting = useWaitingCounts();
  const all: { href: string; label: string; current: boolean; show: boolean; count?: number }[] = [
    { href: "/issuer", label: t("issuer.office.nav.register"), current: pathname === "/issuer" || pathname.startsWith("/issuer/licences"), show: may("licences.read") },
    { href: "/issuer/new", label: t("issuer.office.nav.issue"), current: pathname.startsWith("/issuer/new"), show: may("pending.issue") },
    { href: "/issuer/batch", label: t("issuer.office.nav.batch"), current: pathname.startsWith("/issuer/batch"), show: may("pending.issue") },
    { href: "/issuer/approvals", label: t("issuer.office.nav.approvals"), current: pathname.startsWith("/issuer/approvals"), show: may("pending.read"), count: waiting.approvals },
    { href: "/issuer/staff", label: t("issuer.office.nav.staff"), current: pathname.startsWith("/issuer/staff"), show: may("staff.manage"), count: waiting.staff },
    { href: "/issuer/audit", label: t("issuer.office.nav.audit"), current: pathname.startsWith("/issuer/audit"), show: may("audit.read") },
  ];
  const items = all.filter((i) => i.show);
  const active = items.find((i) => i.current);

  // Mark the document while the signed-in office is on screen: the footer drops its public directory.
  useEffect(() => {
    if (!shown) return;
    document.documentElement.dataset.office = "signed-in";
    return () => { delete document.documentElement.dataset.office; };
  }, [shown]);

  return (
    <div className={cn(FRAME, "no-print border-t border-line pt-4")}>
      <div className="flex items-center justify-between gap-4 rounded-md border border-line-strong bg-sunken pr-1 pl-4 sm:pr-2">
        <nav aria-label={t("issuer.office.navLabel")} className="min-w-0">
          {/* Under 640px the pages fold into one menu, named after the page that is open. */}
          <div className="sm:hidden">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={(
                  <button type="button" className="inline-flex min-h-12 max-w-full cursor-pointer items-center gap-2 text-base font-bold text-ink-deep">
                    <Menu strokeWidth={1.75} aria-hidden="true" className="size-5 shrink-0" />
                    <span className="truncate">{active?.label ?? t("issuer.office.navLabel")}</span>
                    <NavCount n={items.reduce((sum, i) => sum + (i.count ?? 0), 0)} />
                    <ChevronDown strokeWidth={1.75} aria-hidden="true" className="size-4 shrink-0" />
                  </button>
                )}
              />
              <DropdownMenuContent align="start" className="w-64 rounded-sm bg-surface p-1 text-ink shadow-lg ring-1 ring-line-strong">
                <DropdownMenuGroup>
                  {items.map((item) => (
                    <DropdownMenuItem
                      key={item.href}
                      render={<Link href={item.href} aria-current={item.current ? "page" : undefined} />}
                      className={cn(
                        "min-h-11 rounded-none border-l-4 border-transparent px-3 text-base text-brand",
                        item.current && "border-brand font-bold text-ink-deep",
                      )}
                    >
                      {item.label}
                      <NavCount n={item.count ?? 0} />
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <ul role="list" className="flex items-center gap-8 max-sm:hidden">
            {items.map((item) => (
              <li key={item.href} className="shrink-0">
                <Link
                  href={item.href}
                  aria-current={item.current ? "page" : undefined}
                  className={cn(
                    "relative inline-flex min-h-12 items-center gap-2 text-base font-bold whitespace-nowrap text-brand hover:text-brand-ink hover:underline hover:decoration-1 hover:underline-offset-[0.15em]",
                    item.current && "text-ink-deep after:absolute after:inset-x-0 after:bottom-0 after:h-1 after:bg-brand hover:no-underline",
                  )}
                >
                  {item.label}
                  <NavCount n={item.count ?? 0} />
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <AccountMenu onSignOut={onSignOut} />
      </div>
      {/* The local test setting DEV_NO_AUTHENTICATOR: said on every office page while it is on. */}
      {account.authenticatorOff && (
        <p className="mt-2 flex items-start gap-2 text-sm font-semibold text-caution-ink">
          <TriangleAlert strokeWidth={1.75} aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t("issuer.testSwitch.officeLine")}
        </p>
      )}
    </div>
  );
}

/** Who is signed in (name, role, chamber), their account page, and signing out. */
function AccountMenu({ onSignOut }: { onSignOut: () => void }) {
  const { t, dateTime } = useI18n();
  const { account, locked } = useOffice();
  const chamber = t(`common.issuer.${account.chamber}.name`);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button variant="ghost" size="sm" className="shrink-0 max-sm:h-11" aria-label={t("issuer.office.accountMenu", { name: account.displayName })}>
            <UserRound data-icon="inline-start" strokeWidth={1.75} />
            <span className="max-w-40 truncate max-md:hidden">{account.displayName}</span>
            <ChevronDown data-icon="inline-end" strokeWidth={1.75} />
          </Button>
        )}
      />
      <DropdownMenuContent align="end" className="w-72 rounded-sm bg-surface p-0 text-ink shadow-lg ring-1 ring-line-strong">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex flex-col gap-0.5 px-4 py-3 text-sm text-ink-2">
            <span className="type-caption text-ink-3">{t("issuer.office.signedInAs")}</span>
            <span className="text-base font-bold text-ink">{account.displayName}</span>
            <span className="hash text-ink-2" translate="no">{account.username}</span>
            <span>{t("issuer.office.roleAt", { role: t(`issuer.role.${account.role}`), chamber })}</span>
            {account.expiresAt && <span className="type-caption text-ink-3">{t("issuer.account.sessionEnds")}: {dateTime(account.expiresAt)}</span>}
            {account.authenticatorOff && <span className="type-caption font-semibold text-caution-ink">{t("issuer.testSwitch.menuLine")}</span>}
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="m-0 bg-line" />
        <DropdownMenuGroup className="p-1">
          <DropdownMenuItem render={<Link href="/issuer/account" />} className="min-h-11 rounded-xs px-3 text-base text-brand">
            {t("issuer.office.yourAccount")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onSignOut} disabled={locked} className="min-h-11 rounded-xs px-3 text-base text-brand">
            <LogOut strokeWidth={1.75} aria-hidden="true" />
            {t("issuer.office.signOut")}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A chamber's Registry, the chain or the account database not answering: above every office page. */
function OfficeNotices() {
  const { t } = useI18n();
  const { chamber } = useOffice();
  const pathname = usePathname();
  const [health, setHealth] = useState<Health | null>(null);
  const [checking, setChecking] = useState(false);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      setHealth(await getHealth());
    } catch {
      setHealth({ registries: { oik: false, omk: false }, chain: false, chainMatches: false, profiles: { oik: null, omk: null }, wallets: { oik: null, omk: null }, database: true, problems: [] });
    }
    setChecking(false);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- health is re-read on entering each office page
    void check();
  }, [check, pathname]);

  // One notice per problem: the account's own chamber's Registry, then the chain, then the account database.
  const problems: { key: string; title: string; help: string }[] = [];
  for (const issuer of ISSUER_LIST.filter((i) => i.id === chamber)) {
    if (health && !health.registries[issuer.id]) {
      problems.push({
        key: issuer.id,
        title: t("issuer.health.registryDownTitle", { chamber: t(`common.issuer.${issuer.id}.name`) }),
        help: t("issuer.health.registryHelp", { chamber: t(`common.issuer.${issuer.id}.name`) }),
      });
    }
  }
  if (health && !health.chain) problems.push({ key: "chain", title: t("common.state.chainDown"), help: t("issuer.health.chainHelp") });
  else if (health && !health.chainMatches) problems.push({ key: "chain", title: t("issuer.health.wrongChainTitle"), help: t("issuer.health.wrongChainHelp") });
  if (health && !health.database) problems.push({ key: "database", title: t("issuer.health.databaseDownTitle"), help: t("issuer.errors.database_unavailable") });
  if (problems.length === 0) return null;

  return (
    <div className={cn(FRAME, "flex flex-col gap-3 pt-6 sm:pt-8")}>
      {problems.map((p, i) => (
        <Notice
          key={p.key}
          tone="danger"
          role="alert"
          title={p.title}
          className="max-w-[68ch]"
          actions={i === problems.length - 1 && (
            <Button variant="secondary" size="sm" onClick={() => void check()} aria-disabled={checking || undefined}>
              {checking && <Spinner data-icon="inline-start" aria-hidden="true" role={undefined} aria-label={undefined} />}
              {checking ? t("issuer.health.checking") : t("issuer.health.checkAgain")}
            </Button>
          )}
        >
          <p>{p.help}</p>
        </Notice>
      ))}
    </div>
  );
}
