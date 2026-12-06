import { useCallback, useEffect, useRef, useState } from "react";
import { updateUserSettings } from "../api/musicdeck";

const SAVE_DELAY_MS = 250;

export function useSettingsAutosave() {
  const [status, setStatus] = useState({ saving: false, error: "", saved: false });
  const queue = useRef({ pending: {}, inFlight: false, timer: null, active: false });

  const flush = useCallback(async () => {
    const state = queue.current;
    clearTimeout(state.timer);
    state.timer = null;
    if (state.inFlight || !Object.keys(state.pending).length) return;
    state.inFlight = true;
    try {
      while (Object.keys(state.pending).length) {
        const changes = state.pending;
        state.pending = {};
        try {
          await updateUserSettings(changes);
        } catch (error) {
          state.pending = { ...changes, ...state.pending };
          if (state.active) setStatus({ saving: false, saved: false,
            error: error instanceof Error ? error.message : "Could not sync settings." });
          return;
        }
      }
      if (state.active) setStatus({ saving: false, error: "", saved: true });
    } finally { state.inFlight = false; }
  }, []);

  useEffect(() => {
    const state = queue.current;
    state.active = true;
    return () => { state.active = false; void flush(); };
  }, [flush]);

  const save = useCallback((changes) => {
    const state = queue.current;
    Object.assign(state.pending, changes);
    setStatus({ saving: true, error: "", saved: false });
    clearTimeout(state.timer);
    state.timer = setTimeout(flush, SAVE_DELAY_MS);
  }, [flush]);

  return { ...status, save, retry: () => save({}) };
}
