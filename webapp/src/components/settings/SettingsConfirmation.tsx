import { useEffect, useRef, type ReactNode } from "react";
import "../../styles/settings.css";

export default function SettingsConfirmation({ titleId, busy, onCancel, children }: {
  titleId: string;
  busy: boolean;
  onCancel: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    const trigger = document.activeElement;
    if (typeof element.showModal === "function") element.showModal();
    else element.setAttribute("open", "");
    return () => {
      if (typeof element.close === "function") element.close();
      else element.removeAttribute("open");
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return <dialog ref={dialog} className="settings-confirmation" aria-labelledby={titleId}
    onCancel={(event) => {
      event.preventDefault();
      if (!busy) onCancel();
    }}>
    {children}
  </dialog>;
}
