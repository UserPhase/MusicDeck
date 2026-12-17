import { downloadTransaction, readDownload } from "./offlineDatabase";
const HINT = "musicdeck:downloads-owner";
const PROFILE_HINT = "musicdeck:offline-profile";
const KEY = "device:downloads-owner";
let ownerWrite = Promise.resolve();

export interface OfflineProfile {
  id: string;
  username?: string;
  displayName?: string;
}

/** Synchronous local hint lookup for initial offline hydration; never a server credential. */
export function rememberedDownloadOwnerSync(): string | null {
  try { return localStorage.getItem(HINT); } catch { return null; }
}

/** Lightweight display metadata for the remembered local offline profile; never a server credential. */
export function rememberedOfflineProfile(): OfflineProfile | null {
  try {
    const raw = localStorage.getItem(PROFILE_HINT);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string" || !parsed.id) return null;
    return {
      id: parsed.id,
      username: typeof parsed.username === "string" ? parsed.username : undefined,
      displayName: typeof parsed.displayName === "string" ? parsed.displayName : undefined,
    };
  } catch {
    return null;
  }
}

export function rememberOfflineProfile(profile: OfflineProfile | null): void {
  try {
    if (profile?.id) {
      localStorage.setItem(PROFILE_HINT, JSON.stringify({
        id: String(profile.id),
        username: profile.username,
        displayName: profile.displayName,
      }));
    } else {
      localStorage.removeItem(PROFILE_HINT);
    }
  } catch {
    /* Storage errors must never block sign-in or sign-out. */
  }
}

/** This selects locally saved files only; it is never a server session or credential. */
export async function rememberedDownloadOwner(): Promise<string | null> {
  try {
    const record = await readDownload<{ value: string | null }>("settings", KEY);
    if (record) return record.value;
  } catch { /* Fall back to the local hint if IndexedDB is unavailable. */ }
  return rememberedDownloadOwnerSync();
}
export async function rememberDownloadOwner(owner: string | null): Promise<void> {
  try { if (owner) localStorage.setItem(HINT, owner); else localStorage.removeItem(HINT); } catch { /* IndexedDB also stores the local identity hint. */ }
  if (!owner) rememberOfflineProfile(null);
  ownerWrite = ownerWrite.then(() =>
    downloadTransaction<void>(["settings"], "readwrite", (tx) => {
      tx.objectStore("settings").put({ key: KEY, owner: "__device__", value: owner });
    })
  ).catch(() => { /* A storage error must never prevent sign-in or sign-out. */ });
  await ownerWrite;
}
