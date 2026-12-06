import { render, screen, waitFor } from "@testing-library/react";
import App from "./App";

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  global.fetch = jest.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        authenticated: false,
        user: null,
      }),
    })
  );
});

test("renders the MusicDeck login screen when unauthenticated", async () => {
  render(<App />);

  const form = await screen.findByRole("form", { name: /welcome back/i });
  const logo = screen.getByRole("img", { name: "MusicDeck" });
  expect(form).not.toContainElement(logo);
  expect(logo.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("switches the sign-in mark to the transparent artwork in light mode", async () => {
  render(<App />);

  const mark = await screen.findByRole("img", { name: "MusicDeck" });
  expect(mark).toHaveAttribute("src", expect.stringMatching(/\/musicdeck-192\.png$/));

  document.documentElement.dataset.theme = "light";
  await waitFor(() => expect(mark).toHaveAttribute("src", expect.stringMatching(/\/musicdeck-light-192\.png$/)));
});
