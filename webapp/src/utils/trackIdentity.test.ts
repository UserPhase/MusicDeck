import {
  areTracksEquivalent,
  canonicalTrackKey,
  deduplicateEquivalentTracks,
  extractTrackVersionSignature,
  TrackEquivalenceIndex,
} from "./trackIdentity";

describe("canonical track identity and equivalence", () => {
  const single = {
    id: "single-1",
    title: "Midnight City",
    artist: "M83",
    album: "Midnight City - Single",
    duration: 243,
  };

  const album = {
    id: "album-1",
    title: "Midnight City",
    artist: "M83",
    album: "Hurry Up, We're Dreaming",
    duration: 245,
  };

  test("matches Single and Album releases of the same recording within 3s duration tolerance", () => {
    expect(areTracksEquivalent(single, album)).toBe(true);
    expect(canonicalTrackKey(single)).toBe(canonicalTrackKey(album));
    expect(canonicalTrackKey(single)).toBe("rec:m83::midnight city");
  });

  test("normalizes release edition suffixes, accents, ampersands, and featuring credits", () => {
    const a = {
      id: "t1",
      title: "Café (Single Version) (feat. Guest)",
      artist: "Simon & Garfunkel",
      duration: 180,
    };
    const b = {
      id: "t2",
      title: "Cafe",
      artistCredits: [{ id: "ar1", name: "Simon and Garfunkel" }],
      duration: 182,
    };
    expect(areTracksEquivalent(a, b)).toBe(true);
    expect(canonicalTrackKey(a)).toBe(canonicalTrackKey(b));
  });

  test("prefers exact MusicBrainz Recording ID and ISRC and rejects conflicting strong IDs", () => {
    const mbA = { id: "a", title: "Track", artist: "Artist", duration: 200, identityHints: { musicBrainzId: "MBID-1234" } };
    const mbB = { id: "b", title: "Track (Alt Title)", artist: "Artist", duration: 215, identityHints: { musicBrainzId: "mbid1234" } };
    const mbConflict = { id: "c", title: "Track", artist: "Artist", duration: 200, identityHints: { musicBrainzId: "MBID-9999" } };

    expect(areTracksEquivalent(mbA, mbB)).toBe(true);
    expect(canonicalTrackKey(mbA)).toBe("mbid:mbid1234");
    expect(areTracksEquivalent(mbA, mbConflict)).toBe(false);

    const isrcA = { id: "i1", title: "Song", artist: "Band", duration: 190, identityHints: { isrc: "US-ABC-21-00001" } };
    const isrcB = { id: "i2", title: "Song", artist: "Band", duration: 190, metadata: { isrc: "usabc2100001" } };
    const isrcConflict = { id: "i3", title: "Song", artist: "Band", duration: 190, identityHints: { isrc: "US-ABC-21-00002" } };

    expect(areTracksEquivalent(isrcA, isrcB)).toBe(true);
    expect(canonicalTrackKey(isrcA)).toBe("isrc:usabc2100001");
    expect(areTracksEquivalent(isrcA, isrcConflict)).toBe(false);
  });

  test.each([
    ["Remix", "Midnight City (Eric Prydz Private Remix)"],
    ["Live", "Midnight City (Live)"],
    ["Acoustic", "Midnight City (Acoustic)"],
    ["Instrumental", "Midnight City (Instrumental)"],
    ["Demo", "Midnight City (Demo)"],
    ["Extended", "Midnight City (Extended Mix)"],
    ["Radio Edit", "Midnight City (Radio Edit)"],
    ["Sped Up", "Midnight City (Sped Up)"],
    ["Slowed", "Midnight City (Slowed + Reverb)"],
    ["Remaster", "Midnight City (2021 Remastered)"],
  ])("does not falsely match studio track against %s version", (_label, variantTitle) => {
    const variant = { ...album, id: `var-${_label}`, title: variantTitle, duration: 243 };
    expect(extractTrackVersionSignature(variantTitle)).not.toBe("");
    expect(areTracksEquivalent(single, variant)).toBe(false);
    expect(canonicalTrackKey(single)).not.toBe(canonicalTrackKey(variant));
  });

  test("rejects duration mismatches outside 3s tolerance and different artists or songs", () => {
    const tooLong = { ...album, id: "album-long", duration: 248 };
    const differentArtist = { ...album, id: "other-artist", artist: "Kavinsky" };
    const differentSong = { ...album, id: "other-song", title: "Wait" };

    expect(areTracksEquivalent(single, tooLong)).toBe(false);
    expect(areTracksEquivalent(single, differentArtist)).toBe(false);
    expect(areTracksEquivalent(single, differentSong)).toBe(false);
  });

  test("TrackEquivalenceIndex resolves direct ID first and canonical recording fallback second", () => {
    const index = new TrackEquivalenceIndex<string>();
    index.add(single, "single-1");

    expect(index.find(single)).toBe("single-1");
    expect(index.find(album)).toBe("single-1");
    expect(index.find({ ...album, id: "live-1", title: "Midnight City (Live)" })).toBeUndefined();
    expect(index.find({ ...album, id: "dur-mismatch", duration: 260 })).toBeUndefined();
  });

  test("deduplicateEquivalentTracks collapses single/album duplicates preferring downloaded, liked, and album copies", () => {
    const remix = { ...album, id: "remix-1", title: "Midnight City (Remix)", duration: 300 };

    // Prefers Album release over Single release when neither is downloaded/liked
    const preferAlbum = deduplicateEquivalentTracks([single, album, remix]);
    expect(preferAlbum.map((t) => t.id)).toEqual(["album-1", "remix-1"]);

    // Prefers downloaded Single over un-downloaded Album
    const preferDownloaded = deduplicateEquivalentTracks([album, single, remix], {
      isDownloaded: (t) => t.id === "single-1",
    });
    expect(preferDownloaded.map((t) => t.id)).toEqual(["single-1", "remix-1"]);

    // Prefers liked copy over non-liked copy
    const preferLiked = deduplicateEquivalentTracks([album, single], {
      isLiked: (t) => t.id === "single-1",
    });
    expect(preferLiked.map((t) => t.id)).toEqual(["single-1"]);
  });
});
