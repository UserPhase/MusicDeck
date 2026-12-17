import { getUserSettings } from "../api/musicdeck";

const pending = new WeakMap();

// The session object identifies the current sign-in, even when the same
// account signs back in while an earlier request is still in flight.
export function getBootstrapPreferences(session) {
  const current = pending.get(session);
  if (current) return current;
  const request = Promise.resolve().then(() => getUserSettings()).finally(() => {
    pending.delete(session);
  });
  pending.set(session, request);
  return request;
}
