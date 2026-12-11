import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useVisualViewportBounds } from "../hooks/useVisualViewportBounds";
import { useBackOverlay } from "../services/backOverlayStack";

type Props = {
  label: string;
  triggerRef?: RefObject<HTMLElement | null>;
  onClose(): void;
  onCancel(): void;
  children: ReactNode;
};

export default function MobileTrackActionSheet({ label, triggerRef, onClose, onCancel, children }: Props) {
  const sheet = useRef<HTMLDialogElement>(null);
  useVisualViewportBounds(sheet);
  useBackOverlay(true, onCancel);

  useLayoutEffect(() => {
    const dialog = sheet.current;
    if (!dialog) return;
    const trigger = triggerRef?.current;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [triggerRef]);

  return createPortal(<dialog ref={sheet} className="track-action-sheet" data-track-selection-menu="" aria-label={label}
    onCancel={(event) => { event.preventDefault(); onCancel(); }}
    onKeyDown={(event) => event.stopPropagation()}
    onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
    <div className="track-action-sheet-surface">{children}</div>
  </dialog>, document.body);
}
