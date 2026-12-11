import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { randomFillSync } from "crypto";
import AndroidConnection from "./AndroidConnection";

jest.mock("@tauri-apps/api/core", () => ({
  ...jest.requireActual("@tauri-apps/api/core"),
  invoke: jest.fn(),
}));

const settingsKey = "musicdeck:android:connection";
const gateway = "http://192.168.1.50:8080";

beforeAll(() => {
  if (!window.crypto) {
    Object.defineProperty(window, "crypto", { configurable: true, value: { getRandomValues: randomFillSync } });
  }
});

function submitWith(name) {
  const button = screen.getByRole("button", { name });
  const event = createEvent.submit(button.form);
  Object.defineProperty(event, "submitter", { value: button });
  fireEvent(button.form, event);
}

beforeEach(() => {
  invoke.mockReset();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

test("shows the branded logo splash instead of connecting text while opening the saved server", async () => {
  localStorage.setItem(settingsKey, JSON.stringify({ serverUrl: `${gateway}/`, localNetwork: true }));
  invoke.mockResolvedValue(`${gateway}/`);
  render(<AndroidConnection />);

  expect(screen.queryByLabelText("Server URL")).not.toBeInTheDocument();
  expect(screen.queryByText(/Connecting to MusicDeck/i)).not.toBeInTheDocument();
  expect(screen.getByRole("status", { name: "Loading MusicDeck" })).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "MusicDeck" })).toBeInTheDocument();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("connect_musicdeck_server", {
    serverUrl: `${gateway}/`, localNetwork: true, open: true, resumeSaved: true, requestId: expect.any(String),
  }));
});

test("dismisses the logo splash into an actionable error if opening the saved server times out", async () => {
  jest.useFakeTimers();
  try {
    localStorage.setItem(settingsKey, JSON.stringify({ serverUrl: `${gateway}/`, localNetwork: true }));
    invoke.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(undefined);
    render(<AndroidConnection />);

    expect(screen.getByRole("status", { name: "Loading MusicDeck" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    act(() => { jest.advanceTimersByTime(10_000); });
    expect(screen.queryByRole("status", { name: "Loading MusicDeck" })).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/took too long|in time/i);
    expect(screen.getByRole("button", { name: "Retry connection" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change server" })).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("cancel_musicdeck_server_connection", { requestId: expect.any(String) });
  } finally {
    jest.useRealTimers();
  }
});

test("keeps the saved server on failure and lets the user open setup intentionally", async () => {
  const saved = { serverUrl: `${gateway}/`, localNetwork: false };
  localStorage.setItem(settingsKey, JSON.stringify(saved));
  invoke.mockRejectedValue("Could not open MusicDeck.");
  const { unmount } = render(<AndroidConnection />);

  expect(await screen.findByRole("alert")).toHaveTextContent("Could not open MusicDeck.");
  expect(screen.queryByLabelText("Server URL")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Change server" }));
  expect(screen.getByLabelText("Server URL")).toHaveValue(`${gateway}/`);
  unmount();
  render(<AndroidConnection />);
  expect(screen.getByLabelText("Server URL")).toHaveValue(`${gateway}/`);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem(settingsKey))).toEqual(saved);
});

test("opens setup with the saved address when returning from the gateway", () => {
  localStorage.setItem(settingsKey, JSON.stringify({ serverUrl: `${gateway}/`, localNetwork: true }));
  window.history.replaceState(null, "", "/?setup=1");
  render(<AndroidConnection />);

  expect(screen.getByLabelText("Server URL")).toHaveValue(`${gateway}/`);
  expect(window.location.search).toBe("");
  expect(invoke).not.toHaveBeenCalled();
});

test("tests the entered gateway without changing the saved server, then saves it on Connect", async () => {
  invoke.mockResolvedValue(`${gateway}/`);
  render(<AndroidConnection />);
  const url = screen.getByLabelText("Server URL");
  expect(url).toHaveValue("");
  fireEvent.change(url, { target: { value: gateway } });
  fireEvent.click(screen.getByRole("checkbox"));

  submitWith("Test connection");
  expect(await screen.findByRole("status")).toHaveTextContent(gateway);
  expect(invoke).toHaveBeenLastCalledWith("connect_musicdeck_server", {
    serverUrl: gateway, localNetwork: true, open: false, requestId: expect.any(String),
  });
  expect(localStorage.getItem(settingsKey)).toBeNull();

  submitWith("Connect");
  expect(await screen.findByDisplayValue(`${gateway}/`)).toBeInTheDocument();
  expect(invoke).toHaveBeenLastCalledWith("connect_musicdeck_server", {
    serverUrl: gateway, localNetwork: true, open: true, requestId: expect.any(String),
  });
  expect(JSON.parse(localStorage.getItem(settingsKey))).toEqual({ serverUrl: `${gateway}/`, localNetwork: true });
});

test("coalesces repeated resume events and cancels native work on unmount", async () => {
  localStorage.setItem(settingsKey, JSON.stringify({ serverUrl: `${gateway}/`, localNetwork: true }));
  let resolve;
  invoke.mockReturnValueOnce(new Promise((complete) => { resolve = complete; })).mockResolvedValue(undefined);
  const { unmount } = render(<AndroidConnection />);

  fireEvent(window, new Event("musicdeck:android-launcher-resume"));
  fireEvent(window, new Event("musicdeck:android-launcher-resume"));
  expect(invoke).toHaveBeenCalledTimes(1);
  const { requestId } = invoke.mock.calls[0][1];
  unmount();
  expect(invoke).toHaveBeenLastCalledWith("cancel_musicdeck_server_connection", { requestId });
  await act(async () => { resolve(`${gateway}/`); });
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("ignores a manual connect result after the launcher leaves the page", async () => {
  let resolve;
  invoke.mockReturnValueOnce(new Promise((complete) => { resolve = complete; })).mockResolvedValue(undefined);
  render(<AndroidConnection />);
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: gateway } });
  submitWith("Connect");
  const { requestId } = invoke.mock.calls[0][1];

  fireEvent(window, new Event("pagehide"));
  expect(invoke).toHaveBeenLastCalledWith("cancel_musicdeck_server_connection", { requestId });
  await act(async () => { resolve(`${gateway}/`); });
  expect(localStorage.getItem(settingsKey)).toBeNull();
});

test("reports a native connection failure and opens releases through Android", async () => {
  const error = "The API responded, but the web app was unavailable.";
  invoke.mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
  render(<AndroidConnection />);
  fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: gateway } });
  submitWith("Connect");
  expect(await screen.findByRole("alert")).toHaveTextContent(error);
  expect(localStorage.getItem(settingsKey)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Android APK releases" }));
  expect(invoke).toHaveBeenLastCalledWith("open_musicdeck_android_releases");
  await waitFor(() => expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled());
});
