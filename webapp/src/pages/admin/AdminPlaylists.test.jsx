import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import AdminPlaylists from "./AdminPlaylists";
import { request } from "../../api/musicdeck";
import { useAuth } from "../../context/AuthContext";

jest.mock("../../api/musicdeck", () => ({ request: jest.fn() }));
jest.mock("../../context/AuthContext", () => ({ useAuth: jest.fn() }));

const item = {
  id: "p1", name: "Private playlist", ownerName: "Listener A", ownerUsername: "alice",
  visibility: "PRIVATE", editRevision: 4, sharingRevision: 2, description: "Notes",
};
beforeEach(() => {
  jest.clearAllMocks();
  useAuth.mockReturnValue({ session: { id: "admin-a", role: "admin" } });
});

test("uses a separate paged endpoint and sends both current revisions on explicit maintenance", async () => {
  request.mockResolvedValue({ items: [item], nextOffset: 50 });
  render(<AdminPlaylists />);
  expect(await screen.findByText("Private playlist")).toBeVisible();
  expect(screen.getByText(/Listener A.*@alice.*Private/)).toBeVisible();
  expect(request.mock.calls[0][0]).toContain("/api/v1/admin/playlists?actorId=admin-a");
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await waitFor(() => expect(request.mock.calls.some(([url]) => url.includes("offset=50"))).toBe(true));
  await screen.findByText("Private playlist");
  fireEvent.click(screen.getByRole("button", { name: "Edit details" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "New name" } });
  fireEvent.click(screen.getByRole("button", { name: "Save details" }));
  await waitFor(() => expect(request).toHaveBeenCalledWith(
    "/api/v1/admin/playlists/p1/maintenance",
    expect.objectContaining({ method: "POST", cache: "no-store", body: JSON.stringify({
      actorId: "admin-a", editRevision: 4, sharingRevision: 2, action: { type: "details", name: "New name", description: "Notes" },
    }) }),
  ));
});

test("discards private admin results on account switch and demotion, including pending requests", async () => {
  let finishOld;
  request.mockImplementation(url => url.includes("admin-a")
    ? new Promise(resolve => { finishOld = resolve; })
    : Promise.resolve({ items: [{ ...item, id: "p2", name: "Other admin result" }], nextOffset: null }));
  const { rerender } = render(<AdminPlaylists />);
  const oldSignal = request.mock.calls[0][1].signal;
  useAuth.mockReturnValue({ session: { id: "admin-b", role: "admin" } });
  rerender(<AdminPlaylists />);
  expect(oldSignal.aborted).toBe(true);
  await screen.findByText("Other admin result");
  await act(async () => finishOld({ items: [item], nextOffset: null }));
  expect(screen.queryByText("Private playlist")).not.toBeInTheDocument();
  useAuth.mockReturnValue({ session: { id: "admin-b", role: "user" } });
  rerender(<AdminPlaylists />);
  expect(screen.queryByText("Other admin result")).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Playlist maintenance" })).not.toBeInTheDocument();
});
