import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

const eventName = "musicdeck:track-action-feedback";

export function notifyTrackAction(message: string) {
  window.dispatchEvent(new CustomEvent(eventName, { detail: message }));
}

export default function TrackActionFeedback() {
  const [message, setMessage] = useState("");
  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>;
    function show(event: Event) {
      setMessage((event as CustomEvent<string>).detail);
      clearTimeout(timeout);
      timeout = setTimeout(() => setMessage(""), 3000);
    }
    window.addEventListener(eventName, show);
    return () => { window.removeEventListener(eventName, show); clearTimeout(timeout); };
  }, []);
  return message ? createPortal(<div className="playlist-notice track-action-feedback" role="status">{message}</div>, document.body) : null;
}
