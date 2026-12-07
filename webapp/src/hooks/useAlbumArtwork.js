import { useMemo, useRef, useState } from "react";
import { albumArtworkFallback, artworkCandidates } from "../utils/resolveArtworkUrl";
import { getEffectiveAlbumCover } from "../utils/resolveAlbumArtwork";
import { usePrivacy } from "../context/PrivacyContext";

export function useAlbumArtwork(item, size = 360) {
  const { canArtwork } = usePrivacy();
  const [failures, setFailures] = useState({ key: null, urls: [] });
  const fallback = canArtwork ? albumArtworkFallback(item) : null;
  const effective = useMemo(() => canArtwork ? getEffectiveAlbumCover(item, size) : artworkCandidates(item, size)[0] || null, [item, size, canArtwork]);
  const candidates = [...new Set([effective, ...artworkCandidates(item, size), fallback].filter(Boolean))];
  const key = JSON.stringify([item?.id, candidates]);
  const currentKey = useRef(key);
  currentKey.current = key;
  const failed = failures.key === key ? failures.urls : [];
  const url = candidates.find((candidate) => candidate && !failed.includes(candidate)) || null;
  return {
    url,
    onError: () => {
      if (url && currentKey.current === key) setFailures((previous) => {
        const urls = previous.key === key ? previous.urls : [];
        return { key, urls: urls.includes(url) ? urls : [...urls, url] };
      });
    },
  };
}
