import { useEffect, useRef } from "react";

type OverlayCloseHandler = () => boolean | void;

interface BackOverlayEntry {
  id: number;
  close: OverlayCloseHandler;
}

declare global {
  interface Window {
    __musicdeckDismissOverlay?: () => boolean;
  }
}

let nextOverlayId = 1;
const overlayStack: BackOverlayEntry[] = [];

/**
 * Invokes the topmost registered non-playback overlay's close handler.
 * Returns true if an overlay consumed the Back press, false otherwise.
 */
export function dismissTopBackOverlay(): boolean {
  const top = overlayStack[overlayStack.length - 1];
  if (!top) return false;
  const result = top.close();
  // Returning false explicitly indicates the overlay is busy/non-dismissible,
  // but Back is still consumed so the underlying page does not navigate away.
  if (result === false) return true;
  const index = overlayStack.findIndex((entry) => entry.id === top.id);
  if (index >= 0) overlayStack.splice(index, 1);
  return true;
}

export function registerBackOverlay(close: OverlayCloseHandler): () => void {
  const id = nextOverlayId++;
  overlayStack.push({ id, close });
  if (typeof window !== "undefined") {
    window.__musicdeckDismissOverlay = dismissTopBackOverlay;
  }
  return () => {
    const index = overlayStack.findIndex((entry) => entry.id === id);
    if (index >= 0) overlayStack.splice(index, 1);
  };
}

export function useBackOverlay(active: boolean, onClose: OverlayCloseHandler): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!active) return undefined;
    return registerBackOverlay(() => closeRef.current());
  }, [active]);
}

if (typeof window !== "undefined") {
  window.__musicdeckDismissOverlay = dismissTopBackOverlay;
}
