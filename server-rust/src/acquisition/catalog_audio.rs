//! Opt-in acquisition from Deezer metadata and a verified YouTube Music recording.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::{fs, time::Instant};
use unicode_normalization::UnicodeNormalization;

use super::input::DeezerTarget;
use super::progress::{DownloadTelemetry, ProviderRetries};
use super::repository::{
    ImportEntry, ImportEntryStatus, ManifestDownload, SpotifyImportTrackMetadata,
};
use crate::audio::tagger::duration_matches;
use super::spotdl::{
    NATIVE_AUDIO_SELECTOR, SpotDLDownloaderAdapter, SpotDLOutputFormat, classify_spotdl_error, downloader_error_message,
    downloader_failure_code,
};
use crate::db::DbPool;
use crate::tasks::{
    ProcessError, ProcessExecutionResult, ProcessOptions, TaskError, TaskRunContext,
};

const MAX_TRACKS: usize = 100;
const MAX_RESPONSE: usize = 2 * 1024 * 1024;
const BRIDGE: &str = include_str!("catalog_audio.py");
type ProviderResult<T> = Result<T, &'static str>;
type ReleaseAlternates = HashMap<(&'static str, String, String), Candidates>;

fn can_try_alternate(code: &str) -> bool {
    matches!(code, "catalog-no-match" | "catalog-ambiguous" | "source-unavailable" | "recording-mismatch" | "auth-required")
}

fn stronger_failure(current: &'static str, alternative: &'static str) -> &'static str {
    let rank = |code| match code {
        "recording-mismatch" => 4,
        "auth-required" => 3,
        "source-unavailable" => 2,
        "catalog-ambiguous" => 1,
        _ => 0,
    };
    if rank(alternative) > rank(current) { alternative } else { current }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct CatalogTrackDetails {
    track_number: Option<u32>,
    disc_number: Option<u32>,
    explicit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title_short: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct DeezerArtist {
    name: String,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct DeezerAlbum {
    id: u64,
    title: String,
    artist: DeezerArtist,
    release_date: Option<String>,
    cover_big: Option<String>,
    nb_tracks: Option<usize>,
    tracks: DeezerTracks,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct DeezerTracks {
    data: Vec<DeezerTrack>,
    next: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct DeezerTrack {
    id: u64,
    title: String,
    title_short: Option<String>,
    artist: DeezerArtist,
    album: Option<Box<DeezerAlbum>>,
    duration: u32,
    isrc: Option<String>,
    track_position: Option<u32>,
    disk_number: Option<u32>,
    explicit_lyrics: Option<bool>,
}

fn recording_key(text: &str) -> String {
    static CREDITS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*(?:\((?:feat\.?|ft\.?|featuring|with)\s+[^)]+\)|\[(?:feat\.?|ft\.?|featuring|with)\s+[^\]]+\])\s*").unwrap()
    });
    let trimmed = CREDITS.replace_all(text, " ");
    static ORIGINAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*(?:\((?:original|main) version\)|\[(?:original|main) version\]|\s+[-\x{2013}\x{2014}]\s+(?:original|main) version)\s*$").unwrap()
    });
    let trimmed = ORIGINAL.replace(&trimmed, "");
    static REMASTER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:([0-9]{4})\s+remaster(?:ed)?|remaster(?:ed)?\s+([0-9]{4}))\b").unwrap()
    });
    let trimmed = REMASTER.replace_all(&trimmed, "remaster ${1}${2}");
    let folded: String = trimmed.nfkd().filter(|c| !unicode_normalization::char::is_combining_mark(*c)).collect();
    key(&folded)
}

fn artist_matches(expected: &str, artists: &[String]) -> bool {
    static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s+(?:&|and|/)\s+").unwrap()
    });
    let artist_key = |name: &str| {
        let trimmed = name.trim();
        let name = trimmed.get(..4)
            .filter(|prefix| prefix.eq_ignore_ascii_case("the "))
            .map_or(trimmed, |_| trimmed[4..].trim_start());
        recording_key(name)
    };
    if artists.iter().any(|name| artist_key(name) == artist_key(expected)) {
        return true;
    }
    let parts: Vec<_> = SEPARATOR.split(expected).map(artist_key).collect();
    parts.len() > 1 && parts.iter().all(|part| !part.is_empty() && artists.iter()
        .flat_map(|artist| SEPARATOR.split(artist))
        .any(|artist| artist_key(artist) == *part))
}

fn search_title(text: &str) -> &str {
    static SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*(?:[(\[]|\s[-\x{2013}\x{2014}])\s*(?:feat\.?\s|ft\.?\s|with\s|.*(?:remaster|remix|edition|version|radio edit|single edit|sped up|slowed))").unwrap()
    });
    SUFFIX.find(text).map_or(text, |matched| text[..matched.start()].trim_end())
}

fn release_without_packaging(text: &str) -> Cow<'_, str> {
    static PACKAGE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:\s*[\[(]\s*(?:(?:super\s+)?deluxe|expanded|standard)(?:\s+edition)?\s*[\])]|\s+(?:EP|[-–—]\s+single))\s*$").unwrap()
    });
    static REMASTER_PACKAGE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)([\[(])\s*(?:(?:super\s+)?deluxe|expanded|standard)(?:\s+edition)?\s*/\s*((?:[0-9]{4}\s+remaster(?:ed)?|remaster(?:ed)?\s+[0-9]{4})\s*[\])])\s*$").unwrap()
    });
    match REMASTER_PACKAGE.replace(text, "${1}${2}") {
        Cow::Borrowed(text) => PACKAGE.replace(text, ""),
        result => result,
    }
}

fn release_key(text: &str) -> String {
    recording_key(&release_without_packaging(text))
}

fn spotify_track_matches(source: &SpotifyImportTrackMetadata, track: &DeezerTrack, same_isrc: bool) -> bool {
    let title = recording_key(&source.title);
    let artist = recording_key(&source.artist);
    let title_matches = recording_key(&track.title) == title || (same_isrc
        && (track.title_short.as_deref().map(recording_key).as_ref() == Some(&title)
            || recording_key(search_title(&source.title)) == recording_key(search_title(&track.title))));
    let album_matches = source.album.as_deref()
        .zip(track.album.as_deref())
        .is_some_and(|(expected, release)| release_key(expected) == release_key(&release.title));
    track.id > 0 && title_matches && recording_key(&track.artist.name) == artist
        && duration_matches(source.duration, f64::from(track.duration))
        && (same_isrc || album_matches)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Candidates {
    ambiguous: bool,
    tracks: Vec<Candidate>,
}

#[derive(Deserialize)]
struct Candidate {
    video_id: Option<String>,
    title: Option<String>,
    artists: Vec<String>,
    album: Option<String>,
    year: Option<String>,
    duration: Option<f64>,
    explicit: Option<bool>,
    release_position: Option<u32>,
}

fn key(text: &str) -> String {
    let normalized: String = text.nfkc().flat_map(char::to_lowercase).collect();
    let alphanumeric: String = normalized
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .collect();
    if alphanumeric.is_empty() {
        normalized.trim().to_owned()
    } else {
        alphanumeric
    }
}

fn remaster_suffix(text: &str) -> Option<(&str, &str)> {
    static SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
        let version = r"(?:([0-9]{4})\s+remaster(?:ed)?|remaster(?:ed)?\s+([0-9]{4}))";
        Regex::new(&format!(
            r"(?i)(?:\s*\(\s*{version}\s*\)|\s*\[\s*{version}\s*\]|\s+[-\x{{2013}}\x{{2014}}]\s+{version})\s*$"
        ))
        .unwrap()
    });
    let matched = SUFFIX.captures(text)?;
    let suffix = matched.get(0)?;
    let year = matched.iter().skip(1).flatten().next()?;
    Some((text[..suffix.start()].trim_end(), year.as_str()))
}

fn remaster_title(title: &str, album: &str) -> Option<String> {
    static UNDATED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*(?:\(remaster(?:ed)?\)|\[remaster(?:ed)?\]|\s+[-\x{2013}\x{2014}]\s+remaster(?:ed)?)\s*$").unwrap()
    });
    if crate::catalog::version_signature(Some(album)).contains("remaster")
        && let Some(suffix) = UNDATED.find(title)
    {
        let base = recording_key(&title[..suffix.start()]);
        return (!base.is_empty()).then_some(base);
    }
    let (base, year) = remaster_suffix(title)?;
    let album = release_without_packaging(album);
    let (_, album_year) = remaster_suffix(&album)?;
    (year == album_year && !base.is_empty()).then(|| recording_key(base))
}

fn valid_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn edition_matches(entry: &ImportEntry, row: &Candidate) -> bool {
    row.year
        .as_ref()
        .zip(entry.source.year.as_ref())
        .is_none_or(|(a, b)| a == b)
        && row
            .explicit
            .zip(entry.catalog.as_ref().and_then(|meta| meta.explicit))
            .is_none_or(|(a, b)| a == b)
}

fn matching_videos(entry: &ImportEntry, candidates: &Candidates) -> Vec<String> {
    let source = &entry.source;
    let title = recording_key(&source.title);
    let album_name = source.album.as_deref().unwrap_or_default();
    let album = release_key(album_name);
    let title_on_album = remaster_title(&source.title, album_name);
    let expected_position = entry.catalog.as_ref()
        .filter(|details| details.disc_number == Some(1))
        .and_then(|details| details.track_number);
    let mut best = None;
    let mut ids = Vec::new();
    for row in &candidates.tracks {
        let (Some(row_title), Some(row_album), Some(id)) =
            (&row.title, &row.album, row.video_id.as_deref().filter(|id| valid_video_id(id)))
        else { continue; };
        let row_title_key = recording_key(row_title);
        let exact_title = row_title_key == title;
        let remaster_matches = || {
            title_on_album.as_ref() == Some(&row_title_key)
                || remaster_title(row_title, row_album).is_some_and(|base| {
                    base == title || title_on_album.as_ref() == Some(&base)
                })
        };
        if release_key(row_album) != album
            || !(exact_title || remaster_matches())
            || !artist_matches(&source.artist, &row.artists)
            || !row.duration.is_some_and(|value| duration_matches(source.duration, value))
            || !edition_matches(entry, row)
        {
            continue;
        }
        let rank = (
            recording_key(row_album) == recording_key(album_name),
            expected_position.is_some_and(|position| row.release_position == Some(position)),
            exact_title,
        );
        if best.is_none_or(|best| rank > best) {
            best = Some(rank);
            ids.clear();
        }
        if best == Some(rank) && !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

fn choose_video(entry: &ImportEntry, candidates: &Candidates) -> ProviderResult<String> {
    let ids = matching_videos(entry, candidates);
    match ids.as_slice() {
        [id] if !candidates.ambiguous => Ok(id.clone()),
        [] if !candidates.ambiguous => Err("catalog-no-match"),
        _ => Err("catalog-ambiguous"),
    }
}

fn failure(code: &str) -> TaskError {
    TaskError::ExecutionFailed(format!(
        "Deezer download failed ({code}): {}",
        downloader_error_message(code)
    ))
}

fn filesystem(error: impl std::fmt::Display) -> TaskError {
    tracing::debug!(%error, "Could not manage Deezer staging files");
    TaskError::ExecutionFailed("Could not prepare Deezer staging files".into())
}

pub(super) struct CatalogAudio<'a> {
    http: reqwest::Client,
    downloader: &'a SpotDLDownloaderAdapter,
    db: &'a DbPool,
    context: &'a TaskRunContext,
    stage: &'a Path,
    end: Instant,
    python: String,
    output_format: SpotDLOutputFormat,
    retries: ProviderRetries,
}

impl<'a> CatalogAudio<'a> {
    pub fn new(
        downloader: &'a SpotDLDownloaderAdapter,
        db: &'a DbPool,
        context: &'a TaskRunContext,
        stage: &'a Path,
        end: Instant,
    ) -> Result<Self, TaskError> {
        let output_format = downloader
            .output_format()
            .map_err(|error| TaskError::Validation(error.to_owned()))?;
        let http = reqwest::Client::builder()
            .user_agent("MusicDeck")
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| failure("provider-network"))?;
        let python = downloader.python_path();
        Ok(Self {
            http,
            downloader,
            db,
            context,
            stage,
            end,
            python,
            output_format,
            retries: ProviderRetries::default(),
        })
    }

    async fn body(&self, url: &str) -> ProviderResult<Vec<u8>> {
        let classify = |error: reqwest::Error| {
            if error.is_timeout() {
                "provider-timeout"
            } else {
                "provider-network"
            }
        };
        let remaining = self.end.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("download-timeout");
        }
        let mut response = self
            .http
            .get(url)
            .timeout(remaining.min(Duration::from_secs(15)))
            .send()
            .await
            .map_err(classify)?;
        let status = response.status();
        if status.as_u16() == 429 {
            return Err("rate-limited");
        }
        if status.is_server_error() {
            return Err("provider-network");
        }
        if !status.is_success()
            || response
                .content_length()
                .is_some_and(|n| n > MAX_RESPONSE as u64)
        {
            return Err("catalog-unavailable");
        }
        let mut bytes = Vec::new();
        while let Some(part) = response.chunk().await.map_err(classify)? {
            if part.len() > MAX_RESPONSE - bytes.len() {
                return Err("catalog-unavailable");
            }
            bytes.extend_from_slice(&part);
        }
        Ok(bytes)
    }

    async fn deezer<T: serde::de::DeserializeOwned>(&self, path: &str) -> ProviderResult<T> {
        let body = self.body(&format!("https://api.deezer.com/{path}")).await?;
        let value: serde_json::Value =
            serde_json::from_slice(&body).map_err(|_| "catalog-unavailable")?;
        if let Some(error) = value.get("error") {
            return Err(if error["code"].as_u64() == Some(4) {
                "rate-limited"
            } else {
                "catalog-unavailable"
            });
        }
        serde_json::from_value(value).map_err(|_| "catalog-unavailable")
    }

    async fn spotify_match(&self, source: &SpotifyImportTrackMetadata) -> ProviderResult<ImportEntry> {
        let to_entry = |mut track: DeezerTrack| {
            let album = track.album.take().ok_or("catalog-unavailable")?;
            let item = entry(&album, track, source.position);
            has_recording_metadata(&item.source).then_some(item).ok_or("catalog-unavailable")
        };
        if let Some(isrc) = source.isrc.as_deref().filter(|value| {
            value.len() == 12 && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
        }) {
            match self.deezer::<DeezerTrack>(&format!("track/isrc:{isrc}")).await {
                Ok(track) if track.isrc.as_deref().is_some_and(|code| code.eq_ignore_ascii_case(isrc))
                    && spotify_track_matches(source, &track, true) => return to_entry(track),
                Err("catalog-unavailable") | Ok(_) => {}
                Err(code) => return Err(code),
            }
        }
        // Keep providers' search syntax out of free-form metadata.
        let quoted = |text: &str| text.replace(['"', '\\'], " ");
        let title = search_title(&source.title);
        let structured = format!(
            "artist:\"{}\" track:\"{}\"",
            quoted(&source.artist), quoted(title),
        );
        let mut seen = HashSet::new();
        let mut verified = None;
        for query in [structured, format!("{} {title}", source.artist)] {
            let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
            let search: DeezerTracks = self.deezer(&format!("search?q={encoded}&limit=30")).await?;
            for track in search.data.into_iter().filter(|track| {
                spotify_track_matches(source, track, false) && seen.insert(track.id)
            }).take(6) {
                let full: DeezerTrack = self.deezer(&format!("track/{}", track.id)).await?;
                if full.id != track.id || !spotify_track_matches(source, &full, false)
                    || source.isrc.as_deref().zip(full.isrc.as_deref())
                        .is_some_and(|(expected, actual)| !expected.eq_ignore_ascii_case(actual))
                {
                    continue;
                }
                if let Some(first) = &verified {
                    let first: &DeezerTrack = first;
                    if !first.isrc.as_deref().zip(full.isrc.as_deref())
                        .is_some_and(|(a, b)| !a.is_empty() && a.eq_ignore_ascii_case(b))
                    {
                        return Err("catalog-ambiguous");
                    }
                } else {
                    verified = Some(full);
                }
            }
            if verified.is_some() { break; }
        }
        to_entry(verified.ok_or("catalog-no-match")?)
    }

    async fn process(
        &self,
        directory: &Path,
        args: &[String],
        otherwise: &'static str,
    ) -> Result<ProviderResult<ProcessExecutionResult>, TaskError> {
        let (runner, _, _) = self.downloader.catalog_tools();
        let remaining = self.end.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(Err("download-timeout"));
        }
        let mut options = ProcessOptions {
            cwd: Some(directory.into()),
            cancel_token: Some(self.context.cancel_token()),
            timeout_ms: Some(remaining.as_millis().clamp(1, 65_000) as u64),
            ..Default::default()
        };
        options
            .env
            .insert("PYTHONIOENCODING".into(), "utf-8".into());
        let result = runner.run(&self.python, args, options).await;
        Ok(match result {
            Err(ProcessError::Cancelled) => return Err(TaskError::Cancelled),
            Err(ProcessError::SpawnFailed { .. }) => Err("catalog-runtime"),
            Err(ProcessError::TimedOut(_)) => Err(if Instant::now() >= self.end {
                "download-timeout"
            } else {
                "provider-timeout"
            }),
            Err(_) => Err(otherwise),
            Ok(result) if result.exit_code == Some(0) => Ok(result),
            Ok(result) => {
                let details = format!("{}\n{}", result.stderr, result.stdout);
                let code = if details.contains("ModuleNotFoundError")
                    || details.contains("No module named yt_dlp")
                {
                    "catalog-runtime"
                } else {
                    match classify_spotdl_error(&details) {
                        "general" => otherwise,
                        code => code,
                    }
                };
                Err(code)
            }
        })
    }

    async fn search(
        &self,
        mode: &str,
        artist: &str,
        album: &str,
        title: &str,
    ) -> Result<ProviderResult<Candidates>, TaskError> {
        let mut args: Vec<String> = ["-c", BRIDGE, mode, artist, album, title]
            .map(str::to_owned)
            .into();
        let _cookie_dir = if mode == "official_audio"
            && let Some(cookies) = self.downloader.youtube_cookie_file()
        {
            let dir = tempfile::tempdir_in(self.stage).map_err(filesystem)?;
            let local_cookies = dir.path().join("youtube-cookies.txt");
            if fs::copy(cookies, &local_cookies).await.is_err() {
                return Ok(Err("downloader-cache"));
            }
            args.push(local_cookies.to_string_lossy().into_owned());
            Some(dir)
        } else {
            None
        };
        Ok(self
            .process(self.stage, &args, "catalog-unavailable")
            .await?
            .and_then(|output| {
                serde_json::from_str(&output.stdout).map_err(|_| "catalog-unavailable")
            }))
    }

    async fn album(&self, id: u64) -> ProviderResult<DeezerAlbum> {
        let mut album: DeezerAlbum = self.deezer(&format!("album/{id}")).await?;
        if album.id != id {
            return Err("catalog-unavailable");
        }
        if album.nb_tracks.is_some_and(|count| count > MAX_TRACKS) {
            return Err("catalog-limit");
        }
        if album.tracks.next.is_some()
            || album
                .nb_tracks
                .is_some_and(|n| n != album.tracks.data.len())
        {
            album.tracks = self
                .deezer(&format!("album/{id}/tracks?limit={MAX_TRACKS}"))
                .await?;
        }
        if album.tracks.next.is_some()
            || album
                .nb_tracks
                .is_some_and(|n| n != album.tracks.data.len())
        {
            return Err("catalog-unavailable");
        }
        Ok(album)
    }

    pub async fn discover(&self, targets: &[DeezerTarget]) -> Result<ManifestDownload, TaskError> {
        if targets.len() > MAX_TRACKS {
            return Err(failure("catalog-limit"));
        }
        let mut entries = Vec::new();
        let mut seen = HashSet::new();
        for target in targets {
            self.context.checkpoint().await?;
            let (album, tracks) = match *target {
                DeezerTarget::Track(id) => {
                    let mut track: DeezerTrack =
                        self.deezer(&format!("track/{id}")).await.map_err(failure)?;
                    if track.id != id {
                        return Err(failure("catalog-unavailable"));
                    }
                    let album = track
                        .album
                        .take()
                        .ok_or_else(|| failure("catalog-unavailable"))?;
                    // Single-track responses provide album art and release date, without the track list.
                    (*album, vec![track])
                }
                DeezerTarget::Album(id) => {
                    let mut album = self.album(id).await.map_err(failure)?;
                    let tracks = std::mem::take(&mut album.tracks.data);
                    (album, tracks)
                }
            };
            for (index, mut track) in tracks.into_iter().enumerate() {
                if matches!(target, DeezerTarget::Album(_)) {
                    track.track_position.get_or_insert(index as u32 + 1);
                }
                if !seen.insert(track.id) {
                    continue;
                }
                if entries.len() >= MAX_TRACKS {
                    return Err(failure("catalog-limit"));
                }
                entries.push(entry(&album, track, entries.len() + 1));
            }
        }
        if entries.is_empty() {
            return Err(failure("catalog-unavailable"));
        }
        Ok(ManifestDownload {
            expected_count: entries.len(),
            entries,
            name: None,
            indexed_connection: None,
        })
    }

    async fn cover(&self, url: &str) -> Option<PathBuf> {
        let parsed = url::Url::parse(url).ok()?;
        if parsed.scheme() != "https"
            || parsed.host_str() != Some("cdn-images.dzcdn.net")
                && parsed.host_str() != Some("cdns-images.dzcdn.net")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.port_or_known_default() != Some(443)
            || !parsed.path().starts_with("/images/cover/")
        {
            return None;
        }
        let bytes = self.body(url).await.ok()?;
        if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            return None;
        }
        let path = self
            .stage
            .join(format!("cover-{}.jpg", uuid::Uuid::new_v4().simple()));
        fs::write(&path, bytes).await.ok()?;
        Some(path)
    }

    async fn transfer(
        &self,
        item: &ImportEntry,
        id: &str,
        cover: Option<&Path>,
    ) -> Result<ProviderResult<PathBuf>, TaskError> {
        let work = tempfile::tempdir_in(self.stage).map_err(filesystem)?;
        let (_, ffmpeg, _) = self.downloader.catalog_tools();
        let format = self.output_format;
        let native = format == SpotDLOutputFormat::Auto;
        let mut args: Vec<String> = [
            "-m",
            "yt_dlp",
            "--ignore-config",
            "--no-playlist",
            "--socket-timeout",
            "12",
            "--retries",
            "0",
            "--fragment-retries",
            "0",
            "--extractor-retries",
            "0",
            "--max-filesize",
            "100M",
            "-f",
            if native { NATIVE_AUDIO_SELECTOR } else { "bestaudio/best" },
            "-x",
            "--audio-format",
            format.ytdlp_format_arg(),
            "-o",
            "audio.%(ext)s",
            "--no-simulate",
            "--print",
            "before_dl:musicdeck-source:%(.{ext,acodec,abr,asr})j",
        ]
        .map(str::to_owned)
        .into();
        if native {
            args.extend([
                "--postprocessor-args".into(),
                "ExtractAudio+ffmpeg_o:-c:a copy".into(),
            ]);
        } else {
            let quality = if format == SpotDLOutputFormat::Mp3 { format.bitrate_arg() } else { "0" };
            args.extend(["--audio-quality".into(), quality.into()]);
        }
        let tool_name = |name: &str| {
            if cfg!(windows) {
                format!("{name}.exe")
            } else {
                name.to_owned()
            }
        };
        let converter = if ffmpeg != "ffmpeg" {
            Some(PathBuf::from(ffmpeg))
        } else {
            local_spotdl_tool(&tool_name("ffmpeg"))
        };
        if let Some(converter) = converter {
            args.extend([
                "--ffmpeg-location".into(),
                converter.to_string_lossy().into_owned(),
            ]);
        }
        let deno_name = tool_name("deno");
        let deno_on_path = std::env::var_os("PATH").is_some_and(|path| {
            std::env::split_paths(&path).any(|directory| directory.join(&deno_name).is_file())
        });
        if !deno_on_path && let Some(deno) = local_spotdl_tool(&deno_name) {
            args.extend(["--js-runtimes".into(), format!("deno:{}", deno.display())]);
        }
        if let Some(cookies) = self.downloader.youtube_cookie_file() {
            // yt-dlp can update its jar. Keep writes isolated to this transfer.
            let local_cookies = work.path().join("youtube-cookies.txt");
            if fs::copy(cookies, &local_cookies).await.is_err() {
                return Ok(Err("downloader-cache"));
            }
            args.extend(["--cookies".into(), local_cookies.to_string_lossy().into_owned()]);
        }
        args.extend([
            "--".into(),
            format!("https://music.youtube.com/watch?v={id}"),
        ]);
        let transfer = match self
            .process(work.path(), &args, "source-unavailable")
            .await?
        {
            Ok(output) => output,
            Err(code) => return Ok(Err(code)),
        };
        let audio = if let Some(extension) = format.container_arg() {
            work.path().join(format!("audio.{extension}"))
        } else {
            let mut found = None;
            let mut files = fs::read_dir(work.path()).await.map_err(filesystem)?;
            while let Some(file) = files.next_entry().await.map_err(filesystem)? {
                let path = file.path();
                if path.file_stem().is_some_and(|name| name == "audio")
                    && crate::audio::is_supported_audio_file(&path)
                    && file.file_type().await.map_err(filesystem)?.is_file()
                    && found.replace(path).is_some()
                {
                    return Ok(Err("download-format-missing"));
                }
            }
            let Some(path) = found else {
                return Ok(Err("download-format-missing"));
            };
            path
        };
        if !fs::symlink_metadata(&audio)
            .await
            .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
        {
            return Ok(Err("download-format-missing"));
        }
        let source = &item.source;
        let details = item.catalog.as_ref();
        let payload = serde_json::json!({
            "title": source.title, "artist": source.artist, "album": source.album,
            "album_artist": source.album_artist, "year": source.year, "isrc": source.isrc, "url": source.url,
            "track_number": details.and_then(|meta| meta.track_number),
            "disc_number": details.and_then(|meta| meta.disc_number),
        }).to_string();
        let args = [
            "-c".into(),
            BRIDGE.into(),
            "tag".into(),
            audio.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            payload,
            cover.map_or_else(String::new, |path| path.to_string_lossy().into_owned()),
        ];
        if let Err(code) = self.process(work.path(), &args, "catalog-tagging").await? {
            return Ok(Err(code));
        }
        let tagger = self.downloader.tagger();
        let Ok(tags) = tagger.inspect_recording(&audio).await else {
            return Ok(Err("catalog-tagging"));
        };
        if tags.source_url.as_deref() != Some(source.url.as_str())
            || (cover.is_some() && !tags.metadata.has_artwork)
            || !tags.duration.is_some_and(|duration| {
                crate::audio::tagger::duration_matches(source.duration, duration)
            })
        {
            return Ok(Err("recording-mismatch"));
        }
        let extension = audio.extension().and_then(|extension| extension.to_str()).unwrap_or_default();
        let target = self
            .stage
            .join(format!("deezer-{}.{extension}", uuid::Uuid::new_v4().simple()));
        fs::rename(audio, &target).await.map_err(filesystem)?;
        if let Some(mut info) = transfer.stdout.lines().find_map(|line| {
            let payload = line.strip_prefix("musicdeck-source:")?.trim();
            (payload.len() <= 4096).then(|| serde_json::from_str::<serde_json::Value>(payload).ok()).flatten()
        }).filter(serde_json::Value::is_object) {
            info["processing"] = serde_json::json!(if native { "streamCopy" } else { "transcodeRequested" });
            let _ = fs::write(super::resume::source_sidecar(&target), info.to_string()).await;
        }
        Ok(Ok(target))
    }

    async fn video(
        &self,
        item: &ImportEntry,
        albums: &mut HashMap<(String, String), Candidates>,
    ) -> Result<ProviderResult<String>, TaskError> {
        let source = &item.source;
        let artist = source.album_artist.as_deref().unwrap_or(&source.artist);
        let album = source.album.as_deref().unwrap_or_default();
        let key = (artist.to_owned(), album.to_owned());
        let candidates = match albums.entry(key) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                match self.search("album", artist, album, "").await? {
                    Ok(candidates) => entry.insert(candidates),
                    Err("catalog-unavailable") => entry.insert(Candidates::default()),
                    Err(code) => return Ok(Err(code)),
                }
            }
        };
        let result = choose_video(item, candidates);
        match result {
            Err("catalog-no-match") => self.search_song(item, candidates, false).await,
            Err("catalog-ambiguous") => self.search_song(item, candidates, true).await,
            _ => Ok(result),
        }
    }

    async fn search_song(
        &self,
        item: &ImportEntry,
        album_rows: &Candidates,
        resolve_ambiguity: bool,
    ) -> Result<ProviderResult<String>, TaskError> {
        let source = &item.source;
        let album = source.album.as_deref().unwrap_or_default();
        let conflicts: HashSet<_> = album_rows.tracks.iter()
            .filter(|candidate| !edition_matches(item, candidate))
            .filter_map(|candidate| candidate.video_id.as_deref())
            .collect();
        let allowed: HashSet<_> = if resolve_ambiguity {
            matching_videos(item, album_rows).into_iter().collect()
        } else {
            HashSet::new()
        };
        let short_title = item.catalog.as_ref().and_then(|details| details.title_short.as_deref())
            .filter(|title| !title.is_empty() && *title != source.title)
            .unwrap_or_else(|| search_title(&source.title));
        let mut queries = vec![(album, source.title.as_str())];
        if !album.is_empty() {
            queries.push(("", source.title.as_str()));
        }
        if !short_title.is_empty() && short_title != source.title {
            if !album.is_empty() {
                queries.push((album, short_title));
            }
            queries.push(("", short_title));
        }
        let mut matched_ids = HashSet::new();
        let mut searched = false;
        let mut failure = if resolve_ambiguity { "catalog-ambiguous" } else { "catalog-no-match" };
        for (album_query, title_query) in queries {
            let response = self.search("song", &source.artist, album_query, title_query).await?;
            match response {
                Ok(mut candidates) if !candidates.ambiguous => {
                    searched = true;
                    candidates.tracks.retain(|candidate| {
                        candidate.video_id.as_deref().is_some_and(|id| {
                            !conflicts.contains(id) && (allowed.is_empty() || allowed.contains(id))
                        })
                    });
                    let ids = matching_videos(item, &candidates);
                    if !resolve_ambiguity && failure == "catalog-no-match" && ids.len() == 1 {
                        return Ok(Ok(ids.into_iter().next().expect("single verified song")));
                    }
                    matched_ids.extend(ids);
                    if matched_ids.len() > 1 {
                        return Ok(Err("catalog-ambiguous"));
                    }
                }
                Ok(_) => {
                    searched = true;
                    failure = "catalog-ambiguous";
                }
                Err("catalog-unavailable") => {}
                Err(code) => return Ok(Err(code)),
            }
        }
        // Use the song catalogue to corroborate a single album candidate when
        // multiple equally ranked release pages supplied different video IDs.
        if resolve_ambiguity && matched_ids.len() == 1 {
            return Ok(Ok(matched_ids.into_iter().next().expect("corroborated song")));
        }
        let failure = if !searched && !resolve_ambiguity {
            "catalog-unavailable"
        } else {
            failure
        };
        Ok(Err(failure))
    }

    async fn retry<F>(
        &mut self,
        code: &str,
        report: impl FnOnce(&'static str) -> F,
    ) -> Result<bool, TaskError>
    where
        F: Future<Output = ()>,
    {
        if matches!(
            code,
            "rate-limited" | "provider-forbidden" | "bot-challenge"
        ) {
            super::admission::note_provider_failure(self.db, code).await;
            return Ok(false);
        }
        self.retries
            .wait(self.context, self.end, code, report)
            .await
    }

    pub(super) async fn recover_playlist<F>(
        mut self,
        root: Option<&Path>,
        manifest: &mut ManifestDownload,
        report: impl Fn(DownloadTelemetry) -> F,
    ) -> Result<Option<TaskError>, TaskError>
    where
        F: Future<Output = ()> + Send,
    {
        let cancel = self.context.cancel_token();
        let tagger = self.downloader.tagger();
        super::resume::prepare_existing(self.context, &tagger, self.db, self.stage, root, manifest).await?;
        tokio::time::timeout_at(self.end, super::admission::wait_for_provider(self.db, &cancel, || {
            report(DownloadTelemetry { stage: "provider_cooldown", ..Default::default() })
        })).await.map_err(|_| failure("download-timeout"))?
            .map_err(|_| TaskError::Cancelled)?;
        let mut recordings = HashMap::new();
        let mut albums = HashMap::new();
        let mut release_alternates = HashMap::new();
        let expected = manifest.expected_count;
        let mut ready = manifest.entries.iter().filter(|item| item.file_path.is_some() || item.library_path.is_some()).count();
        let mut last_error = None;
        for index in 0..manifest.entries.len() {
            self.context.checkpoint().await?;
            if Instant::now() >= self.end {
                return Ok(Some(failure("download-timeout")));
            }
            let item = &manifest.entries[index];
            if !item.needs_deezer_retry() { continue; }
            let url = item.source.url.clone();
            let progress = |stage, downloaded| report(DownloadTelemetry { stage, expected: Some(expected), downloaded, ..Default::default() });
            let result = if let Some(result) = recordings.get(&url) {
                Result::<PathBuf, &'static str>::clone(result)
            } else {
                let result = loop {
                    progress("download", ready).await;
                    let current = match self.spotify_match(&item.source).await {
                        Ok(matched) => self.recover_recording(&item.source, &matched, &mut albums, &mut release_alternates, None).await?,
                        Err(code) => Err(code),
                    };
                    if let Err(code) = current
                        && self.retry(code, |stage| progress(stage, ready)).await?
                    {
                        continue;
                    }
                    break current;
                };
                recordings.insert(url, result.clone());
                result
            };
            let item = &mut manifest.entries[index];
            let stop = match result {
                Ok(path) => {
                    ready += 1;
                    item.file_path = Some(path.to_string_lossy().into_owned());
                    item.status = ImportEntryStatus::Downloaded;
                    item.error = None;
                    item.error_code = None;
                    false
                }
                Err(code) => {
                    item.status = ImportEntryStatus::FailedDownload;
                    item.error = Some(downloader_error_message(code).into());
                    item.error_code = Some(code.into());
                    last_error = Some(failure(code));
                    matches!(code, "rate-limited" | "download-timeout" | "provider-forbidden" | "bot-challenge"
                        | "catalog-runtime" | "missing-converter" | "missing-js-runtime" | "downloader-cache")
                }
            };
            super::resume::save(self.stage, manifest).await?;
            if stop { break; }
        }
        Ok(last_error)
    }

    async fn recover_recording(
        &self,
        source: &SpotifyImportTrackMetadata,
        matched: &ImportEntry,
        albums: &mut HashMap<(String, String), Candidates>,
        release_alternates: &mut ReleaseAlternates,
        cover: Option<&Path>,
    ) -> Result<ProviderResult<PathBuf>, TaskError> {
        let mut attempted = HashSet::new();
        let outcome = self.recover_release(source, matched, albums, release_alternates, cover, &mut attempted).await?;
        let mut failure = match outcome {
            Err(code) if can_try_alternate(code) => code,
            result => return Ok(result),
        };
        let Some(isrc) = matched.source.isrc.as_deref().filter(|value| !value.is_empty()) else {
            return self.try_official_audio(source, matched, cover, &mut attempted, failure).await;
        };
        // Searching the edition's full title is important for radio edits and remixes,
        // which may be absent from broader searches dominated by the original.
        let artist = &matched.source.artist;
        let title = &matched.source.title;
        let short_title = search_title(title);
        let mut queries = vec![title.as_str()];
        if short_title != title {
            queries.push(short_title);
        }
        let mut releases = HashSet::new();
        releases.extend(matched.source.album.as_deref().map(release_key));
        let mut checked = HashSet::new();
        for title in queries {
            let query = format!("{artist} {title}");
            let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
            let result: DeezerTracks = match self.deezer(&format!("search?q={encoded}&limit=30")).await {
                Ok(tracks) => tracks,
                Err("catalog-unavailable") => continue,
                Err(code) => return Ok(Err(code)),
            };
            for alternate in result.data.into_iter().filter(|track| {
                spotify_track_matches(source, track, true)
                    && recording_key(&track.title) == recording_key(&matched.source.title)
            }) {
                if checked.len() >= 5 {
                    break;
                }
                if alternate.album.as_deref().is_none_or(|album| releases.contains(&release_key(&album.title)))
                    || !checked.insert(alternate.id)
                {
                    continue;
                }
                self.context.checkpoint().await?;
                let mut full: DeezerTrack = match self.deezer(&format!("track/{}", alternate.id)).await {
                    Ok(track) => track,
                    Err("catalog-unavailable") => continue,
                    Err(code) => return Ok(Err(code)),
                };
                if full.id != alternate.id || !spotify_track_matches(source, &full, true)
                    || recording_key(&full.title) != recording_key(&matched.source.title)
                    || !full.isrc.as_deref().is_some_and(|actual| actual.eq_ignore_ascii_case(isrc))
                    || matched.catalog.as_ref().and_then(|meta| meta.explicit)
                        .zip(full.explicit_lyrics).is_some_and(|(a, b)| a != b)
                {
                    continue;
                }
                let Some(album) = full.album.take() else { continue; };
                if !releases.insert(release_key(&album.title)) { continue; }
                let alternate = entry(&album, full, source.position);
                let result = self.recover_release(source, &alternate, albums, release_alternates, cover, &mut attempted).await?;
                match result {
                    Err(code) if can_try_alternate(code) => failure = stronger_failure(failure, code),
                    result => return Ok(result),
                }
            }
        }
        self.try_official_audio(source, matched, cover, &mut attempted, failure).await
    }

    async fn try_official_audio(
        &self,
        source: &SpotifyImportTrackMetadata,
        matched: &ImportEntry,
        cover: Option<&Path>,
        attempted: &mut HashSet<String>,
        failure: &'static str,
    ) -> Result<ProviderResult<PathBuf>, TaskError> {
        let Some(album) = matched.source.album.as_deref() else { return Ok(Err(failure)) };
        let selected = self.search("official_audio", &matched.source.artist, album, &matched.source.title).await?
            .and_then(|rows| choose_video(matched, &rows));
        match selected {
            Ok(id) if attempted.insert(id.clone()) => {
                let mut published = matched.clone();
                published.source = source.clone();
                let result = self.transfer(&published, &id, cover).await?;
                return Ok(match result {
                    Err(code) if can_try_alternate(code) => Err(stronger_failure(failure, code)),
                    result => result,
                });
            }
            Ok(_) | Err("catalog-no-match" | "catalog-ambiguous" | "catalog-unavailable" | "auth-required" | "source-unavailable") => {}
            Err(code) => return Ok(Err(code)),
        }
        Ok(Err(failure))
    }

    async fn recover_release(
        &self,
        source: &SpotifyImportTrackMetadata,
        matched: &ImportEntry,
        albums: &mut HashMap<(String, String), Candidates>,
        release_alternates: &mut ReleaseAlternates,
        cover: Option<&Path>,
        attempted: &mut HashSet<String>,
    ) -> Result<ProviderResult<PathBuf>, TaskError> {
        let mut published = matched.clone();
        // Keep the playlist recording identity and expected duration on disk.
        published.source = source.clone();
        let outcome = match self.video(matched, albums).await? {
            Ok(id) if attempted.insert(id.clone()) => self.transfer(&published, &id, cover).await?,
            Ok(_) => Err("source-unavailable"),
            Err(code) => Err(code),
        };
        let mut failure = match outcome {
            Err(code) if can_try_alternate(code) => code,
            result => return Ok(result),
        };
        let Some(album) = matched.source.album.clone() else { return Ok(Err(failure)); };
        let artist = matched.source.album_artist.clone().unwrap_or_else(|| matched.source.artist.clone());
        // Album slots may point at a video even when the release also links to
        // its own audio playlist. Both still need the extracted duration check.
        for mode in ["album_audio", "album_video"] {
            let rows = match release_alternates.entry((mode, artist.clone(), album.clone())) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    match self.search(mode, &artist, &album, "").await? {
                        Ok(rows) => entry.insert(rows),
                        Err("catalog-unavailable") => continue,
                        Err(code) => return Ok(Err(code)),
                    }
                }
            };
            let selected = match choose_video(matched, rows) {
                Err("catalog-ambiguous") => self.search_song(matched, rows, true).await?,
                outcome => outcome,
            };
            match selected {
                Ok(id) if attempted.insert(id.clone()) => {
                    match self.transfer(&published, &id, cover).await? {
                        Err(code) if can_try_alternate(code) => failure = stronger_failure(failure, code),
                        result => return Ok(result),
                    }
                }
                Ok(_) | Err("catalog-no-match") => {}
                Err("catalog-ambiguous") => failure = stronger_failure(failure, "catalog-ambiguous"),
                Err(code) => return Ok(Err(code)),
            }
        }
        Ok(Err(failure))
    }

    pub async fn acquire<F>(
        mut self,
        targets: &[DeezerTarget],
        cached: Option<ManifestDownload>,
        root: Option<&Path>,
        report: impl Fn(DownloadTelemetry) -> F,
    ) -> Result<(ManifestDownload, Option<TaskError>), TaskError>
    where
        F: Future<Output = ()> + Send,
    {
        let cancel = self.context.cancel_token();
        tokio::time::timeout_at(
            self.end,
            super::admission::wait_for_provider(self.db, &cancel, || {
                report(DownloadTelemetry {
                    stage: "provider_cooldown",
                    ..Default::default()
                })
            }),
        )
        .await
        .map_err(|_| failure("download-timeout"))?
        .map_err(|error| match error {
            ProcessError::Cancelled => TaskError::Cancelled,
            _ => failure("provider-network"),
        })?;
        let mut manifest = if let Some(manifest) = cached {
            manifest
        } else {
            loop {
                report(DownloadTelemetry {
                    stage: "discovering",
                    ..Default::default()
                })
                .await;
                match self.discover(targets).await {
                    Ok(manifest) => break manifest,
                    Err(error) => {
                        let message = error.to_string();
                        let code = downloader_failure_code(&message).unwrap_or("general");
                        if !self
                            .retry(code, |stage| {
                                report(DownloadTelemetry {
                                    stage,
                                    ..Default::default()
                                })
                            })
                            .await?
                        {
                            return Err(error);
                        }
                    }
                }
            }
        };
        let tagger = self.downloader.tagger();
        super::resume::prepare_existing(
            self.context,
            &tagger,
            self.db,
            self.stage,
            root,
            &mut manifest,
        )
        .await?;
        super::resume::save(self.stage, &manifest).await?;
        let mut covers = HashMap::new();
        let mut albums = HashMap::new();
        let mut release_alternates = HashMap::new();
        let mut last_error = None;
        let expected = manifest.expected_count;
        let mut ready = manifest
            .entries
            .iter()
            .filter(|e| e.library_path.is_some() || e.file_path.is_some())
            .count();
        for index in 0..manifest.entries.len() {
            self.context.checkpoint().await?;
            let item = &manifest.entries[index];
            if item.file_path.is_some() || item.library_path.is_some() {
                continue;
            }
            // Recheck older checkpoints that rejected punctuation-only titles.
            if item.status == ImportEntryStatus::FailedMetadataMissing
                && !has_recording_metadata(&item.source)
            {
                continue;
            }
            let progress = |stage, downloaded| {
                report(DownloadTelemetry {
                    stage,
                    downloaded,
                    expected: Some(expected),
                    percent: Some(80.0 * downloaded as f64 / expected.max(1) as f64),
                    ..Default::default()
                })
            };
            let outcome = loop {
                if Instant::now() >= self.end {
                    break Err("download-timeout");
                }
                progress("download", ready).await;
                let cover = if let Some(url) = item.source.artwork_url.as_deref() {
                    match covers.entry(url.to_owned()) {
                        std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                        std::collections::hash_map::Entry::Vacant(entry) => {
                            entry.insert(self.cover(url).await)
                        }
                    }
                    .as_deref()
                } else {
                    None
                };
                let result = self.recover_recording(&item.source, item, &mut albums, &mut release_alternates, cover).await?;
                if let Err(code) = result {
                    if self.retry(code, |stage| progress(stage, ready)).await? {
                        continue;
                    }
                }
                break result;
            };
            let item = &mut manifest.entries[index];
            let stop = match outcome {
                Ok(file) => {
                    ready += 1;
                    item.file_path = Some(file.to_string_lossy().into_owned());
                    item.status = ImportEntryStatus::Downloaded;
                    item.error = None;
                    item.error_code = None;
                    false
                }
                Err(code) => {
                    item.status = ImportEntryStatus::FailedDownload;
                    item.error_code = Some(code.into());
                    item.error = Some(downloader_error_message(code).into());
                    last_error = Some(failure(code));
                    matches!(
                        code,
                        "rate-limited"
                            | "download-timeout"
                            | "provider-forbidden"
                            | "bot-challenge"
                            | "catalog-runtime"
                            | "missing-converter"
                            | "missing-js-runtime"
                    )
                }
            };
            super::resume::save(self.stage, &manifest).await?;
            if stop {
                break;
            }
        }
        Ok((manifest, last_error))
    }
}

fn has_recording_metadata(source: &SpotifyImportTrackMetadata) -> bool {
    source.duration.is_finite()
        && source.duration > 0.0
        && !key(&source.title).is_empty()
        && !key(&source.artist).is_empty()
        && source
            .album
            .as_deref()
            .is_some_and(|album| !key(album).is_empty())
        && source
            .url
            .strip_prefix("https://www.deezer.com/track/")
            .and_then(|id| id.parse::<u64>().ok())
            .is_some_and(|id| id > 0)
}

fn entry(album: &DeezerAlbum, track: DeezerTrack, position: usize) -> ImportEntry {
    let album_artist = if album.artist.name.is_empty() {
        track.artist.name.clone()
    } else {
        album.artist.name.clone()
    };
    let source = SpotifyImportTrackMetadata {
        position,
        url: format!("https://www.deezer.com/track/{}", track.id),
        title: track.title,
        artists: vec![track.artist.name.clone()],
        artist: track.artist.name,
        duration: f64::from(track.duration),
        album: Some(album.title.clone()),
        album_artist: Some(album_artist),
        year: album
            .release_date
            .as_deref()
            .and_then(|date| date.get(..4))
            .filter(|year| year.bytes().all(|b| b.is_ascii_digit()) && *year != "0000")
            .map(ToOwned::to_owned),
        artwork_url: album.cover_big.clone(),
        isrc: track.isrc,
    };
    let ready = has_recording_metadata(&source);
    ImportEntry {
        position,
        source,
        status: if ready {
            ImportEntryStatus::Pending
        } else {
            ImportEntryStatus::FailedMetadataMissing
        },
        error: None,
        error_code: None,
        file_path: None,
        library_path: None,
        library_reused: false,
        provider_track_id: None,
        duplicate_of: None,
        requires_scan: None,
        audio: None,
        catalog: Some(CatalogTrackDetails {
            track_number: track.track_position,
            disc_number: track.disk_number,
            explicit: track.explicit_lyrics,
            title_short: track.title_short,
        }),
    }
}

fn local_spotdl_tool(executable: &str) -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os(if cfg!(windows) {
        "USERPROFILE"
    } else {
        "HOME"
    })?);
    [
        home.join(".config/spotdl").join(executable),
        home.join(".spotdl").join(executable),
    ]
    .into_iter()
    .find(|path| path.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tasks::{ProcessRunner, TaskDefinition, TaskManager, TaskStatus, TaskType};
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    fn recording(id: u64, title: &str, position: usize) -> ImportEntry {
        let album = DeezerAlbum {
            title: "Eden".into(),
            artist: DeezerArtist {
                name: "Sequin".into(),
            },
            release_date: Some("2016-02-15".into()),
            ..Default::default()
        };
        entry(
            &album,
            DeezerTrack {
                id,
                title: title.into(),
                artist: DeezerArtist {
                    name: "Sequin".into(),
                },
                duration: 215,
                explicit_lyrics: Some(false),
                ..Default::default()
            },
            position,
        )
    }

    fn candidate(id: &str, title: &str, duration: u32, year: &str) -> Value {
        json!({"video_id": id, "title": title, "artists":["Sequin"], "album":"Eden", "duration":duration, "year":year, "explicit": false})
    }

    #[test]
    fn requires_album_artist_version_duration_and_unambiguous_video() {
        let entry = recording(1, "Ellipse", 1);
        let mut tracks = vec![
            candidate("fixture0001", "Ellipse (Live)", 215, "2016"),
            candidate("fixture0002", "Ellipse", 190, "2016"),
            candidate("fixture0003", "Ellipse", 215, "2020"),
            candidate("fixture0004", "Ellipse", 214, "2016"),
        ];
        let parse =
            |tracks| serde_json::from_value::<Candidates>(json!({"tracks": tracks})).unwrap();
        assert_eq!(
            choose_video(&entry, &parse(tracks.clone())),
            Ok("fixture0004".into())
        );
        tracks.push(candidate("fixture0005", "Ellipse", 216, "2016"));
        assert_eq!(
            choose_video(&entry, &parse(tracks)),
            Err("catalog-ambiguous")
        );
    }

    #[test]
    fn spotify_retry_keeps_the_recording_and_does_not_substitute_a_remix() {
        let mut source = recording(1, "Beggin (original version)", 1).source;
        source.artist = "Madcon".into();
        source.album = Some("Beggin".into());
        source.duration = 219.0;
        let mut deezer: DeezerTrack = serde_json::from_value(json!({
            "id": 16284181, "title": "Beggin", "artist": {"name":"Madcon"},
            "album": {"title":"Beggin EP"}, "duration": 219
        })).unwrap();
        assert!(spotify_track_matches(&source, &deezer, false));
        deezer.title = "Beggin (Frank Walker Remix)".into();
        assert!(!spotify_track_matches(&source, &deezer, false));
        deezer.title = "Beggin".into();
        deezer.duration = 194;
        assert!(!spotify_track_matches(&source, &deezer, true));
        deezer.duration = 219;
        deezer.album.as_mut().unwrap().title = "Compilation".into();
        assert!(!spotify_track_matches(&source, &deezer, false));
        assert!(spotify_track_matches(&source, &deezer, true));
        assert_eq!(recording_key("Baianá"), recording_key("Baiana"));
        assert_eq!(recording_key("Six Days (Remix) (feat. Mos Def)"), recording_key("Six Days - Remix"));
    }

    #[test]
    fn matches_punctuation_only_titles_without_treating_all_symbols_as_equal() {
        let mut track = recording(2913801141, "???", 1);
        assert_eq!(track.status, ImportEntryStatus::Pending);
        track.source.album = Some("???".into());
        let mut row = candidate("ZPwhib2uuJ4", "!!!", 215, "2016");
        row["album"] = json!("???");
        let choose = |row| {
            let candidates = serde_json::from_value(json!({ "tracks": [row] })).unwrap();
            choose_video(&track, &candidates)
        };
        assert_eq!(choose(row.clone()), Err("catalog-no-match"));
        row["title"] = json!("???");
        assert_eq!(choose(row.clone()), Ok("ZPwhib2uuJ4".into()));
        row["album"] = json!("!!!");
        assert_eq!(choose(row), Err("catalog-no-match"));
    }

    #[test]
    fn accepts_a_remaster_suffix_on_the_same_album_and_checks_the_recording() {
        let mut track = recording(135367320, "Stand Back (2016 Remaster)", 1);
        track.source.artist = "Stevie Nicks".into();
        track.source.album = Some("The Wild Heart (2016 Remastered)".into());
        track.source.duration = 291.0;
        track.source.year = Some("1983".into());
        let mut row = json!({
            "video_id": "q3jrhQvoCSc", "title": "Stand Back", "artists": ["Stevie Nicks"],
            "album": "The Wild Heart (2016 Remastered)", "duration": 292, "explicit": false
        });
        let choose = |track: &ImportEntry, row| {
            let candidates = serde_json::from_value(json!({ "tracks": [row] })).unwrap();
            choose_video(track, &candidates)
        };
        assert_eq!(choose(&track, row.clone()), Ok("q3jrhQvoCSc".into()));
        row["duration"] = json!(272);
        assert_eq!(choose(&track, row.clone()), Err("catalog-no-match"));
        row["duration"] = json!(292);
        row["title"] = json!("Stand Back (Live)");
        assert_eq!(choose(&track, row.clone()), Err("catalog-no-match"));
        row["title"] = json!("Stand Back");
        row["album"] = json!("The Wild Heart");
        assert_eq!(choose(&track, row.clone()), Err("catalog-no-match"));
        track.source.album = Some("The Wild Heart (2023 Remastered)".into());
        row["album"] = json!("The Wild Heart (2023 Remastered)");
        assert_eq!(choose(&track, row), Err("catalog-no-match"));
    }

    #[test]
    fn matches_split_credits_and_remaster_packaging_without_accepting_other_editions() {
        let mut track = recording(1, "Over the Hills (Remastered 2016)", 1);
        track.source.artist = "Ada Jones & Sam King".into();
        track.source.album = Some("The First Album (2016 Remaster)".into());
        let mut row = candidate("fixture0001", "Over the Hills", 215, "2016");
        row["artists"] = json!(["Sam King", "Ada Jones"]);
        row["album"] = json!("The First Album (Super Deluxe / Remastered 2016)");
        let choose = |row| {
            let candidates = serde_json::from_value(json!({ "tracks": [row] })).unwrap();
            choose_video(&track, &candidates)
        };
        assert_eq!(choose(row.clone()), Ok("fixture0001".into()));
        let mut wrong = row.clone();
        wrong["artists"] = json!(["Sam King", "Ada Smith"]);
        assert_eq!(choose(wrong), Err("catalog-no-match"));
        let mut wrong = row.clone();
        wrong["title"] = json!("Over the Hills (Radio Edit)");
        assert_eq!(choose(wrong), Err("catalog-no-match"));
        let mut wrong = row.clone();
        wrong["album"] = json!("The First Album (Super Deluxe / Remastered 2021)");
        assert_eq!(choose(wrong), Err("catalog-no-match"));
        row["title"] = json!("Over the Hills (2016 Remaster)");
        assert_eq!(choose(row), Ok("fixture0001".into()));
    }

    #[test]
    fn uses_exact_release_and_verified_track_position_to_resolve_duplicate_pages() {
        let mut track = recording(1, "Ellipse", 1);
        track.catalog.as_mut().unwrap().disc_number = Some(1);
        track.catalog.as_mut().unwrap().track_number = Some(3);
        let mut repackaged = candidate("fixture0001", "Ellipse", 215, "2016");
        repackaged["album"] = json!("Eden (Super Deluxe)");
        repackaged["release_position"] = json!(3);
        let mut other_position = candidate("fixture0002", "Ellipse", 215, "2016");
        other_position["release_position"] = json!(7);
        let mut same_position = candidate("fixture0003", "Ellipse", 215, "2016");
        same_position["release_position"] = json!(3);
        let candidates = serde_json::from_value(json!({
            "tracks": [repackaged, other_position, same_position]
        })).unwrap();
        assert_eq!(choose_video(&track, &candidates), Ok("fixture0003".into()));
    }

    #[derive(Default)]
    struct Fixture {
        rate_limited: AtomicBool,
        downloads: Mutex<Vec<(String, String, String)>>,
    }

    #[async_trait::async_trait]
    impl ProcessRunner for Fixture {
        async fn run(
            &self,
            _: &str,
            args: &[String],
            options: ProcessOptions,
        ) -> Result<ProcessExecutionResult, ProcessError> {
            let mut exit_code = Some(0);
            let mut stderr = String::new();
            let mut stdout = String::new();
            if args[0] == "-m" {
                assert_eq!(args[1], "yt_dlp");
                assert!(args.iter().any(|arg| arg == "--no-playlist"));
                let option = |name: &str| args.windows(2).find(|pair| pair[0] == name).map(|pair| pair[1].as_str());
                let format = option("--audio-format").unwrap();
                let url = args.last().unwrap().to_owned();
                self.downloads.lock().unwrap().push((
                    url.clone(),
                    format.to_owned(),
                    option("--audio-quality").unwrap_or_default().to_owned(),
                ));
                if url.ends_with("fixture0002") && self.rate_limited.swap(false, Ordering::SeqCst) {
                    exit_code = Some(1);
                    stderr = "HTTP Error 429: Too Many Requests".into();
                } else {
                    let extension = if format == "best" {
                        assert_eq!(option("-f"), Some(NATIVE_AUDIO_SELECTOR));
                        assert_eq!(option("--postprocessor-args"), Some("ExtractAudio+ffmpeg_o:-c:a copy"));
                        if url.ends_with("fixture0002") { "opus" } else { "m4a" }
                    } else {
                        format
                    };
                    let path = options.cwd.unwrap().join(format!("audio.{extension}"));
                    fs::write(path, b"simulated audio").await.unwrap();
                }
            } else if args[1] != BRIDGE {
                stdout = fs::read_to_string(args.last().unwrap()).await.unwrap();
            } else if args[2] == "tag" {
                let path = options.cwd.unwrap().join(&args[3]);
                assert_eq!(fs::read(&path).await.unwrap(), b"simulated audio");
                let info: Value = serde_json::from_str(&args[4]).unwrap();
                let tags = json!({"sourceUrl": info["url"], "duration": 215.0, "title": info["title"], "hasArtwork": false});
                fs::write(path, tags.to_string()).await.unwrap();
            } else if args[2] == "album" {
                stdout = json!({"tracks":[
                    candidate("fixture0001", "Ellipse", 214, "2016"),
                    candidate("fixture0005", "Ellipse", 214, "2016"),
                    candidate("fixture0003", "???", 215, "2016"),
                ]})
                .to_string();
            } else {
                assert_eq!(args[2], "song");
                let track = match args[5].as_str() {
                    "Ellipse" => candidate("fixture0001", "Ellipse", 214, "2016"),
                    "SVU" if args[4].is_empty() => candidate("fixture0002", "SVU", 215, "2016"),
                    "SVU" => candidate("fixture0004", "SVU (Live)", 215, "2016"),
                    other => panic!("unexpected song search: {other}"),
                };
                stdout = json!({"tracks":[track]}).to_string();
            }
            Ok(ProcessExecutionResult {
                exit_code,
                stdout,
                stderr,
                signal: None,
            })
        }
    }

    struct Probe {
        db: DbPool,
        stage: PathBuf,
        fixture: Arc<Fixture>,
    }

    #[async_trait::async_trait]
    impl TaskDefinition for Probe {
        fn validate(&self, payload: &Value) -> bool {
            payload.is_object()
        }

        async fn run(&self, _: Value, context: TaskRunContext) -> Result<(), TaskError> {
            let downloader = SpotDLDownloaderAdapter::with_runner(self.fixture.clone())
                .with_saved_settings(Some(&self.db))
                .await;
            let cached = super::super::resume::load(&self.stage).await?;
            let (_, error) = CatalogAudio::new(
                &downloader,
                &self.db,
                &context,
                &self.stage,
                Instant::now() + Duration::from_secs(10),
            )?
            .acquire(&[], cached, None, |_| std::future::ready(()))
            .await?;
            error.map_or(Ok(()), Err)
        }
    }

    #[tokio::test]
    async fn catalog_batch_preserves_verified_tracks_and_stops_on_rate_limit() {
        let db = DbPool::connect_memory().await.unwrap();
        crate::db::run_migrations(&db, None).await.unwrap();
        sqlx::query(
            "INSERT INTO plugin_configs(plugin_id, enabled, config_json, permissions_json, updated_at)
             VALUES ('spotdl-downloader', 1, ?, '[]', CURRENT_TIMESTAMP)",
        )
        .bind(json!({"outputFormat": "mp3"}).to_string())
        .execute(db.inner())
        .await
        .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let stage = fs::canonicalize(directory.path()).await.unwrap();
        let mut legacy_punctuation_track = recording(3, "???", 3);
        legacy_punctuation_track.status = ImportEntryStatus::FailedMetadataMissing;
        let initial = ManifestDownload {
            entries: vec![
                recording(1, "Ellipse", 1),
                recording(2, "SVU", 2),
                legacy_punctuation_track,
            ],
            expected_count: 3,
            name: None,
            indexed_connection: None,
        };
        super::super::resume::save(&stage, &initial).await.unwrap();
        let fixture = Arc::new(Fixture::default());
        fixture.rate_limited.store(true, Ordering::SeqCst);
        let tasks = TaskManager::new(Some(db.clone()));
        tasks.initialize_tables().await;
        tasks.register(
            TaskType::SpotdlDownload,
            Arc::new(Probe {
                db: db.clone(),
                stage: stage.clone(),
                fixture: fixture.clone(),
            }),
        );
        let start = || tasks.enqueue(TaskType::SpotdlDownload, json!({}), "admin", None);
        let first = start().await.unwrap();
        let first = tasks
            .wait_for_settlement(&first.id, Duration::from_secs(6))
            .await
            .unwrap();
        assert_eq!(first.state, TaskStatus::Failed);
        let cached = super::super::resume::load(&stage).await.unwrap().unwrap();
        assert_eq!(cached.entries[0].status, ImportEntryStatus::Downloaded);
        assert_eq!(
            cached.entries[1].error_code.as_deref(),
            Some("rate-limited")
        );
        assert_eq!(
            cached.entries[2].status,
            ImportEntryStatus::FailedMetadataMissing
        );
        let first_file = cached.entries[0].file_path.clone().unwrap();
        assert_eq!(Path::new(&first_file).extension().unwrap(), "mp3");
        assert_eq!(fixture.downloads.lock().unwrap().len(), 2);
        let until: i64 = sqlx::query_scalar(
            "SELECT blocked_until FROM acquisition_provider_cooldown WHERE provider='spotdl'",
        )
        .fetch_one(db.inner())
        .await
        .unwrap();
        assert!(until > chrono::Utc::now().timestamp_millis());
        sqlx::query("UPDATE acquisition_provider_cooldown SET blocked_until=0")
            .execute(db.inner())
            .await
            .unwrap();
        sqlx::query("UPDATE plugin_configs SET config_json=? WHERE plugin_id='spotdl-downloader'")
            .bind(json!({"outputFormat": " Auto "}).to_string())
            .execute(db.inner())
            .await
            .unwrap();
        let next = start().await.unwrap();
        let next = tasks
            .wait_for_settlement(&next.id, Duration::from_secs(6))
            .await
            .unwrap();
        assert_eq!(next.state, TaskStatus::Finished, "{:?}", next.error);
        let resumed = super::super::resume::load(&stage).await.unwrap().unwrap();
        assert_eq!(
            resumed.entries[0].file_path.as_deref(),
            Some(first_file.as_str())
        );
        for (entry, extension) in resumed.entries[1..].iter().zip(["opus", "m4a"]) {
            assert_eq!(entry.status, ImportEntryStatus::Downloaded);
            assert_eq!(
                Path::new(entry.file_path.as_ref().unwrap()).extension().unwrap(),
                extension
            );
        }
        assert_eq!(
            *fixture.downloads.lock().unwrap(),
            [
                ("fixture0001", "mp3", "320k"),
                ("fixture0002", "mp3", "320k"),
                ("fixture0002", "best", ""),
                ("fixture0003", "best", ""),
            ]
            .map(|(id, format, quality)| (
                format!("https://music.youtube.com/watch?v={id}"),
                format.to_owned(),
                quality.to_owned(),
            ))
        );
        tasks.close();
    }
}
