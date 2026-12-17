import { useState } from "react";
import "./YoutubeCookiesGuide.css";

const BROWSERS = [
  { id: "firefox", label: "Firefox" },
  { id: "chrome", label: "Chrome" },
  { id: "edge", label: "Edge" },
  { id: "brave", label: "Brave" },
] as const;

type BrowserId = (typeof BROWSERS)[number]["id"];

export function buildYoutubeCookiesCommand(browser: BrowserId): string {
  return `yt-dlp --cookies-from-browser ${browser} --cookies youtube-cookies.txt --skip-download "https://music.youtube.com"`;
}

export default function YoutubeCookiesGuide({ retryOnSave = false }: { retryOnSave?: boolean }) {
  const [method, setMethod] = useState<"extension" | "terminal">("extension");
  const [browser, setBrowser] = useState<BrowserId>("firefox");
  const [copied, setCopied] = useState(false);

  const command = buildYoutubeCookiesCommand(browser);

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="youtube-cookies-guide">
      <p className="youtube-cookies-explainer">
        <strong>What is Netscape cookies.txt?</strong> It is a plain text file containing your
        YouTube Music sign-in session (including protected <code>HttpOnly</code> login cookies) so
        your MusicDeck server can download without YouTube flagging it as a bot.{" "}
        <strong>Headless / Docker / SSH server?</strong> You do not need a browser on the server or
        SSH access — export <code>cookies.txt</code> on your own PC or laptop and upload it directly
        below.
      </p>

      <div className="youtube-cookies-tabs" role="tablist" aria-label="How to export YouTube cookies">
        <button
          type="button"
          role="tab"
          aria-selected={method === "extension"}
          onClick={() => setMethod("extension")}
        >
          Browser extension (recommended)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={method === "terminal"}
          onClick={() => setMethod("terminal")}
        >
          PC terminal command (optional)
        </button>
      </div>

      {method === "extension" ? (
        <ol className="server-download-signin-steps">
          <li>
            On your laptop/PC, install <strong>Get cookies.txt LOCALLY</strong> (Chrome, Edge,
            Brave) or <strong>cookies.txt</strong> (Firefox), and allow it in Private/Incognito
            mode.
          </li>
          <li>
            Open a new <strong>Private / Incognito</strong> window and sign in to{" "}
            <code>https://music.youtube.com</code>.
          </li>
          <li>
            In that same tab, go to <code>https://music.youtube.com/robots.txt</code>, click the
            extension icon, and click <strong>Export</strong> to save <code>cookies.txt</code>.
          </li>
          <li>
            Close the Private/Incognito window <strong>without clicking Sign out</strong> (this
            keeps YouTube from rotating and expiring the cookies).
          </li>
          <li>
            Click <strong>Upload cookies.txt</strong> below (or paste the file text) — MusicDeck
            will store it securely on your server
            {retryOnSave ? " and automatically retry your download" : ""}.
          </li>
        </ol>
      ) : (
        <div className="youtube-cookies-terminal">
          <p className="server-download-hint">
            Run this on <strong>your own PC or Mac</strong> where you are signed into{" "}
            <code>music.youtube.com</code> (not on a headless SSH server), then upload the file
            below — no SSH/SCP copy needed:
          </p>
          <div className="youtube-cookies-browsers" role="group" aria-label="Choose browser">
            {BROWSERS.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={browser === item.id}
                onClick={() => {
                  setBrowser(item.id);
                  setCopied(false);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="youtube-cookies-cmd-row">
            <code>{command}</code>
            <button type="button" onClick={() => { void handleCopy(); }}>
              {copied ? "Copied" : "Copy command"}
            </button>
          </div>
          <p className="server-download-hint">
            Then click <strong>Upload cookies.txt</strong> below and select the generated{" "}
            <code>youtube-cookies.txt</code> file. (On Windows with Chrome/Edge, close the browser
            first if you see a cookie database lock error.)
          </p>
        </div>
      )}

      <p className="youtube-cookies-note">
        <strong>Why not F12 Console?</strong> YouTube marks its login cookies as{" "}
        <code>HttpOnly</code>, so browsers block <code>F12</code> Console JavaScript (
        <code>document.cookie</code>) from reading them. Use the extension or terminal command
        above so all required cookies are included.
      </p>
    </div>
  );
}
