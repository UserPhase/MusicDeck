import type { ButtonHTMLAttributes } from "react";

const paths = {
  next: "M5 5l8 5-8 5z M16 5v10",
  queue: "M3 5h14M3 10h10M3 15h6m6-2v6m-3-3h6",
  playlist: "M3 5h9M3 10h9M3 15h5m8-5v7m-3.5-3.5h7",
  bookmark: "M5 3h10v14l-5-3-5 3z",
  heart: "M10 17s-7-4.3-7-9a3.75 3.75 0 0 1 7-1.8A3.75 3.75 0 0 1 17 8c0 4.7-7 9-7 9Z",
  download: "M10 3v10m-4-4 4 4 4-4M3 14v3h14v-3",
  radio: "M10 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm-5.7 3.7a8 8 0 0 1 0-11.4m11.4 0a8 8 0 0 1 0 11.4",
  similar: "M8 3l1.5 4.5L14 9l-4.5 1.5L8 15l-1.5-4.5L2 9l4.5-1.5L8 3Zm7 9 1 2.5 2.5 1L16 17l-1 2-1-2-2.5-1.5 2.5-1 1-2.5Z",
  hide: "m3 3 14 14m-5-5a3 3 0 0 1-4-4M5 6a12 12 0 0 0-3 4s2.7 5 8 5c1.3 0 2.3-.3 3.2-.7M8 5.2c.6-.1 1.3-.2 2-.2 5.3 0 8 5 8 5s-.5 1-1.6 2",
  hideArtist: "M3 16v-1a4 4 0 0 1 4-4h3m-2-2a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm5 3 5 5m0-5-5 5",
  taste: "M3 5h14l-5 6v5l-4 2v-7z",
  artist: "M4 17v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M10 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  album: "M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-6a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  delete: "M3 5h14M7 5V3h6v2M5 5l1 12h8l1-12m-7 3v6m4-6v6",
  remove: "M3 5h13M3 10h8M3 15h6m4 0h5",
  removeDownload: "M3 5h14m-7 0v7m-3-3 3 3 3-3m-7 8h8",
  check: "m4 10 4 4 8-8",
  chevron: "m8 5 5 5-5 5",
  back: "m12 5-5 5 5 5",
  close: "m5 5 10 10M15 5 5 15",
  new: "M10 4v12M4 10h12",
  browse: "M8.5 14a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11ZM13 13l4 4",
  pin: "m12 3 5 5-3 1-2 2v4l-3-3-4 4m4-4-3-3h4l2-2z",
  up: "M10 15V5m-4 4 4-4 4 4",
  down: "M10 5v10m-4-4 4 4 4-4",
};

export type TrackMenuIconName = keyof typeof paths;

export function TrackMenuIcon({ name }: { name: TrackMenuIconName }) {
  return <svg className="track-context-menu-icon" aria-hidden="true" viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}

export default function TrackMenuItem({ label, hint, icon, trailing, className = "", ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { label: string; hint?: string; icon: TrackMenuIconName; trailing?: TrackMenuIconName }) {
  return <button type="button" className={`playlist-menu-item track-context-menu-item ${className}`}
    title={hint || label} data-track-menu-item="" {...props}>
    <TrackMenuIcon name={icon} />
    <span className="track-context-menu-label">{label}</span>
    {trailing && <TrackMenuIcon name={trailing} />}
  </button>;
}
