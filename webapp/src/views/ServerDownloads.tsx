import { type ChangeEvent, type FormEvent, useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { useVisualActivity } from "../hooks/useVisualActivity";
import { usePrivacy } from "../context/PrivacyContext";
import {
  cancelAcquisition,
  createAcquisition,
  getAcquisitions,
  getAdminPlugins,
  retryAcquisition,
  testAdminPlugin,
  updateAdminPlugin,
} from "../api/musicdeck";
import { downloadPhaseLabels } from "../services/downloadStatus";
import { formatStorageSize } from "../utils/browserCache";
import { canonicalManualSourceUrl, parseManualAcquisitionInput } from "../utils/acquisitionUrl";
import { isDownloaderSignInError, validateYoutubeCookies } from "../utils/youtubeCookies";
import YoutubeCookiesGuide from "../components/YoutubeCookiesGuide";
import {
  ANDROID_APP_RESUMED_EVENT,
  ANDROID_NETWORK_AVAILABLE_EVENT,
  isInNetworkResumeGrace,
  isTransientNetworkError,
} from "../services/networkResume";

const statusLabels = {
  queued: "Queued", discovering: "Finding a source", downloading: "Downloading",
  processing: "Processing", importing: "Importing", completed: "Completed", partial: "Partially imported", failed: "Failed", cancelled: "Cancelled",
} as const;

type ServerJob = {
  id: string;
  status: keyof typeof statusLabels;
  sourceProvider?: string;
  stage?: string;
  downloadedCount?: number;
  importedCount?: number;
  expectedCount?: number;
  trackErrors?: { position: number; title?: string; message: string }[];
  requestedTitle?: string;
  requestedArtist?: string;
  requestedAlbumId?: string;
  files?: { title?: string; artist?: string; audio?: {
    format: string; codec?: string; bitrateKbps?: number; sampleRateHz?: number; bitDepth?: number;
    processing?: "libraryOriginal" | "streamCopy" | "outputFormatRequested" | "transcodeRequested";
    source?: { container?: string; codec?: string; bitrateKbps?: number };
  } }[];
  errorCode?: string;
  errorMessage?: string;
  progress?: { percent?: number; bytesDownloaded?: number; totalBytes?: number; speedBytesPerSecond?: number };
};

type AdminPluginSummary = {
  id: string;
  enabled?: boolean;
  permissions?: string[];
  approvedPermissions?: string[];
  config?: Record<string, unknown>;
};

const DEFAULT_SPOTDL_PERMISSIONS = ["library.acquire", "network.request"];

const isActive = ({ status }: ServerJob) => ["queued", "discovering", "downloading", "processing", "importing"].includes(status);
const phaseLabels: Record<string, string> = downloadPhaseLabels;

function ServerDownloadRow({
  job,
  online,
  isAdmin,
  onUpdate,
  onOpenSignInFix,
}: {
  job: ServerJob;
  online: boolean;
  isAdmin: boolean;
  onUpdate: (job: ServerJob) => void;
  onOpenSignInFix: (job: ServerJob) => void;
}) {
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [audioLimit, setAudioLimit] = useState(50);
  const [errorLimit, setErrorLimit] = useState(50);
  const title = job.requestedTitle || job.files?.[0]?.title || (job.requestedAlbumId ? "Album download" : "Server download");
  const artist = job.requestedArtist || job.files?.[0]?.artist;
  const downloader = job.sourceProvider === "deezer-ytdlp" ? "Deezer / yt-dlp" : job.sourceProvider === "spotdl" ? "spotDL" : undefined;
  const progress = job.progress;
  const received = progress?.bytesDownloaded ?? 0;
  const total = progress?.totalBytes ?? 0;
  const percent = progress?.percent ?? (total > 0 ? received / total * 100 : undefined);
  const value = typeof percent === "number" && Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : undefined;
  const active = isActive(job);
  const canRetry = ["failed", "partial", "cancelled"].includes(job.status);
  const needsSignInFix = isDownloaderSignInError(job);
  const waiting = job.stage === "provider_cooldown" || job.stage === "retry_wait";
  const audioFiles = job.files?.filter(file => file.audio) ?? [];
  async function updateJob() {
    setPending(true);
    setActionError("");
    try {
      const response = await (active ? cancelAcquisition(job.id) : retryAcquisition(job.id));
      if (!response?.job) throw new Error("The server did not confirm the update. Check the download status before trying again.");
      onUpdate(response.job);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update the download. Try again.");
    } finally {
      setPending(false);
    }
  }

  return <li className="server-download-row">
    <div className="server-download-heading"><strong>{title}</strong><span>{(active && phaseLabels[job.stage ?? ""]) || statusLabels[job.status]}</span></div>
    {artist && <p>{artist}</p>}
    {downloader && job.status !== "queued" && <p>{downloader}</p>}
    {(job.status === "completed" || job.status === "partial") && Boolean(job.importedCount) &&
      <p>{job.importedCount} {job.importedCount === 1 ? "track" : "tracks"} indexed in the library</p>}
    {audioFiles.length > 0 && <details>
      <summary>Audio formats</summary>
      <ul>{audioFiles.slice(0, audioLimit).map((file, index) => <li key={index}>
        {file.title || `Track ${index + 1}`} · {file.audio?.format.toUpperCase()}
        {file.audio?.codec && ` (${file.audio.codec})`}
        {file.audio?.bitrateKbps && ` · ${file.audio.bitrateKbps} kbps`}
        {file.audio?.sampleRateHz && ` · ${file.audio.sampleRateHz / 1000} kHz`}
        {file.audio?.bitDepth && ` · ${file.audio.bitDepth}-bit`}
        {file.audio?.processing === "libraryOriginal" && " · Reused library file"}
        {file.audio?.processing === "streamCopy" && " · Audio stream copied"}
        {file.audio?.processing === "outputFormatRequested" && " · Fixed output requested"}
        {file.audio?.processing === "transcodeRequested" && " · Transcode requested"}
        {file.audio?.source?.codec && file.audio.processing !== "libraryOriginal" &&
          ` · Source ${[file.audio.source.container?.toUpperCase(), file.audio.source.codec,
            file.audio.source.bitrateKbps && `${file.audio.source.bitrateKbps} kbps`].filter(Boolean).join(" / ")}`}
      </li>)}</ul>
      {audioFiles.length > audioLimit && <button type="button" onClick={() => setAudioLimit((c) => c + 50)}>Show more ({audioFiles.length - audioLimit} remaining)</button>}
    </details>}
    {job.status === "downloading" && !waiting && <>
      <progress max={100} value={value} aria-label={`${title} download progress`} />
      <p className="server-download-transfer">
        {value !== undefined && <span>{Math.round(value)}%</span>}
        {(received > 0 || total > 0) && <span>{formatStorageSize(received)}{total > 0 && ` / ${formatStorageSize(total)}`}</span>}
        {Boolean(progress?.speedBytesPerSecond) && <span>{formatStorageSize(progress?.speedBytesPerSecond)}/s</span>}
      </p>
    </>}
    {Boolean(job.expectedCount) && active && typeof job.downloadedCount === "number" && <p>{job.downloadedCount} / {job.expectedCount} tracks downloaded</p>}
    {(job.status === "failed" || job.status === "partial") && job.errorMessage && <p className="downloads-error">{job.errorMessage}</p>}
    {Boolean(job.trackErrors?.length) && <details>
      <summary>Track errors ({job.trackErrors?.length})</summary>
      <ul>{job.trackErrors?.slice(0, errorLimit).map(({ position, title, message }) => <li key={position}>{title || `Track ${position}`} · {message}</li>)}</ul>
      {(job.trackErrors?.length ?? 0) > errorLimit && <button type="button" onClick={() => setErrorLimit((c) => c + 50)}>Show more ({(job.trackErrors?.length ?? 0) - errorLimit} remaining)</button>}
    </details>}
    {(active || canRetry || (needsSignInFix && isAdmin)) && <div className="server-download-row-actions">
      {(active || canRetry) && <button type="button" disabled={pending || !online} onClick={updateJob}
        aria-label={`${active ? "Cancel" : "Retry"} download for ${title}`}>
        {active ? pending ? "Cancelling…" : "Cancel download" : pending ? "Retrying…" : "Retry download"}
      </button>}
      {needsSignInFix && isAdmin && <button
        type="button"
        className="server-download-fix-btn"
        disabled={pending || !online}
        onClick={() => onOpenSignInFix(job)}
      >
        Fix YouTube sign-in
      </button>}
    </div>}
    {needsSignInFix && !isAdmin && (
      <p className="server-download-hint">
        Ask a server administrator to update YouTube sign-in cookies in Admin → Plugins → SpotDL Downloader.
      </p>
    )}
    {actionError && <p className="downloads-error" role="alert">{actionError}</p>}
  </li>;
}

export default function ServerDownloads({ online, isAdmin = false }: { online: boolean; isAdmin?: boolean }) {
  const [jobs, setJobs] = useState<ServerJob[] | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [urlInput, setUrlInput] = useState("");
  const [spotifyTrackInput, setSpotifyTrackInput] = useState("");
  const [showSpotifyTrackInput, setShowSpotifyTrackInput] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [formNotice, setFormNotice] = useState("");
  const [signInOpen, setSignInOpen] = useState(false);
  const [fixTargetJob, setFixTargetJob] = useState<ServerJob | null>(null);
  const [spotdlPlugin, setSpotdlPlugin] = useState<AdminPluginSummary | null>(null);
  const [pluginLoading, setPluginLoading] = useState(false);
  const [cookiesText, setCookiesText] = useState("");
  const [uploadedFileName, setUploadedFileName] = useState("");
  const [cookiesBusy, setCookiesBusy] = useState(false);
  const [cookiesError, setCookiesError] = useState("");
  const [cookiesNotice, setCookiesNotice] = useState("");
  const [testStatus, setTestStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const urlInputId = useId();
  const spotifyInputId = useId();
  const feedbackId = useId();
  const cookiesInputId = useId();
  const cookiesFileId = useId();
  const { canImport } = usePrivacy();
  const visualActive = useVisualActivity();

  useEffect(() => {
    if (!online || !visualActive) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;
    let inFlight = false;
    async function refresh() {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      clearTimeout(timer);
      timer = undefined;
      let delay = 8000;
      try {
        const next: ServerJob[] = await getAcquisitions({ ownOnly: true, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!Array.isArray(next)) throw new Error("Invalid server download list");
        consecutiveFailures = 0;
        setJobs(next);
        setError(false);
        if (next.some(isActive)) delay = 2000;
      } catch (failure) {
        if (!controller.signal.aborted) {
          consecutiveFailures += 1;
          const graceRetry = consecutiveFailures === 1 && isTransientNetworkError(failure) && isInNetworkResumeGrace();
          if (graceRetry) {
            delay = 1000;
          } else {
            setError(true);
            delay = Math.min(8000, 1500 * consecutiveFailures);
          }
        }
      } finally {
        inFlight = false;
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, delay);
    }
    const triggerRefresh = () => {
      if (!inFlight && !controller.signal.aborted) {
        clearTimeout(timer);
        timer = undefined;
        void refresh();
      }
    };
    window.addEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, triggerRefresh);
    window.addEventListener(ANDROID_APP_RESUMED_EVENT, triggerRefresh);
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, triggerRefresh);
      window.removeEventListener(ANDROID_APP_RESUMED_EVENT, triggerRefresh);
    };
  }, [online, revision, visualActive]);

  function updateJob(job: ServerJob) {
    setJobs((current) => {
      if (!current) return [job];
      const exists = current.some((item) => item.id === job.id);
      return exists ? current.map((item) => (item.id === job.id ? job : item)) : [job, ...current];
    });
    setRevision((value) => value + 1);
  }

  async function loadSpotdlPlugin() {
    if (!isAdmin || !online) return;
    setPluginLoading(true);
    setCookiesError("");
    try {
      const plugins: AdminPluginSummary[] = await getAdminPlugins();
      const found = plugins.find((item) => item.id === "spotdl-downloader") ?? null;
      setSpotdlPlugin(found);
    } catch (failure) {
      setCookiesError(
        failure instanceof Error && failure.message
          ? failure.message
          : "Could not load downloader sign-in settings.",
      );
    } finally {
      setPluginLoading(false);
    }
  }

  function openSignInPanel(targetJob: ServerJob | null = null) {
    setFixTargetJob(targetJob);
    setSignInOpen(true);
    setCookiesError("");
    setCookiesNotice("");
    setTestStatus(null);
    void loadSpotdlPlugin();
  }

  async function handleCookiesFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setCookiesError("");
    setCookiesNotice("");
    try {
      const text = await file.text();
      setCookiesText(text);
      setUploadedFileName(file.name);
      const checked = validateYoutubeCookies(text);
      if (!checked.ok) {
        setCookiesError(checked.message);
      } else {
        setCookiesNotice(`Loaded ${file.name} (${checked.count} cookies). Click Save to apply.`);
      }
    } catch {
      setCookiesError("Could not read the selected cookies file.");
    }
  }

  async function handleSaveCookies(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (cookiesBusy || !online) return;
    setCookiesError("");
    setCookiesNotice("");
    setTestStatus(null);

    const validated = validateYoutubeCookies(cookiesText);
    if (!validated.ok) {
      setCookiesError(validated.message);
      return;
    }

    setCookiesBusy(true);
    try {
      const permissions =
        spotdlPlugin?.permissions && spotdlPlugin.permissions.length > 0
          ? spotdlPlugin.permissions
          : DEFAULT_SPOTDL_PERMISSIONS;
      const updated = await updateAdminPlugin("spotdl-downloader", {
        enabled: true,
        config: { youtubeCookies: validated.normalized },
        permissions,
      });
      if (updated) setSpotdlPlugin(updated);
      setCookiesText("");
      setUploadedFileName("");

      if (fixTargetJob) {
        const retried = await retryAcquisition(fixTargetJob.id);
        if (retried?.job) updateJob(retried.job);
        setFixTargetJob(null);
        setSignInOpen(false);
        setFormNotice("YouTube sign-in cookies saved and download retried.");
      } else {
        setCookiesNotice("YouTube sign-in cookies saved. You can now retry or start downloads.");
      }
    } catch (failure) {
      setCookiesError(
        failure instanceof Error && failure.message
          ? failure.message
          : "Could not save YouTube cookies.",
      );
    } finally {
      setCookiesBusy(false);
    }
  }

  async function handleClearCookies() {
    if (cookiesBusy || !online) return;
    setCookiesBusy(true);
    setCookiesError("");
    setCookiesNotice("");
    setTestStatus(null);
    try {
      const permissions =
        spotdlPlugin?.permissions && spotdlPlugin.permissions.length > 0
          ? spotdlPlugin.permissions
          : DEFAULT_SPOTDL_PERMISSIONS;
      const updated = await updateAdminPlugin("spotdl-downloader", {
        enabled: true,
        config: { youtubeCookies: "" },
        permissions,
      });
      if (updated) setSpotdlPlugin(updated);
      setCookiesText("");
      setUploadedFileName("");
      setCookiesNotice("Saved YouTube cookies cleared.");
    } catch (failure) {
      setCookiesError(
        failure instanceof Error && failure.message
          ? failure.message
          : "Could not clear saved YouTube cookies.",
      );
    } finally {
      setCookiesBusy(false);
    }
  }

  async function handleTestDownloader() {
    if (cookiesBusy || !online) return;
    setCookiesBusy(true);
    setCookiesError("");
    setTestStatus(null);
    try {
      const result = await testAdminPlugin("spotdl-downloader");
      setTestStatus({
        ok: Boolean(result?.ok),
        message: result?.message || (result?.ok ? "Downloader runtime is ready." : "Downloader check failed."),
      });
    } catch (failure) {
      setTestStatus({
        ok: false,
        message:
          failure instanceof Error && failure.message
            ? failure.message
            : "Could not test downloader runtime.",
      });
    } finally {
      setCookiesBusy(false);
    }
  }

  function handleUrlChange(nextValue: string) {
    setUrlInput(nextValue);
    if (formError) setFormError("");
    if (formNotice) setFormNotice("");
    const trimmed = nextValue.trim();
    if (!trimmed || trimmed.includes("|")) {
      setShowSpotifyTrackInput(false);
      return;
    }
    const manual = canonicalManualSourceUrl(trimmed);
    setShowSpotifyTrackInput(Boolean(manual && !manual.direct && !manual.isCollection));
  }

  async function handleManualSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setFormError("");
    setFormNotice("");

    if (!online) {
      setFormError("You're offline. Reconnect to queue a download.");
      return;
    }
    if (!canImport) {
      setFormError("External imports are disabled in Privacy settings.");
      return;
    }

    const parsed = parseManualAcquisitionInput(urlInput, spotifyTrackInput);
    if (!parsed.ok) {
      if (parsed.needsSpotifyTrackUrl) setShowSpotifyTrackInput(true);
      setFormError(parsed.message);
      return;
    }

    setSubmitting(true);
    try {
      const response = await createAcquisition(parsed.payload);
      if (response?.job) {
        updateJob(response.job);
      } else {
        setRevision((value) => value + 1);
      }
      setUrlInput("");
      setSpotifyTrackInput("");
      setShowSpotifyTrackInput(false);
      setFormNotice(
        response?.job?.status === "completed"
          ? "Already in your library."
          : `${parsed.label} queued for download.`,
      );
    } catch (failure) {
      setFormError(
        failure instanceof Error && failure.message
          ? failure.message
          : "Could not queue download. Check the link and try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const active = jobs?.filter(isActive) ?? [];
  const recent = jobs?.filter((job) => !isActive(job)).slice(0, 5) ?? [];
  const inputDisabled = submitting || !online || !canImport;
  const cookiesConfigured = spotdlPlugin?.config?.youtubeCookies === true;
  return <section className="server-downloads" aria-labelledby="server-downloads-title">
    <header className="server-download-heading">
      <h2 id="server-downloads-title">Server downloads</h2>
      <div className="server-download-header-meta">
        {jobs && <span>{active.length} active</span>}
        {isAdmin && online && (
          <button
            type="button"
            className="server-download-signin-toggle"
            aria-expanded={signInOpen}
            onClick={() => (signInOpen ? setSignInOpen(false) : openSignInPanel(null))}
          >
            YouTube sign-in
          </button>
        )}
      </div>
    </header>
    <p>Follow imports into your server’s music library or paste a link to queue one directly.</p>
    <form className="server-download-form" aria-label="Download from link" onSubmit={handleManualSubmit} noValidate>
      <div className="server-download-form-row">
        <label htmlFor={urlInputId} className="server-download-sr-only">Track or playlist link</label>
        <input
          id={urlInputId}
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Paste a Spotify, YouTube Music, or playlist link…"
          value={urlInput}
          disabled={inputDisabled}
          aria-invalid={Boolean(formError) || undefined}
          aria-describedby={formError || formNotice ? feedbackId : undefined}
          onChange={(event) => handleUrlChange(event.target.value)}
        />
        <button type="submit" className="server-download-submit" disabled={inputDisabled}>
          {submitting ? "Queueing…" : "Download"}
        </button>
      </div>
      {showSpotifyTrackInput && (
        <div className="server-download-pair-row">
          <label htmlFor={spotifyInputId}>Matching Spotify track link</label>
          <input
            id={spotifyInputId}
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://open.spotify.com/track/…"
            value={spotifyTrackInput}
            disabled={inputDisabled}
            onChange={(event) => {
              setSpotifyTrackInput(event.target.value);
              if (formError) setFormError("");
            }}
          />
        </div>
      )}
      {!canImport && <p className="server-download-hint">External imports are disabled in Privacy settings.</p>}
      {formError && <p id={feedbackId} className="downloads-error" role="alert">{formError}</p>}
      {!formError && formNotice && <p id={feedbackId} className="server-download-notice" role="status">{formNotice}</p>}
    </form>
    {isAdmin && signInOpen && (
      <section className="server-download-signin" aria-label="YouTube sign-in setup">
        <div className="server-download-signin-header">
          <div>
            <h3>YouTube sign-in &amp; cookies</h3>
            <p className="server-download-hint">
              {pluginLoading
                ? "Checking current downloader status…"
                : cookiesConfigured
                  ? "Status: YouTube cookies are saved on the server. Upload fresh cookies if they expired."
                  : "Status: No YouTube cookies configured. Adding cookies.txt resolves YouTube bot-challenge errors."}
            </p>
          </div>
          <button
            type="button"
            className="server-download-close-btn"
            onClick={() => {
              setSignInOpen(false);
              setFixTargetJob(null);
            }}
          >
            Close
          </button>
        </div>
        <YoutubeCookiesGuide retryOnSave={Boolean(fixTargetJob)} />
        <form className="server-download-signin-form" onSubmit={handleSaveCookies} noValidate>
          <div className="server-download-file-row">
            <label htmlFor={cookiesFileId} className="server-download-file-btn">
              Upload cookies.txt
              <input
                id={cookiesFileId}
                type="file"
                accept=".txt,text/plain"
                className="server-download-sr-only"
                disabled={cookiesBusy || !online}
                onChange={(event) => { void handleCookiesFileChange(event); }}
              />
            </label>
            {uploadedFileName && <span className="server-download-hint">{uploadedFileName}</span>}
          </div>
          <label htmlFor={cookiesInputId} className="server-download-sr-only">YouTube cookies (Netscape format)</label>
          <textarea
            id={cookiesInputId}
            rows={4}
            spellCheck={false}
            autoComplete="off"
            placeholder="# Netscape HTTP Cookie File&#10;.youtube.com&#9;TRUE&#9;/&#9;TRUE&#9;…"
            value={cookiesText}
            disabled={cookiesBusy || !online}
            onChange={(event) => {
              setCookiesText(event.target.value);
              if (cookiesError) setCookiesError("");
            }}
          />
          {cookiesError && <p className="downloads-error" role="alert">{cookiesError}</p>}
          {!cookiesError && cookiesNotice && <p className="server-download-notice" role="status">{cookiesNotice}</p>}
          {testStatus && (
            <p className={testStatus.ok ? "server-download-notice" : "downloads-error"} role="status">
              {testStatus.ok ? "✓ " : "✕ "}
              {testStatus.message}
            </p>
          )}
          <div className="server-download-signin-actions">
            <button type="submit" className="server-download-submit" disabled={cookiesBusy || !online}>
              {cookiesBusy ? "Saving…" : fixTargetJob ? "Save & retry download" : "Save cookies"}
            </button>
            <button type="button" disabled={cookiesBusy || !online} onClick={() => { void handleTestDownloader(); }}>
              Test downloader
            </button>
            {cookiesConfigured && (
              <button type="button" disabled={cookiesBusy || !online} onClick={() => { void handleClearCookies(); }}>
                Clear saved cookies
              </button>
            )}
            <Link to="/admin/plugins/spotdl-downloader" className="server-download-admin-link">
              Advanced plugin settings
            </Link>
          </div>
        </form>
      </section>
    )}
    {!online && <p role="status">Reconnect to see current server progress.</p>}
    {online && error && <p role="status">Couldn’t refresh server downloads. Retrying…</p>}
    {online && !jobs && !error && <p role="status">Checking server downloads…</p>}
    {jobs && !jobs.length && <p>No server downloads yet.</p>}
    {(active.length > 0 || recent.length > 0) && <ul className="server-download-list">
      {[...active, ...recent].map((job) => (
        <ServerDownloadRow
          key={job.id}
          job={job}
          online={online}
          isAdmin={isAdmin}
          onUpdate={updateJob}
          onOpenSignInFix={openSignInPanel}
        />
      ))}
    </ul>}
  </section>;
}
