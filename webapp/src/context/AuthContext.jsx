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
import {
  rememberedDownloadOwner,
  rememberedDownloadOwnerSync,
  rememberDownloadOwner,
  rememberedOfflineProfile,
  rememberOfflineProfile,
} from "../services/storage/offlineIdentity";
import { clearHomeMetadataCache } from "../services/storage/homeMetadataCache";
import { playlistCommands } from "../services/playlists/PlaylistCommandStore";
import { isAndroidTauriRuntime, openAndroidServerSetup } from "../services/desktop/desktopRuntime";
import { ANDROID_APP_RESUMED_EVENT, ANDROID_NETWORK_AVAILABLE_EVENT } from "../services/networkResume";


/** @typedef {{ id: string, username?: string, displayName?: string, role: "admin" | "user", externalSearchEnabled?: boolean, acquisitionEnabled?: boolean, [key: string]: unknown }} AuthSession */
/** @typedef {{ id: string, username?: string, displayName?: string }} OfflineProfile */
/** @typedef {"loading" | "checking-with-downloads" | "reconnecting" | "downloads-only" | "authenticated" | "unauthenticated"} AuthStatus */
/** @typedef {{ status: AuthStatus, session: AuthSession | null, offlineOwner: string | null, offlineProfile: OfflineProfile | null, isAuthenticated: boolean, isLoading: boolean, isReconnecting: boolean, gatewayAccessBlocked: boolean, retrySession(): void, signIn(username: string, password: string, options?: { rememberMe?: boolean }): Promise<void>, signOut(): Promise<void>, updateSession(user: AuthSession): void }} AuthState */
const AuthContext =
  createContext(/** @type {AuthState | null} */ (null));
const BOOT_SAFETY_TIMEOUT_MS = 10_000;

function readSavedProfile() {
  return typeof rememberedOfflineProfile === "function" ? rememberedOfflineProfile() : null;
}

function saveOfflineProfile(profile) {
  if (typeof rememberOfflineProfile === "function") rememberOfflineProfile(profile);
}

function readSavedOwnerSync() {
  return typeof rememberedDownloadOwnerSync === "function" ? rememberedDownloadOwnerSync() : null;
}

function isBrowserOffline() {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}


export function AuthProvider({
  children,
}) {
  const [status, setStatus] =
    useState("loading");

  const [session, setSession] =
    useState(null);
  const [offlineOwner, setOfflineOwner] = useState(readSavedOwnerSync);
  const [offlineProfile, setOfflineProfile] = useState(readSavedProfile);
  const [gatewayAccessBlocked, setGatewayAccessBlocked] = useState(false);
  const stopStartup = useRef(null);
  const retryStartup = useRef(null);


  useEffect(() => {
    const android = isAndroidTauriRuntime();
    let cancelled = false;
    let settled = false;
    let controller;
    let retry;
    let downloadFallback;
    let bootSafetyTimeout;
    let delay = 2000;
    let localDownloads;

    function stop() {
      settled = true;
      clearTimeout(retry);
      clearTimeout(downloadFallback);
      clearTimeout(bootSafetyTimeout);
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
        setOfflineOwner(owner);
        setOfflineProfile(owner ? readSavedProfile() : null);
        return owner;
      })().catch(() => null);
      return localDownloads;
    }

    async function loadSession() {
      if (cancelled || settled || controller) return;
      clearTimeout(retry);

      // Airplane / offline cold-start fast path: let users with a saved local
      // identity enter the app immediately without waiting on unreachable server checks.
      if (isBrowserOffline()) {
        const owner = await activateLocalDownloads();
        if (cancelled || settled) return;
        if (owner) {
          clearTimeout(bootSafetyTimeout);
          setSession(null);
          setGatewayAccessBlocked(false);
          setStatus("reconnecting");
          return;
        }
      }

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
        if (currentSession) {
          await rememberDownloadOwner(owner);
          const profile = {
            id: owner,
            username: currentSession.username,
            displayName: currentSession.displayName,
          };
          saveOfflineProfile(profile);
          setOfflineProfile(profile);
        }
        const downloadOwner = owner ?? await rememberedDownloadOwner();
        if (cancelled || settled) return;
        await offlineDownloadEngine.activate(downloadOwner, Boolean(currentSession));
        offlineAuditor.reset();
        if (cancelled || settled) return;

        settled = true;
        clearTimeout(bootSafetyTimeout);
        playlistCommands.activate(owner); tasteProfileStore.activate(owner);
        setOfflineOwner(downloadOwner);
        setSession(currentSession);
        setGatewayAccessBlocked(false);
        setStatus(previous => {
          if (currentSession) return "authenticated";
          return previous === "checking-with-downloads" ? "downloads-only" : "unauthenticated";
        });
      } catch (error) {
        if (cancelled || settled) return;
        clearTimeout(bootSafetyTimeout);
        const owner = await activateLocalDownloads();
        if (cancelled || settled) return;
        setSession(null);
        const explicitSessionUnauthorized = error?.status === 401 && error?.code === "UNAUTHORIZED";
        if (explicitSessionUnauthorized) {
          settled = true;
          setGatewayAccessBlocked(false);
          setStatus(previous => (previous === "checking-with-downloads" ? "downloads-only" : "unauthenticated"));
          return;
        }
        setGatewayAccessBlocked(android && (error?.status === 401 || error?.status === 403));
        const offlineWithIdentity = isBrowserOffline() && Boolean(owner);
        setStatus(android || offlineWithIdentity ? "reconnecting" : "unauthenticated");
        if (android) {
          retry = setTimeout(loadSession, delay);
          delay = Math.min(delay * 2, 20000);
        }
      } finally {
        clearTimeout(timeout);
        controller = undefined;
      }
    }

    // Hard startup safety gate: ensure initial boot can never remain stuck on the logo splash.
    bootSafetyTimeout = setTimeout(() => {
      if (cancelled || settled) return;
      controller?.abort();
      controller = undefined;
      clearTimeout(downloadFallback);
      downloadFallback = undefined;
      void activateLocalDownloads();
      setSession(null);
      setStatus(previous => (previous === "loading" ? (android ? "reconnecting" : "unauthenticated") : previous));
      if (android && !retry) {
        retry = setTimeout(loadSession, delay);
        delay = Math.min(delay * 2, 20000);
      }
    }, BOOT_SAFETY_TIMEOUT_MS);

    const resumeSessionCheck = () => {
      if (cancelled || settled) return;
      delay = 2000;
      void loadSession();
    };
    retryStartup.current = resumeSessionCheck;
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        resumeSessionCheck();
      }
    };
    loadSession();
    const invalidated = () => {
      stop();
      offlineAuditor.reset();
      playlistCommands.activate(null);
      tasteProfileStore.activate(null);
      saveOfflineProfile(null);
      clearHomeMetadataCache();
      setOfflineOwner(null);
      setOfflineProfile(null);
      setSession(null);
      setGatewayAccessBlocked(false);
      setStatus("unauthenticated");
    };
    window.addEventListener("musicdeck:downloads-account-invalidated", invalidated);
    window.addEventListener("online", resumeSessionCheck);
    if (android) {
      window.addEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, resumeSessionCheck);
      window.addEventListener(ANDROID_APP_RESUMED_EVENT, resumeSessionCheck);
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      cancelled = true;
      stop();
      if (stopStartup.current === stop) stopStartup.current = null;
      if (retryStartup.current === resumeSessionCheck) retryStartup.current = null;
      tasteProfileStore.activate(null);
      window.removeEventListener("musicdeck:downloads-account-invalidated", invalidated);
      window.removeEventListener("online", resumeSessionCheck);
      window.removeEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, resumeSessionCheck);
      window.removeEventListener(ANDROID_APP_RESUMED_EVENT, resumeSessionCheck);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);


  async function signIn(username, password, options = {}) {
    const user = await authenticate(username, password, options);
    stopStartup.current?.();
    const shouldRemember = options?.rememberMe !== false;
    const owner = String(user.id);
    await rememberDownloadOwner(shouldRemember ? owner : null);
    const profile = { id: owner, username: user.username, displayName: user.displayName };
    saveOfflineProfile(shouldRemember ? profile : null);
    await offlineDownloadEngine.activate(owner);
    offlineAuditor.reset();
    playlistCommands.activate(owner); tasteProfileStore.activate(owner);
    setOfflineOwner(shouldRemember ? owner : null);
    setOfflineProfile(shouldRemember ? profile : null);
    setSession(user);
    setGatewayAccessBlocked(false);
    setStatus("authenticated");
  }


  async function signOut() {
    const previousOwner = session?.id ? String(session.id) : offlineOwner;
    stopStartup.current?.();
    playlistCommands.activate(null); tasteProfileStore.activate(null);
    await rememberDownloadOwner(null);
    saveOfflineProfile(null);
    clearHomeMetadataCache(previousOwner);
    await offlineDownloadEngine.activate(null, false);
    offlineAuditor.reset();
    artistOverviewQueryClient.clear();
    setOfflineOwner(null);
    setOfflineProfile(null);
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
    if (user?.id && offlineOwner === String(user.id)) {
      const profile = { id: String(user.id), username: user.username, displayName: user.displayName };
      saveOfflineProfile(profile);
      setOfflineProfile(profile);
    }
    setSession(user);
  }

  function retrySession() {
    retryStartup.current?.();
  }


  return (
    <AuthContext.Provider
      value={{
        status,
        session,
        offlineOwner,
        offlineProfile,
        isLoading: status === "loading",
        isReconnecting: status === "reconnecting" || status === "checking-with-downloads",
        gatewayAccessBlocked,
        isAuthenticated: status === "authenticated",
        retrySession,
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
