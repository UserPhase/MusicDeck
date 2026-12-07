import { tasteProfileStore } from '../services/TasteProfileStore';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  login as authenticate,
} from "../api/auth";

import {
  clearAuthSession,
  getAuthSession,
} from "../api/session";
import { artistOverviewQueryClient } from "../api/artistOverviewQuery";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { offlineAuditor } from "../services/storage/OfflineAuditor";
import { rememberedDownloadOwner, rememberDownloadOwner } from "../services/storage/offlineIdentity";
import { playlistCommands } from "../services/playlists/PlaylistCommandStore";
import { isAndroidTauriRuntime, openAndroidServerSetup } from "../services/desktop/desktopRuntime";


/** @typedef {{ id: string, username?: string, role: "admin" | "user", externalSearchEnabled?: boolean, acquisitionEnabled?: boolean, [key: string]: unknown }} AuthSession */
/** @typedef {"loading" | "checking-with-downloads" | "reconnecting" | "downloads-only" | "authenticated" | "unauthenticated"} AuthStatus */
/** @typedef {{ status: AuthStatus, session: AuthSession | null, isAuthenticated: boolean, isLoading: boolean, isReconnecting: boolean, gatewayAccessBlocked: boolean, signIn(username: string, password: string, options?: { rememberMe?: boolean }): Promise<void>, signOut(): Promise<void>, updateSession(user: AuthSession): void }} AuthState */
const AuthContext =
  createContext(/** @type {AuthState | null} */ (null));


export function AuthProvider({
  children,
}) {
  const [status, setStatus] =
    useState("loading");

  const [session, setSession] =
    useState(null);
  const [gatewayAccessBlocked, setGatewayAccessBlocked] = useState(false);
  const stopStartup = useRef(null);


  useEffect(() => {
    const android = isAndroidTauriRuntime();
    let cancelled = false;
    let settled = false;
    let controller;
    let retry;
    let downloadFallback;
    let delay = 2000;
    let localDownloads;

    function stop() {
      settled = true;
      clearTimeout(retry);
      clearTimeout(downloadFallback);
      controller?.abort();
    }
    stopStartup.current = stop;

    function activateLocalDownloads() {
      localDownloads ??= (async () => {
        const owner = await rememberedDownloadOwner();
        if (cancelled || settled) return null;
        await offlineDownloadEngine.activate(owner, false);
        if (cancelled || settled) return null;
        offlineAuditor.reset();
        playlistCommands.activate(null); tasteProfileStore.activate(null);
        return owner;
      })().catch(() => null);
      return localDownloads;
    }

    async function loadSession() {
      if (cancelled || settled || controller) return;
      clearTimeout(retry);
      controller = new AbortController();
      const request = controller;
      const timeout = setTimeout(() => request.abort(), 8000);

      // Give a healthy gateway time to sign in directly. A slow session request
      // can keep running after the local collection is ready.
      if (android && !localDownloads) {
        downloadFallback = setTimeout(() => {
          void activateLocalDownloads().then(owner => {
            if (downloadFallback !== undefined && !cancelled && !settled && owner &&
                offlineDownloadEngine.getSnapshot().tracks.some(track => track.status === "verified")) {
              setStatus("checking-with-downloads");
            }
          });
        }, 1000);
      }

      try {
        const currentSession = await getAuthSession(request.signal).finally(() => {
          clearTimeout(downloadFallback);
          downloadFallback = undefined;
        });

        // Finish any offline activation before applying the server's account.
        await localDownloads;
        if (cancelled || settled) return;

        const owner = currentSession ? String(currentSession.id) : null;
        if (currentSession) await rememberDownloadOwner(owner);
        const downloadOwner = owner ?? await rememberedDownloadOwner();
        if (cancelled || settled) return;
        await offlineDownloadEngine.activate(downloadOwner, Boolean(currentSession));
        offlineAuditor.reset();
        if (cancelled || settled) return;

        settled = true;
        playlistCommands.activate(owner); tasteProfileStore.activate(owner);
        setSession(currentSession);
        setGatewayAccessBlocked(false);
        setStatus(previous => {
          if (currentSession) return "authenticated";
          return previous === "checking-with-downloads" ? "downloads-only" : "unauthenticated";
        });
      } catch (error) {
        if (cancelled || settled) return;
        await activateLocalDownloads();
        if (cancelled || settled) return;
        setSession(null);
        setGatewayAccessBlocked(android && (error?.status === 401 || error?.status === 403));
        setStatus(android ? "reconnecting" : "unauthenticated");
        if (android) {
          retry = setTimeout(loadSession, delay);
          delay = Math.min(delay * 2, 20000);
        }
      } finally {
        clearTimeout(timeout);
        controller = undefined;
      }
    }

    loadSession();
    const invalidated = () => { stop(); offlineAuditor.reset(); playlistCommands.activate(null); tasteProfileStore.activate(null); setSession(null); setGatewayAccessBlocked(false); setStatus("unauthenticated"); };
    window.addEventListener("musicdeck:downloads-account-invalidated", invalidated);
    if (android) {
      window.addEventListener("online", loadSession);
      window.addEventListener("musicdeck:android-network-available", loadSession);
    }

    return () => {
      cancelled = true;
      stop();
      if (stopStartup.current === stop) stopStartup.current = null;
      tasteProfileStore.activate(null);
      window.removeEventListener("musicdeck:downloads-account-invalidated", invalidated);
      window.removeEventListener("online", loadSession);
      window.removeEventListener("musicdeck:android-network-available", loadSession);
    };
  }, []);


  async function signIn(username, password, options = {}) {
    const user = await authenticate(username, password, options);
    stopStartup.current?.();
    const shouldRemember = options?.rememberMe !== false;
    await rememberDownloadOwner(shouldRemember ? String(user.id) : null);
    await offlineDownloadEngine.activate(String(user.id));
    offlineAuditor.reset();
    playlistCommands.activate(String(user.id)); tasteProfileStore.activate(String(user.id));
    setSession(user);
    setGatewayAccessBlocked(false);
    setStatus("authenticated");
  }


  async function signOut() {
    stopStartup.current?.();
    playlistCommands.activate(null); tasteProfileStore.activate(null);
    await rememberDownloadOwner(null);
    await offlineDownloadEngine.activate(null, false);
    offlineAuditor.reset();
    artistOverviewQueryClient.clear();
    setSession(null);
    setGatewayAccessBlocked(false);
    setStatus("unauthenticated");

    const android = isAndroidTauriRuntime();
    const request = android ? new AbortController() : null;
    const timeout = request ? setTimeout(() => request.abort(), 3500) : undefined;
    try {
      await clearAuthSession(request?.signal);
    } catch {
      // The local auth state has already been cleared.
    } finally {
      clearTimeout(timeout);
      if (android) openAndroidServerSetup(true);
    }
  }


  function updateSession(user) {
    playlistCommands.activate(user ? String(user.id) : null); tasteProfileStore.activate(user ? String(user.id) : null);
    setSession(user);
  }


  return (
    <AuthContext.Provider
      value={{
        status,
        session,
        isLoading: status === "loading",
        isReconnecting: status === "reconnecting" || status === "checking-with-downloads",
        gatewayAccessBlocked,
        isAuthenticated: status === "authenticated",
        signIn,
        signOut,
        updateSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}


export function useAuth() {
  return useContext(AuthContext);
}
