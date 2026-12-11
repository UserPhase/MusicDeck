import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import BrandMark from "../components/BrandMark";
import "../styles/android-connection.css";

const SETTINGS_KEY = "musicdeck:android:connection";
const SETUP_PENDING_KEY = "musicdeck:android:setup-pending";
const LAUNCHER_RESUME_EVENT = "musicdeck:android-launcher-resume";
const RESUME_SAFETY_TIMEOUT_MS = 10_000;

function needsSetup() {
  if (new URLSearchParams(window.location.search).has("setup")) return true;
  try { return localStorage.getItem(SETUP_PENDING_KEY) === "true"; }
  catch { return false; }
}

function setSetupPending(pending) {
  try {
    if (pending) localStorage.setItem(SETUP_PENDING_KEY, "true");
    else localStorage.removeItem(SETUP_PENDING_KEY);
  } catch { /* The connection can still be opened without storage. */ }
}

function readConnection() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return {
      serverUrl: typeof saved?.serverUrl === "string" ? saved.serverUrl : "",
      localNetwork: saved?.localNetwork === true,
    };
  } catch {
    return { serverUrl: "", localNetwork: false };
  }
}

export default function AndroidConnection() {
  const [connection, setConnection] = useState(readConnection);
  const [resume, setResume] = useState(() => Boolean(connection.serverUrl) && !needsSetup());
  const [attempt, setAttempt] = useState(0);
  const [action, setAction] = useState(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const pendingRequest = useRef(null);
  const { serverUrl, localNetwork } = connection;
  const busy = action !== null;

  const connect = useCallback((args) => {
    if (pendingRequest.current) return null;
    const requestId = Array.from(window.crypto.getRandomValues(new Uint32Array(4))).join("-");
    const request = { requestId, result: invoke("connect_musicdeck_server", { ...args, requestId }) };
    pendingRequest.current = request;
    return request;
  }, []);

  const cancel = useCallback((request = pendingRequest.current) => {
    if (!request || pendingRequest.current !== request) return;
    pendingRequest.current = null;
    void invoke("cancel_musicdeck_server_connection", { requestId: request.requestId }).catch(() => undefined);
  }, []);

  const finish = useCallback((request) => {
    if (pendingRequest.current === request) pendingRequest.current = null;
  }, []);

  useEffect(() => {
    const leave = () => cancel();
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); leave(); };
  }, [cancel]);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("setup")) {
      setSetupPending(true);
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
  }, []);

  useEffect(() => {
    if (!resume) return;
    const request = connect({ serverUrl, localNetwork, open: true, resumeSaved: true });
    if (!request) return;
    const safetyTimer = window.setTimeout(() => {
      if (pendingRequest.current !== request) return;
      cancel(request);
      setError("Could not reach your MusicDeck server in time. Check your connection or change servers.");
    }, RESUME_SAFETY_TIMEOUT_MS);
    void request.result
      .catch((failure) => {
        if (pendingRequest.current === request) {
          setError(typeof failure === "string" ? failure : "Could not open your saved server.");
        }
      }).finally(() => {
        window.clearTimeout(safetyTimer);
        finish(request);
      });
    return () => {
      window.clearTimeout(safetyTimer);
      cancel(request);
    };
  }, [resume, serverUrl, localNetwork, attempt, connect, cancel, finish]);

  useEffect(() => {
    if (!resume) return;
    const reopen = () => {
      if (pendingRequest.current) return;
      setError("");
      setAttempt((value) => value + 1);
    };
    window.addEventListener(LAUNCHER_RESUME_EVENT, reopen);
    return () => window.removeEventListener(LAUNCHER_RESUME_EVENT, reopen);
  }, [resume]);

  async function submit(event) {
    event.preventDefault();
    const open = event.nativeEvent.submitter?.value !== "test";
    const request = connect({ serverUrl, localNetwork, open });
    if (!request) return;
    setError("");
    setStatus("");
    setAction(open ? "connect" : "test");
    try {
      const target = await request.result;
      if (pendingRequest.current !== request) return;
      if (open) {
        const saved = { serverUrl: target, localNetwork };
        try {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
        } catch { /* The connection works with storage disabled. */ }
        setSetupPending(false);
        setConnection(saved);
      } else {
        setStatus("Connection successful at " + target);
      }
    } catch (failure) {
      if (pendingRequest.current === request) {
        setError(typeof failure === "string" ? failure : "Could not connect to your MusicDeck server.");
      }
    } finally {
      if (pendingRequest.current === request) {
        finish(request);
        setAction(null);
      }
    }
  }

  function updateConnection(update) {
    setConnection({ ...connection, ...update });
    setError("");
    setStatus("");
  }

  async function openReleases() {
    setAction("updates");
    setError("");
    setStatus("");
    try {
      await invoke("open_musicdeck_android_releases");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "Could not open the MusicDeck releases page.");
    } finally {
      setAction(null);
    }
  }

  if (resume && !error) return <main className="android-connection android-connection--splash">
    <div className="android-connection-splash" role="status" aria-label="Loading MusicDeck">
      <BrandMark size={72} alt="MusicDeck" />
    </div>
  </main>;

  if (resume) return <main className="android-connection">
    <div className="android-connection-resume">
      <BrandMark size={56} alt="MusicDeck" />
      <h1>Could not connect to MusicDeck</h1>
      <p role="alert">{error}</p>
      <button type="button" onClick={() => { setError(""); setAttempt((value) => value + 1); }}>Retry connection</button>
      <button type="button" className="android-connection-secondary" onClick={() => {
        setSetupPending(true);
        setError("");
        setResume(false);
      }}>Change server</button>
    </div>
  </main>;

  return <main className="android-connection">
    <form onSubmit={submit} aria-busy={busy}>
      <BrandMark size={56} />
      <h1>Connect to MusicDeck</h1>
      <label htmlFor="android-server-url">Server URL</label>
      <input id="android-server-url" type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        placeholder="https://music.example.com" required disabled={busy} value={serverUrl}
        onChange={(event) => updateConnection({ serverUrl: event.target.value })} />
      <label className="android-connection-local">
        <input type="checkbox" checked={localNetwork} disabled={busy}
          onChange={(event) => updateConnection({ localNetwork: event.target.checked })} />
        This server is on my local network
      </label>
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
      <button type="submit" value="connect" disabled={busy}>
        {action === "connect" ? "Checking server…" : "Connect"}
      </button>
      <button className="android-connection-secondary" type="submit" value="test" disabled={busy}>
        {action === "test" ? "Testing…" : "Test connection"}
      </button>
      <button className="android-connection-secondary" type="button" disabled={busy} onClick={openReleases}>
        Android APK releases
      </button>
    </form>
  </main>;
}
