import { act } from "react";

// Let promise-based mocks settle and flush the React updates they schedule.
export function flushReactUpdates() {
  return act(async () => {
    await Promise.resolve();
  });
}
