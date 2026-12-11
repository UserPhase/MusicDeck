import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import RouteBoundary, { RootErrorBoundary } from "./RouteBoundary";

function Thrower({ error, shouldThrow = true }) {
  if (shouldThrow) throw error;
  return <div>Recovered content</div>;
}

let consoleError;
beforeEach(() => {
  consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  consoleError.mockRestore();
});

test("RouteBoundary catches runtime route errors without crashing surrounding shell and recovers on Try again or Go Home", () => {
  let broken = true;
  function FlakyPage() {
    if (broken) throw new TypeError("Unexpected null track");
    return <div>Recovered page</div>;
  }

  render(
    <MemoryRouter initialEntries={["/broken"]}>
      <div data-testid="persistent-player">Audio playing</div>
      <RouteBoundary>
        <Routes>
          <Route path="/" element={<div>Home page</div>} />
          <Route path="/broken" element={<FlakyPage />} />
        </Routes>
      </RouteBoundary>
    </MemoryRouter>
  );

  expect(screen.getByTestId("persistent-player")).toHaveTextContent("Audio playing");
  expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
  expect(screen.getByRole("link", { name: "Go Home" })).toHaveAttribute("href", "/");

  broken = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(screen.getByText("Recovered page")).toBeInTheDocument();
});

test("RouteBoundary preserves chunk-load error recovery message", () => {
  const chunkError = Object.assign(new Error("Loading chunk 42 failed"), { name: "ChunkLoadError" });
  render(
    <MemoryRouter>
      <RouteBoundary>
        <Thrower error={chunkError} />
      </RouteBoundary>
    </MemoryRouter>
  );

  expect(screen.getByRole("alert")).toHaveTextContent("This page could not load. Reconnect if you are offline, then reload.");
  expect(screen.getByRole("button", { name: "Reload MusicDeck" })).toBeInTheDocument();
});

test("RootErrorBoundary catches top-level crashes and renders a reload recovery screen", () => {
  render(
    <RootErrorBoundary>
      <Thrower error={new Error("Shell crash")} />
    </RootErrorBoundary>
  );

  expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
  expect(screen.getByRole("button", { name: "Reload MusicDeck" })).toBeInTheDocument();
});
