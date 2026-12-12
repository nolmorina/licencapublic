"use client";

/**
 * Who is signed in to the office, and so which chamber it works for. A staff account belongs to
 * one chamber and acts only for it: the chamber comes from the session, never from the address or
 * a choice on screen (the server refuses any other chamber regardless).
 *
 * `useChamber()` keeps its earlier shape for the screens: `chamber`, and `locked` while a record
 * is being written (so a sign-out does not cut a write short in the screen's view).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { Permission, StaffSession } from "@/lib/api-types";
import { can } from "@/lib/api-types";
import { ISSUERS, type IssuerId } from "@/lib/licence/profile";

/** `authenticatorOff`: the local test setting DEV_NO_AUTHENTICATOR is on (from the server's session answer). */
export type SignedIn = Required<Pick<StaffSession, "account">>["account"] & { expiresAt?: string; authenticatorOff?: boolean };

interface OfficeState {
  account: SignedIn;
  chamber: IssuerId;
  /** What the signed-in role may do. The screens hide the rest; the API refuses it regardless. */
  may: (permission: Permission) => boolean;
  /** Kept for the screens that call it: a licence of another chamber is never shown, so there is nothing to follow. */
  follow: (chamber: IssuerId) => void;
  locked: boolean;
  setLocked: (locked: boolean) => void;
}

const OfficeContext = createContext<OfficeState | null>(null);

export function ChamberProvider({ account, children }: { account: SignedIn; children: React.ReactNode }) {
  const [locked, setLocked] = useState(false);
  const may = useCallback((permission: Permission) => can(account.role, permission), [account.role]);
  const follow = useCallback(() => undefined, []);
  const value = useMemo<OfficeState>(
    () => ({ account, chamber: account.chamber, may, follow, locked, setLocked }),
    [account, may, follow, locked],
  );
  return <OfficeContext.Provider value={value}>{children}</OfficeContext.Provider>;
}

export function useChamber(): OfficeState {
  const value = useContext(OfficeContext);
  if (!value) throw new Error("useChamber outside ChamberProvider");
  return value;
}

/** The signed-in account and its permissions. */
export const useOffice = useChamber;

/** Marks the office busy while `busy` is true (a record being written). */
export function useHoldChamber(busy: boolean) {
  const { setLocked } = useChamber();
  useEffect(() => {
    setLocked(busy);
    return () => setLocked(false);
  }, [busy, setLocked]);
}

/** An office path. The chamber is the session's; the argument is kept so existing calls read the same. */
export function officeHref(path: string, _chamber?: IssuerId): string {
  void _chamber;
  return path;
}

/** "OMK", "OIK". */
export const prefixOf = (chamber: IssuerId) => ISSUERS[chamber].numberPrefix;
