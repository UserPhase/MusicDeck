import { useEffect, useRef, useState } from "react";
import { subscribeRemoteVolumeHud, type RemoteVolumeHudEventDetail } from "../services/androidRemoteVolume";
import "./RemoteVolumeHud.css";

const HUD_HIDE_DELAY_MS = 1800;

export default function RemoteVolumeHud() {
  const [hud, setHud] = useState<RemoteVolumeHudEventDetail | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearHideTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const unsubscribe = subscribeRemoteVolumeHud((detail) => {
      setHud(detail);
      clearHideTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setHud(null);
      }, HUD_HIDE_DELAY_MS);
    });

    return () => {
      unsubscribe();
      clearHideTimer();
    };
  }, []);

  if (!hud) return null;

  const percent = Math.round(Math.max(0, Math.min(1, hud.volume)) * 100);
  const isMuted = percent === 0;

  return (
    <div
      className="remote-volume-hud"
      role="status"
      aria-live="polite"
      aria-label={`${hud.deviceName} volume ${percent}%`}
    >
      <div className="remote-volume-hud__header">
        <span className="remote-volume-hud__device">{hud.deviceName}</span>
        <span className="remote-volume-hud__percent">{percent}%</span>
      </div>
      <div className="remote-volume-hud__bar-row">
        <svg className="remote-volume-hud__icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M11 5 6 9H3v6h3l5 4V5Z" />
          {isMuted
            ? <path d="m16 9 5 6m0-6-5 6" />
            : <path d="M15 9a4 4 0 0 1 0 6m2.5-8.5a8 8 0 0 1 0 11" />}
        </svg>
        <div className="remote-volume-hud__track" aria-hidden="true">
          <div className="remote-volume-hud__fill" style={{ width: `${percent}%` }} />
          <div className="remote-volume-hud__thumb" style={{ left: `${percent}%` }} />
        </div>
      </div>
    </div>
  );
}
