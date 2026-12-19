import { useMemo } from "react";
import TrackActionScope from "./TrackActionScope";
import TrackRow from "./TrackRow";
import { TrackProgress } from "./Player";

export const MOBILE_DISCOVERY_TRACK_LIMIT = 3;

export default function DiscoveryTrackList({ tracks, listId, onPlay, className, mobile = false,
  showArtwork = false, compactTile = false, soundcloud = false, showQualityBadge }) {
  const visible = useMemo(() => mobile ? tracks.slice(0, MOBILE_DISCOVERY_TRACK_LIMIT) : tracks, [tracks, mobile]);
  return <TrackActionScope tracks={visible} dataKey={listId}>
    <div className={`${className} track-list--compact${soundcloud ? " soundcloud-stream" : mobile ? " track-list--mobile-discovery" : ""}`}
      role="table" aria-label="Songs">
      {visible.map((song, index) => <TrackRow key={`${song.id}-${index}`} song={song} index={index}
        mobile={mobile && !soundcloud} showAlbum={false} showArtwork={showArtwork || mobile || soundcloud}
        onPlay={onPlay} compactTile={compactTile && !soundcloud} showQualityBadge={showQualityBadge}
        playbackProgress={soundcloud ? <TrackProgress title={song.title || "track"} /> : undefined} />)}
    </div>
  </TrackActionScope>;
}
