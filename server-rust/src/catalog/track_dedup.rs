//! Canonical recording identity and deduplication for ordered track collections.
//!
//! Mirrors `webapp/src/utils/trackIdentity.ts` so backend and frontend agree on
//! when two tracks (e.g. a Single release and an Album release) represent the
//! same recording—preserving version/mix qualifiers (`live`, `remix`, `acoustic`,
//! `instrumental`, `demo`, `extended`, `radio edit`, `sped up`, `slowed`,
//! `remaster`, etc.) and enforcing a tight `<= 3s` duration tolerance.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::{normalize_music_text, normalize_track_title, version_signature};
use crate::providers::Track;

/// Maximum duration delta (in seconds) allowed for cross-release recording equivalence.
pub(crate) const TRACK_DURATION_TOLERANCE_SECONDS: f64 = 3.0;

#[derive(Default)]
pub(crate) struct TrackDedup {
    ids: HashSet<String>,
    isrcs: HashSet<String>,
    recordings: HashSet<String>,
    by_signature: HashMap<(String, String, String), Vec<Recording>>,
}

struct Recording {
    isrc: String,
    musicbrainz: String,
    duration: Option<f64>,
}

fn code(value: Option<&str>) -> String {
    value
        .unwrap_or_default()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn primary_artist_of(track: &Track) -> &str {
    track
        .artist_credits
        .as_deref()
        .and_then(|credits| credits.first())
        .map(|credit| credit.name.as_str())
        .unwrap_or(&track.artist_name)
}

fn conflicts(left: &str, right: &str) -> bool {
    !left.is_empty() && !right.is_empty() && left != right
}

/// Deterministic canonical recording key for cross-release track matching.
#[must_use]
pub fn canonical_track_key(track: &Track) -> String {
    let hints = track.identity_hints.as_ref();
    let mbid = code(hints.and_then(|h| h.music_brainz_id.as_deref()));
    if !mbid.is_empty() {
        return format!("mbid:{mbid}");
    }
    let isrc = code(hints.and_then(|h| h.isrc.as_deref()));
    if !isrc.is_empty() {
        return format!("isrc:{isrc}");
    }
    let title = normalize_track_title(Some(&track.title));
    let artist = normalize_music_text(Some(primary_artist_of(track)));
    let version = version_signature(Some(&track.title));
    if !matches!(title.as_str(), "" | "unknown title" | "unavailable track")
        && !matches!(artist.as_str(), "" | "unknown artist")
    {
        if version.is_empty() {
            format!("rec:{artist}::{title}")
        } else {
            format!("rec:{artist}::{title}::{version}")
        }
    } else if !track.id.trim().is_empty() {
        format!("id:{}", track.id.trim())
    } else {
        String::new()
    }
}

/// Returns true when two tracks represent the exact same recording across releases.
#[must_use]
pub fn tracks_equivalent(left: &Track, right: &Track) -> bool {
    if !left.id.is_empty() && left.id == right.id {
        return true;
    }
    let left_hints = left.identity_hints.as_ref();
    let right_hints = right.identity_hints.as_ref();
    let left_mbid = code(left_hints.and_then(|h| h.music_brainz_id.as_deref()));
    let right_mbid = code(right_hints.and_then(|h| h.music_brainz_id.as_deref()));
    if !left_mbid.is_empty() && !right_mbid.is_empty() {
        return left_mbid == right_mbid;
    }
    let left_isrc = code(left_hints.and_then(|h| h.isrc.as_deref()));
    let right_isrc = code(right_hints.and_then(|h| h.isrc.as_deref()));
    if !left_isrc.is_empty() && !right_isrc.is_empty() {
        return left_isrc == right_isrc;
    }
    if conflicts(&left_mbid, &right_mbid) || conflicts(&left_isrc, &right_isrc) {
        return false;
    }

    let left_title = normalize_track_title(Some(&left.title));
    let right_title = normalize_track_title(Some(&right.title));
    let left_artist = normalize_music_text(Some(primary_artist_of(left)));
    let right_artist = normalize_music_text(Some(primary_artist_of(right)));
    if matches!(left_title.as_str(), "" | "unknown title" | "unavailable track")
        || matches!(right_title.as_str(), "" | "unknown title" | "unavailable track")
        || matches!(left_artist.as_str(), "" | "unknown artist")
        || matches!(right_artist.as_str(), "" | "unknown artist")
    {
        return false;
    }
    if left_title != right_title || left_artist != right_artist {
        return false;
    }
    if version_signature(Some(&left.title)) != version_signature(Some(&right.title)) {
        return false;
    }
    let left_dur = left.duration_seconds.filter(|&d| d > 0).map(f64::from);
    let right_dur = right.duration_seconds.filter(|&d| d > 0).map(f64::from);
    left_dur
        .zip(right_dur)
        .is_none_or(|(a, b)| (a - b).abs() <= TRACK_DURATION_TOLERANCE_SECONDS)
}

impl TrackDedup {
    pub(crate) fn insert_track(&mut self, track: &Track) -> bool {
        let hints = track.identity_hints.as_ref();
        self.insert_fields(
            &track.id,
            &track.title,
            primary_artist_of(track),
            hints.and_then(|hints| hints.isrc.as_deref()),
            hints.and_then(|hints| hints.music_brainz_id.as_deref()),
            track.duration_seconds.map(f64::from),
        )
    }

    pub(crate) fn insert_fields(
        &mut self,
        id: &str,
        title: &str,
        artist: &str,
        isrc: Option<&str>,
        musicbrainz: Option<&str>,
        duration: Option<f64>,
    ) -> bool {
        self.insert(id, title, artist, isrc, musicbrainz, duration)
    }

    pub(crate) fn insert_history(&mut self, track: &Value) -> bool {
        let first_text = |paths: &[&str]| {
            paths.iter().find_map(|path| {
                track
                    .pointer(path)
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
            })
        };
        let duration = ["/durationSeconds", "/duration", "/metadata/durationSeconds"]
            .iter()
            .find_map(|path| {
                track
                    .pointer(path)
                    .and_then(Value::as_f64)
                    .filter(|value| *value > 0.0)
            });
        self.insert(
            first_text(&["/id", "/trackId"]).unwrap_or_default(),
            first_text(&["/title"]).unwrap_or_default(),
            first_text(&["/artistCredits/0/name", "/artist", "/artistName"]).unwrap_or_default(),
            first_text(&["/identityHints/isrc", "/metadata/isrc", "/isrc"]),
            first_text(&[
                "/identityHints/musicBrainzId",
                "/metadata/musicBrainzId",
                "/musicBrainzId",
            ]),
            duration,
        )
    }

    fn insert(
        &mut self,
        id: &str,
        title: &str,
        artist: &str,
        isrc: Option<&str>,
        musicbrainz: Option<&str>,
        duration: Option<f64>,
    ) -> bool {
        if !id.is_empty() && !self.ids.insert(id.to_owned()) {
            return false;
        }
        let isrc = code(isrc);
        let musicbrainz = code(musicbrainz);
        if (!isrc.is_empty() && self.isrcs.contains(&isrc))
            || (!musicbrainz.is_empty() && self.recordings.contains(&musicbrainz))
        {
            return false;
        }
        let base_title = normalize_track_title(Some(title));
        let norm_artist = normalize_music_text(Some(artist));
        let version = version_signature(Some(title));
        if !matches!(
            base_title.as_str(),
            "" | "unknown title" | "unavailable track"
        ) && !matches!(norm_artist.as_str(), "" | "unknown artist")
        {
            let group = self
                .by_signature
                .entry((base_title, norm_artist, version))
                .or_default();
            let duration = duration.filter(|value| *value > 0.0);
            if group.iter().any(|seen| {
                !conflicts(&isrc, &seen.isrc)
                    && !conflicts(&musicbrainz, &seen.musicbrainz)
                    && duration.zip(seen.duration).is_none_or(|(left, right)| {
                        (left - right).abs() <= TRACK_DURATION_TOLERANCE_SECONDS
                    })
            }) {
                return false;
            }
            group.push(Recording {
                isrc: isrc.clone(),
                musicbrainz: musicbrainz.clone(),
                duration,
            });
        }
        if !isrc.is_empty() {
            self.isrcs.insert(isrc);
        }
        if !musicbrainz.is_empty() {
            self.recordings.insert(musicbrainz);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::IdentityHints;

    fn sample_track(
        id: &str,
        title: &str,
        artist: &str,
        album: &str,
        duration: Option<u32>,
        hints: Option<IdentityHints>,
    ) -> Track {
        Track {
            id: id.to_owned(),
            provider_id: id.to_owned(),
            title: title.to_owned(),
            artist_id: None,
            artist_name: artist.to_owned(),
            artist_credits: None,
            album_id: None,
            album_name: album.to_owned(),
            duration_seconds: duration,
            genres: None,
            moods: None,
            year: None,
            original_release_year: None,
            bpm: None,
            play_count: None,
            last_played_at: None,
            added_at: None,
            track_number: None,
            disc_number: None,
            artwork_id: None,
            artwork_url: None,
            stream_url: format!("/api/tracks/{id}/stream"),
            source_server: None,
            audio_metadata: None,
            replay_gain: None,
            normalization_gain_db: None,
            loudness: None,
            related_artist_ids: None,
            identity_hints: hints,
        }
    }

    #[test]
    fn single_and_album_releases_match_within_3s_tolerance() {
        let single = sample_track("s1", "Midnight City", "M83", "Midnight City - Single", Some(243), None);
        let album = sample_track("a1", "Midnight City", "M83", "Hurry Up, We're Dreaming", Some(245), None);
        assert!(tracks_equivalent(&single, &album));
        assert_eq!(canonical_track_key(&single), canonical_track_key(&album));

        let mut dedup = TrackDedup::default();
        assert!(dedup.insert_track(&single));
        assert!(!dedup.insert_track(&album));
    }

    #[test]
    fn distinct_versions_and_duration_mismatches_do_not_collide() {
        let studio = sample_track("s1", "Midnight City", "M83", "Hurry Up, We're Dreaming", Some(243), None);
        let remix = sample_track("r1", "Midnight City (Remix)", "M83", "Remixes", Some(244), None);
        let live = sample_track("l1", "Midnight City (Live)", "M83", "Live", Some(244), None);
        let acoustic = sample_track("ac1", "Midnight City (Acoustic)", "M83", "Sessions", Some(244), None);
        let sped_up = sample_track("sp1", "Midnight City (Sped Up)", "M83", "Edits", Some(244), None);
        let long_diff = sample_track("d1", "Midnight City", "M83", "Extended Release", Some(250), None);

        assert!(!tracks_equivalent(&studio, &remix));
        assert!(!tracks_equivalent(&studio, &live));
        assert!(!tracks_equivalent(&studio, &acoustic));
        assert!(!tracks_equivalent(&studio, &sped_up));
        assert!(!tracks_equivalent(&studio, &long_diff));
    }

    #[test]
    fn mbid_and_isrc_take_priority_and_guard_conflicts() {
        let a = sample_track(
            "t1",
            "Track A",
            "Artist",
            "Single",
            Some(200),
            Some(IdentityHints {
                music_brainz_id: Some("mbid-111".to_owned()),
                isrc: None,
                upc: None,
            }),
        );
        let b = sample_track(
            "t2",
            "Track A (Radio Edit)",
            "Artist",
            "Album",
            Some(210),
            Some(IdentityHints {
                music_brainz_id: Some("MBID-111".to_owned()),
                isrc: None,
                upc: None,
            }),
        );
        let conflict = sample_track(
            "t3",
            "Track A",
            "Artist",
            "Album",
            Some(200),
            Some(IdentityHints {
                music_brainz_id: Some("mbid-999".to_owned()),
                isrc: None,
                upc: None,
            }),
        );
        assert!(tracks_equivalent(&a, &b));
        assert!(!tracks_equivalent(&a, &conflict));
    }
}
