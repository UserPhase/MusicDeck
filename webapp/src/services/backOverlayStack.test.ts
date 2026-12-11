import { dismissTopBackOverlay, registerBackOverlay } from "./backOverlayStack";

afterEach(() => {
  while (dismissTopBackOverlay()) {
    // Drain any remaining test entries.
  }
});

test("dismisses stacked overlays in LIFO order and returns false when empty", () => {
  const closed: string[] = [];
  const unregisterBottom = registerBackOverlay(() => { closed.push("drawer"); });
  const unregisterTop = registerBackOverlay(() => { closed.push("sheet"); });

  expect(window.__musicdeckDismissOverlay?.()).toBe(true);
  expect(closed).toEqual(["sheet"]);

  expect(window.__musicdeckDismissOverlay?.()).toBe(true);
  expect(closed).toEqual(["sheet", "drawer"]);

  expect(window.__musicdeckDismissOverlay?.()).toBe(false);
  unregisterBottom();
  unregisterTop();
});

test("consumes Back without popping when a busy overlay rejects dismissal", () => {
  let busy = true;
  const onClose = jest.fn(() => (busy ? false : true));
  const unregister = registerBackOverlay(onClose);

  expect(dismissTopBackOverlay()).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);

  busy = false;
  expect(dismissTopBackOverlay()).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(dismissTopBackOverlay()).toBe(false);
  unregister();
});
