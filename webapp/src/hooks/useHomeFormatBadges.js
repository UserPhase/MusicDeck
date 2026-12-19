import { useSyncExternalStore } from "react";

export const HOME_FORMAT_BADGES_KEY = "uiHomeFormatBadges";
const CHANGE_EVENT = "musicdeck:home-format-badges-changed";

function readPreference() {
  try {
    return window.localStorage.getItem(HOME_FORMAT_BADGES_KEY) === "true";
  } catch {
    return false;
  }
}

function subscribe(notify) {
  const events = [CHANGE_EVENT, "storage", "musicdeck:preferences-restored"];
  events.forEach(event => window.addEventListener(event, notify));
  return () => events.forEach(event => window.removeEventListener(event, notify));
}

export function setHomeFormatBadges(enabled) {
  // This is a device appearance preference, independent of audio settings.
  window.localStorage.setItem(HOME_FORMAT_BADGES_KEY, String(enabled));
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useHomeFormatBadges() {
  return useSyncExternalStore(subscribe, readPreference, () => false);
}
