"""YouTube Music and audio tagging bindings for the Rust acquisition worker."""

import base64
import json
import re
import sys
import unicodedata
from pathlib import Path


def key(text):
    normalized = "".join(c for c in unicodedata.normalize("NFKD", text).lower()
                         if not unicodedata.combining(c))
    return "".join(c for c in normalized if c.isalnum()) or normalized.strip()


def release_key(text):
    package = r"(?:(?:super\s+)?deluxe|expanded|standard)(?:\s+edition)?"
    remaster = r"(?:[0-9]{4}\s+remaster(?:ed)?|remaster(?:ed)?\s+[0-9]{4})"
    text = re.sub(rf"(?i)([\[(])\s*{package}\s*/\s*({remaster}\s*[\])])\s*$", r"\1\2", text)
    text = re.sub(rf"(?i)(?:\s*[\[(]\s*{package}\s*[\])]|\s+(?:EP|[-–—]\s+single))\s*$", "", text)
    text = re.sub(r"(?i)\b(?:([0-9]{4})\s+remaster(?:ed)?|remaster(?:ed)?\s+([0-9]{4}))\b",
                  r"remaster \1\2", text)
    return key(text)


def artists(item):
    return [a["name"] for a in (item.get("artists") or []) if a.get("name")]


def artist_key(text):
    return key(re.sub(r"(?i)^the\s+", "", text.strip()))


def artist_parts(credit):
    return {artist_key(part) for part in re.split(r"(?i)\s+(?:&|and|/)\s+", credit)}


def artist_matches(expected, names):
    if any(artist_key(name) == artist_key(expected) for name in names):
        return True
    expected_parts = artist_parts(expected)
    actual_parts = set().union(*(artist_parts(name) for name in names))
    return len(expected_parts) > 1 and "" not in expected_parts and expected_parts <= actual_parts


def seconds(song):
    duration = song.get("duration_seconds")
    if duration is not None:
        return duration
    parts = (song.get("duration") or "").split(":")
    if len(parts) in (2, 3) and all(part.isdecimal() for part in parts):
        return sum(int(part) * 60 ** index for index, part in enumerate(reversed(parts)))
    return None


def official_title(title, artist):
    parts = re.split(r"\s+[-\u2013\u2014]\s+", title, maxsplit=1)
    if len(parts) == 2 and key(parts[0]) == key(artist):
        title = parts[1]
    return key(re.sub(r"(?i)\s*(?:\((?:official )?audio\)|\[(?:official )?audio\])\s*$", "", title))


def official_audio(artist, album, title, cookiefile=None):
    from yt_dlp import YoutubeDL
    from yt_dlp.utils import DownloadError

    def channel_name(row):
        return re.sub(r" - Topic$", "", row.get("channel") or "")

    def named_upload(row):
        if not row:
            return False
        channel = channel_name(row)
        name = row.get("title") or ""
        return ((artist_matches(artist, [channel]) or artist_key(channel) in artist_parts(artist))
                and any(official_title(name, credit) == key(title) for credit in (artist, channel)))

    opts = {"quiet": True, "skip_download": True, "cachedir": False, "noplaylist": True,
            "socket_timeout": 12, "retries": 0, "extractor_retries": 0}
    if cookiefile:
        opts["cookiefile"] = cookiefile
    with YoutubeDL({**opts, "extract_flat": True, "playlistend": 12}) as ydl:
        results = ydl.extract_info(f"ytsearch12:{artist} {title} audio", download=False)
        ids = dict.fromkeys(row["id"] for row in (results or {}).get("entries", [])
                            if named_upload(row) and row.get("channel_is_verified") is not False
                            and re.fullmatch(r"[\w-]{11}", row.get("id", ""), re.ASCII))
    if len(ids) > 3:
        return {"ambiguous": True}
    tracks = []
    with YoutubeDL(opts) as ydl:
        for video_id in ids:
            try:
                row = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
            except DownloadError as error:
                if "sign in to confirm your age" in str(error).lower():
                    continue
                raise
            if (not named_upload(row) or row.get("channel_is_verified") is not True
                    or row.get("id") != video_id or row.get("age_limit") != 0):
                continue
            release = row.get("album")
            if release:
                credits = row.get("artists") or [row.get("artist") or ""]
                if not artist_matches(artist, credits) or key(row.get("track") or "") != key(title):
                    continue
            else:
                # A member's channel needs structured credits for the complete group.
                if not artist_matches(artist, [channel_name(row)]):
                    continue
                # A named artist upload must explicitly tie the title to the catalog release.
                credit = re.search(r"(?im)^[ '\"\u2018\u201c]*(.+?)['\"\u2019\u201d]?\s+is taken from the album\s+['\"\u2018\u201c](.+?)['\"\u2019\u201d](?=\s*(?:[.,!?]|$))",
                                   row.get("description") or "")
                if credit is None or key(credit[1]) != key(title):
                    continue
                release = credit[2]
            if release_key(release) == release_key(album):
                date = row.get("release_date") or ""
                tracks.append({"video_id": video_id, "title": title, "artists": [artist],
                               "album": release, "year": date[:4] or None, "duration": row.get("duration")})
    return {"tracks": tracks}


def candidates(mode, artist, album, title, cookiefile=None):
    if mode == "official_audio":
        return official_audio(artist, album, title, cookiefile)
    from ytmusicapi import YTMusic

    yt = YTMusic()
    if mode in ("album", "album_audio", "album_video"):
        releases = yt.search(f"{artist} {album}", filter="albums", limit=8)
        matching = {
            r["browseId"] for r in releases
            if (r.get("browseId") or "").startswith("MPRE")
            and release_key(r.get("title") or "") == release_key(album)
            and artist_matches(artist, artists(r))
        }
        if len(matching) > 6:
            return {"ambiguous": True}
        rows = []
        for browse_id in sorted(matching):
            release = yt.get_album(browse_id)
            songs = release.get("tracks") or []
            if mode == "album_audio":
                playlist_id = release.get("audioPlaylistId") or ""
                if not re.fullmatch(r"OLAK5uy_[A-Za-z0-9_-]+", playlist_id):
                    continue
                songs = yt.get_playlist(playlist_id, limit=101).get("tracks") or []
            if len(songs) > 100:
                continue
            complete_tracklist = mode != "album_audio" and release.get("trackCount") == len(songs)
            rows.extend(
                (song, release.get("title"), release.get("year"), position if complete_tracklist else None)
                for position, song in enumerate(songs, 1)
            )
    else:
        query = " ".join(value for value in (artist, title, album) if value)
        # Search without provider spelling suggestions and keep enough results
        # for the Rust matcher to check release and recording metadata.
        matches = yt.search(query, filter="songs", limit=20, ignore_spelling=True)
        rows = [(item, (item.get("album") or {}).get("name"), None, None) for item in matches[:20]]
    return {"tracks": [
        {
            "video_id": song.get("videoId"),
            "title": song.get("title"),
            "artists": artists(song),
            "album": name,
            "year": str(year) if year else None,
            "duration": seconds(song),
            "explicit": song.get("isExplicit"),
            **({"release_position": position} if position is not None else {}),
        }
        for song, name, year, position in rows
        # YouTube Music can substitute a music video in an album slot and still
        # report the song duration for that slot. Let the song search find the audio.
        if song.get("isAvailable", True)
        and (song.get("videoType") == "MUSIC_VIDEO_TYPE_OMV" if mode == "album_video"
             else song.get("videoType") not in ("MUSIC_VIDEO_TYPE_OMV", "MUSIC_VIDEO_TYPE_UGC"))
    ]}


def tag_id3(tags, metadata, artwork):
    from mutagen.id3 import APIC, TALB, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK, TSRC, WOAS

    tags.add(WOAS(url=metadata["url"]))
    for field, frame in (
        ("title", TIT2), ("artist", TPE1), ("album", TALB), ("album_artist", TPE2),
        ("year", TDRC), ("isrc", TSRC), ("track_number", TRCK), ("disc_number", TPOS),
    ):
        if metadata.get(field):
            tags.add(frame(encoding=3, text=str(metadata[field])))
    if artwork:
        tags.setall("APIC", [APIC(encoding=3, mime="image/jpeg", type=3,
                                 desc="Front cover", data=artwork)])


def tag_mp4(tags, metadata, artwork):
    from mutagen.mp4 import MP4Cover

    for field, key in (
        ("title", "\xa9nam"), ("artist", "\xa9ART"), ("album", "\xa9alb"),
        ("album_artist", "aART"), ("year", "\xa9day"),
    ):
        if metadata.get(field):
            tags[key] = [str(metadata[field])]
    tags["----:spotdl:WOAS"] = [metadata["url"].encode("utf-8")]
    if metadata.get("isrc"):
        tags["----:spotdl:ISRC"] = [metadata["isrc"].encode("utf-8")]
    for field, key in (("track_number", "trkn"), ("disc_number", "disk")):
        if metadata.get(field):
            tags[key] = [(metadata[field], 0)]
    if artwork:
        tags["covr"] = [MP4Cover(artwork, MP4Cover.FORMAT_JPEG)]


def tag_vorbis(audio, metadata, artwork):
    from mutagen.flac import FLAC, Picture

    audio.tags["woas"] = [metadata["url"]]
    for field, key in (
        ("title", "title"), ("artist", "artist"), ("album", "album"),
        ("album_artist", "albumartist"), ("year", "date"), ("isrc", "isrc"),
        ("track_number", "tracknumber"), ("disc_number", "discnumber"),
    ):
        if metadata.get(field):
            audio.tags[key] = [str(metadata[field])]
    if artwork:
        picture = Picture()
        picture.type = 3
        picture.mime = "image/jpeg"
        picture.desc = "Front cover"
        picture.data = artwork
        if isinstance(audio, FLAC):
            audio.clear_pictures()
            audio.add_picture(picture)
        else:
            audio.tags["metadata_block_picture"] = [base64.b64encode(picture.write()).decode("ascii")]


def tag(filename, metadata, cover):
    from mutagen import File
    from mutagen.flac import FLAC
    from mutagen.mp3 import MP3
    from mutagen.mp4 import MP4
    from mutagen.oggopus import OggOpus
    from mutagen.oggvorbis import OggVorbis
    from mutagen.wave import WAVE

    # Check the actual container before writing tags to the downloaded file.
    expected = {".mp3": MP3, ".wav": WAVE, ".m4a": MP4, ".mp4": MP4, ".flac": FLAC,
                ".ogg": OggVorbis, ".opus": OggOpus}
    audio = File(filename)
    if not isinstance(audio, expected[Path(filename).suffix]):
        raise ValueError("Audio does not match the requested container")
    if audio.tags is None:
        audio.add_tags()
    artwork = Path(cover).read_bytes() if cover else None
    if isinstance(audio, (MP3, WAVE)):
        tag_id3(audio.tags, metadata, artwork)
        audio.save(v2_version=3)
    else:
        if isinstance(audio, MP4):
            tag_mp4(audio.tags, metadata, artwork)
        else:
            tag_vorbis(audio, metadata, artwork)
        audio.save()


if sys.argv[1] == "tag":
    tag(sys.argv[2], json.loads(sys.argv[3]), sys.argv[4])
else:
    print(json.dumps(candidates(*sys.argv[1:])))
