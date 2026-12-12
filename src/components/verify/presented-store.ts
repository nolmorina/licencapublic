/**
 * A credential file dropped on the home page travels to the verdict page through sessionStorage,
 * keyed by the TAR id it names. It stays there for the tab's lifetime so that "try again" and a
 * reload still check the file, and is removed when the visitor asks for a check without it.
 */
import type { CredentialFile } from "@/lib/licence/types";
import type { PresentedCredential } from "@/lib/licence/verify";

const key = (tarId: string) => `licenca.presented:${tarId}`;

export function storePresented(file: CredentialFile): void {
  try {
    window.sessionStorage.setItem(key(file.id), JSON.stringify({ version: file.version, data: file.data }));
  } catch {
    // Storage refused (private mode, quota): the verdict page then checks the register's record.
  }
}

export function readPresented(tarId: string): PresentedCredential | undefined {
  try {
    const raw = window.sessionStorage.getItem(key(tarId));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<PresentedCredential> | null;
    if (!parsed || typeof parsed.version !== "number" || !("data" in parsed)) return undefined;
    return { version: parsed.version, data: parsed.data };
  } catch {
    return undefined;
  }
}

export function clearPresented(tarId: string): void {
  try {
    window.sessionStorage.removeItem(key(tarId));
  } catch {
    // Nothing to clear.
  }
}
