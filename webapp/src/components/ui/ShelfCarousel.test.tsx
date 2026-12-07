import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ShelfCarousel from "./ShelfCarousel";

test("pages with native scrolling and updates arrows and keyboard focus at the edges", () => {
  render(<ShelfCarousel label="Albums"><a href="/album/1">Album 1</a></ShelfCarousel>);
  const viewport = screen.getByRole("group", { name: "Albums" });
  let position = 0;
  const scrollBy = jest.fn();
  Object.defineProperties(viewport, {
    clientWidth: { value: 500 },
    scrollWidth: { value: 900 },
    scrollLeft: { get: () => position },
    scrollBy: { value: scrollBy },
  });
  fireEvent.scroll(viewport);
  expect(screen.queryByRole("button", { name: "Scroll Albums left" })).not.toBeInTheDocument();

  const next = screen.getByRole("button", { name: "Scroll Albums right" });
  expect(next).toHaveAttribute("aria-controls", viewport.id);
  next.focus();
  fireEvent.click(next);
  expect(scrollBy).toHaveBeenLastCalledWith({ left: 400, behavior: "smooth" });

  position = 398;
  fireEvent.scroll(viewport);
  expect(next).not.toBeInTheDocument();
  const previous = screen.getByRole("button", { name: "Scroll Albums left" });
  expect(previous).toHaveFocus();
  fireEvent.click(previous);
  expect(scrollBy).toHaveBeenLastCalledWith({ left: -400, behavior: "smooth" });

  position = 2;
  fireEvent.scroll(viewport);
  expect(previous).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Scroll Albums right" })).toHaveFocus();
});

test("rechecks overflow when list items and available width change", async () => {
  const { rerender } = render(<ShelfCarousel as="ul" label="Playlists"><li>First</li></ShelfCarousel>);
  const viewport = screen.getByRole("list", { name: "Playlists" });
  let width = 250;
  let itemsWidth = 180;
  Object.defineProperties(viewport, {
    clientWidth: { get: () => width },
    scrollWidth: { get: () => Math.max(width, itemsWidth) },
  });
  expect(screen.queryByRole("button")).not.toBeInTheDocument();

  itemsWidth = 360;
  rerender(<ShelfCarousel as="ul" label="Playlists"><li>First</li><li>Second</li></ShelfCarousel>);
  expect(await screen.findByRole("button", { name: "Scroll Playlists right" })).toBeVisible();
  width = 400;
  fireEvent(window, new Event("resize"));
  await waitFor(() => expect(screen.queryByRole("button")).not.toBeInTheDocument());
});
