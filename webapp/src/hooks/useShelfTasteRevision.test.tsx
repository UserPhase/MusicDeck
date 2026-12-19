import { act, renderHook } from "@testing-library/react";
import { RECOMMENDATION_FEEDBACK_CHANGED_EVENT } from "../api/musicdeck";
import { tasteProfileStore } from "../services/TasteProfileStore";
import { useShelfTasteRevision } from "./useShelfTasteRevision";

jest.mock("../services/TasteProfileStore", () => ({ tasteProfileStore: {
  getSnapshot: jest.fn(), subscribe: jest.fn(), refresh: jest.fn(),
} }));

test("only exposes the loaded revision of the active owner and refreshes on its feedback", () => {
  let state = { owner: "alice", loaded: true, revision: 3 };
  let change = () => {};
  (tasteProfileStore.getSnapshot as jest.Mock).mockImplementation(() => state);
  (tasteProfileStore.subscribe as jest.Mock).mockImplementation(listener => { change = listener; return () => {}; });
  const { result, rerender, unmount } = renderHook(({ owner }) => useShelfTasteRevision(owner), { initialProps: { owner: "alice" } });
  expect(result.current).toBe(3);
  act(() => { state = { ...state, revision: 4 }; change(); });
  expect(result.current).toBe(4);
  act(() => window.dispatchEvent(new Event(RECOMMENDATION_FEEDBACK_CHANGED_EVENT)));
  expect(tasteProfileStore.refresh).toHaveBeenCalledTimes(1);
  rerender({ owner: "bob" });
  expect(result.current).toBeNull();
  act(() => window.dispatchEvent(new Event(RECOMMENDATION_FEEDBACK_CHANGED_EVENT)));
  expect(tasteProfileStore.refresh).toHaveBeenCalledTimes(1);
  act(() => { state = { owner: "bob", loaded: false, revision: 5 }; change(); });
  expect(result.current).toBeNull();
  act(() => { state = { ...state, loaded: true }; change(); });
  expect(result.current).toBe(5);
  unmount();
});
