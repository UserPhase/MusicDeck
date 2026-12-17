import { queryLayoutElement } from "../test-utils/domLayout";
import {
  fireEvent,
  render,
  screen,
} from "@testing-library/react";

import PlaylistCover from "./PlaylistCover";

import {
  getCoverUrl,
} from "../api/musicdeck";


jest.mock("../api/musicdeck", () => ({
  getCoverUrl: jest.fn(),
}));


beforeEach(() => {
  jest.clearAllMocks();
  getCoverUrl.mockImplementation(
    (id) => (id ? `/api/artwork/${id}` : null)
  );
});


test("renders the resolved playlist artwork reference", () => {
  render(
    <PlaylistCover
      playlist={{
        name: "Road trip",
        coverArt: "mdplart_abc123_mdpl_1",
        coverMode: "collage",
      }}
    />
  );

  const image = screen.getByAltText("Road trip cover");
  expect(image).toHaveAttribute("loading", "lazy");
  expect(image).toHaveAttribute("decoding", "async");

  expect(image).toHaveAttribute(
    "src",
    "/api/artwork/mdplart_abc123_mdpl_1"
  );
});

test("featured artwork can load eagerly at its requested size", () => {
  render(<PlaylistCover playlist={{ name: "Featured", coverArt: "featured" }} size={320} eager />);

  const image = screen.getByAltText("Featured cover");
  expect(image).toHaveAttribute("loading", "eager");
  expect(image).toHaveAttribute("decoding", "async");
  expect(image).toHaveAttribute("width", "320");
  expect(image).toHaveAttribute("height", "320");
  expect(getCoverUrl).toHaveBeenCalledWith("featured", 320);
});


test("custom and automatic artwork use the same opaque reference", () => {
  const { rerender } = render(
    <PlaylistCover
      playlist={{
        name: "Road trip",
        coverArt: "mdplart_collage1_mdpl_1",
        coverMode: "collage",
      }}
    />
  );

  rerender(
    <PlaylistCover
      playlist={{
        name: "Road trip",
        coverArt: "mdplart_custom1_mdpl_1",
        coverMode: "custom",
      }}
    />
  );

  expect(screen.getByAltText("Road trip cover")).toHaveAttribute(
    "src",
    "/api/artwork/mdplart_custom1_mdpl_1"
  );
});


test("falls back to the placeholder without artwork or on a failed load", () => {
  const { container, rerender } = render(
    <PlaylistCover playlist={{ name: "Empty", coverArt: null }} />
  );

  expect(
    queryLayoutElement(container, ".playlist-cover-icon")
  ).toBeInTheDocument();

  rerender(
    <PlaylistCover
      playlist={{ name: "Broken", coverArt: "mdplart_abc123_mdpl_2" }}
    />
  );

  fireEvent.error(screen.getByAltText("Broken cover"));

  expect(
    queryLayoutElement(container, ".playlist-cover-icon")
  ).toBeInTheDocument();
});
