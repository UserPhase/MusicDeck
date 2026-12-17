import {
  useState,
} from "react";

import {
  getCoverUrl,
} from "../api/musicdeck";


/*
 * PLAYLIST COVER
 *
 * Single resolution point for playlist cover art so the sidebar, Home cards,
 * playlist cards, the playlist page, search results, and the player all
 * render the same image. No component resolves playlist artwork on its own.
 *
 * A playlist resolves server-side to either its custom artwork or the
 * automatic 2x2 collage of its first four tracks. Both arrive as the same
 * opaque MusicDeck artwork reference, so this component never needs to know
 * which mode is active. `size` is a thumbnail hint in pixels, forwarded to
 * the artwork proxy so small UI surfaces do not fetch full-size art. The note
 * placeholder is used only when a playlist has no resolvable artwork at all,
 * or the artwork request fails.
 */

function playlistInitials(name) {
  const words = name?.trim().split(/\s+/).filter(Boolean) ?? [];
  const letters = words.length > 1
    ? words.slice(0, 2).map(word => Array.from(word)[0])
    : Array.from(words[0] ?? "").slice(0, 2);
  return letters.join("").toLocaleUpperCase();
}

function PlaylistCover({
  playlist,
  size,
  eager = false,
  placeholderClassName = "playlist-cover-icon",
  initialsFallback = false,
}) {

  const [
    failed,
    setFailed,
  ] = useState(false);

  const coverArt =
    playlist?.coverArt || null;

  /*
   * A playlist whose artwork reference changes (custom art uploaded or
   * removed, or its first tracks reordered) must retry rather than stay
   * stuck on a previous failure.
   */

  const [
    lastCoverArt,
    setLastCoverArt,
  ] = useState(coverArt);

  if (lastCoverArt !== coverArt) {
    setLastCoverArt(coverArt);
    setFailed(false);
  }


  const url =
    failed
      ? null
      : getCoverUrl(
          coverArt,
          size
        );


  if (!url) {
    const initials = initialsFallback ? playlistInitials(playlist?.name || playlist?.title) : "";

    return (

      <div
        className={placeholderClassName}
        aria-hidden="true"
      >
        {initials || "♫"}
      </div>

    );

  }


  return (

    <img
      src={url}
      loading={eager ? "eager" : "lazy"}
      decoding="async"

      width={size || undefined}

      height={size || undefined}

      alt={
        `${playlist?.name ||
          playlist?.title ||
          "Playlist"} cover`
      }

      onError={() =>
        setFailed(true)
      }
    />

  );

}


export default PlaylistCover;

export function LikedSongsCover({ className }) {
  return <div className={`liked-cover ${className}`} aria-hidden="true">{"\u2665"}</div>;
}
