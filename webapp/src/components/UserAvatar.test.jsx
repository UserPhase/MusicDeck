import { fireEvent, render, screen } from "@testing-library/react";

import UserAvatar from "./UserAvatar";

test("renders initials when the user has no uploaded avatar", () => {
  render(<UserAvatar user={{ displayName: "Sam" }} />);
  expect(screen.getByText("SA")).toBeInTheDocument();
  expect(screen.queryByAltText("")).toBeNull();
});

test("renders the uploaded photo and falls back to initials if it fails to load", () => {
  const user = { displayName: "Sam", avatarUrl: "/api/users/u1/avatar?v=1" };
  const { rerender } = render(<UserAvatar user={user} />);

  const img = screen.queryByAltText("");
  expect(img).toHaveAttribute("src", user.avatarUrl);

  fireEvent.error(img);
  expect(screen.queryByAltText("")).toBeNull();
  expect(screen.getByText("SA")).toBeInTheDocument();

  // A new upload yields a new versioned URL, which retries the photo.
  rerender(<UserAvatar user={{ ...user, avatarUrl: "/api/users/u1/avatar?v=2" }} />);
  expect(screen.queryByAltText("")).toHaveAttribute("src", "/api/users/u1/avatar?v=2");
});
