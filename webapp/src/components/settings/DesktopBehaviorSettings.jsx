import { useEffect, useRef, useState } from "react";
import { DESKTOP_CONFIG_CHANGED_EVENT, invokeDesktopCommand, saveDesktopConfig } from "../../services/desktop/desktopRuntime";

const preferences = [
  { key: "closeToTray", name: "Close to system tray", description: "Keep MusicDeck running when you close the window." },
  { key: "startMinimized", name: "Start minimized", description: "Open MusicDeck in the system tray when you launch it." },
];

export default function DesktopBehaviorSettings() {
  const [config, setConfig] = useState(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const changed = event => setConfig(previous => ({ ...previous, ...event.detail }));
    window.addEventListener(DESKTOP_CONFIG_CHANGED_EVENT, changed);
    void invokeDesktopCommand("desktop_get_config").then(value => {
      if (mounted.current && value) setConfig(value);
    }).catch(() => undefined);
    return () => {
      mounted.current = false;
      window.removeEventListener(DESKTOP_CONFIG_CHANGED_EVENT, changed);
    };
  }, []);

  async function change(key, value) {
    if (saving) return;
    setSaving(true); setNotice(""); setError("");
    try {
      await saveDesktopConfig({ [key]: value });
      if (mounted.current) setNotice("Desktop preference saved.");
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : "Could not save your desktop preference.");
    } finally { if (mounted.current) setSaving(false); }
  }

  const available = preferences.filter(({ key }) => typeof config?.[key] === "boolean");
  if (!available.length) return null;
  return <div role="group" aria-labelledby="desktop-behavior-title">
    <h3 id="desktop-behavior-title" className="settings-group-title">Desktop App Behavior</h3>
    {available.map(({ key, name, description }) => <article className="settings-row" key={key}>
      <div className="settings-row-copy"><h4>{name}</h4><p>{description}</p></div>
      <label className="settings-switch">
        <input type="checkbox" aria-label={name} checked={config[key]} disabled={saving}
          onChange={event => { void change(key, event.target.checked); }} />
        <span aria-hidden="true" />
      </label>
    </article>)}
    {notice && <p className="settings-inline-message" role="status">{notice}</p>}
    {error && <p className="settings-inline-error" role="alert">{error}</p>}
  </div>;
}
