import { useEffect, useSyncExternalStore } from "react";
import { RECOMMENDATION_FEEDBACK_CHANGED_EVENT } from "../api/musicdeck";
import { tasteProfileStore } from "../services/TasteProfileStore";

/** Use the existing account preference store; do not make a new state request on navigation. */
export function useShelfTasteRevision(owner: string | number | null | undefined): number | null {
  const getRevision = () => {
    const state = tasteProfileStore.getSnapshot();
    return owner != null && state.owner === String(owner) && state.loaded ? state.revision : null;
  };
  const revision = useSyncExternalStore(tasteProfileStore.subscribe, getRevision, getRevision);
  useEffect(() => {
    const refresh = () => {
      if (owner != null && tasteProfileStore.getSnapshot().owner === String(owner)) void tasteProfileStore.refresh();
    };
    if (RECOMMENDATION_FEEDBACK_CHANGED_EVENT) window.addEventListener(RECOMMENDATION_FEEDBACK_CHANGED_EVENT, refresh);
    return () => {
      if (RECOMMENDATION_FEEDBACK_CHANGED_EVENT) window.removeEventListener(RECOMMENDATION_FEEDBACK_CHANGED_EVENT, refresh);
    };
  }, [owner]);
  return revision;
}
