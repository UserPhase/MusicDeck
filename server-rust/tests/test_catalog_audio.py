import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from mutagen.mp4 import MP4


BRIDGE = Path(__file__).resolve().parents[1] / "src" / "acquisition" / "catalog_audio.py"


class CatalogAudioTests(unittest.TestCase):
    def test_album_candidates_keep_the_rust_bridge_fields(self):
        output = io.StringIO()
        with patch("ytmusicapi.YTMusic", autospec=True) as client:
            yt = client.return_value
            yt.search.return_value = [{
                "browseId": "MPREfixture",
                "title": "Test Album",
                "artists": [{"name": "Test Artist"}],
            }]
            yt.get_album.return_value = {
                "title": "Test Album",
                "year": 2026,
                "tracks": [
                    {
                        "videoId": "abcdefghijk",
                        "title": "Test Track",
                        "artists": [{"name": "Test Artist"}],
                        "duration": "3:35",
                        "isExplicit": False,
                    },
                    {"videoId": "unavailable", "isAvailable": False},
                    {
                        "videoId": "gwS9BIqbffU",
                        "title": "Stand Back",
                        "videoType": "MUSIC_VIDEO_TYPE_OMV",
                        "duration_seconds": 292,
                    },
                ],
            }
            with patch.object(sys, "argv", [str(BRIDGE), "album", "Test Artist", "Test Album", ""]):
                with redirect_stdout(output):
                    runpy.run_path(str(BRIDGE), run_name="__main__")
            yt.search.assert_called_once_with("Test Artist Test Album", filter="albums", limit=8)
            yt.get_album.assert_called_once_with("MPREfixture")
            videos = io.StringIO()
            with patch.object(sys, "argv", [str(BRIDGE), "album_video", "Test Artist", "Test Album", ""]):
                with redirect_stdout(videos):
                    runpy.run_path(str(BRIDGE), run_name="__main__")

        self.assertEqual(json.loads(output.getvalue()), {"tracks": [{
            "video_id": "abcdefghijk", "title": "Test Track", "artists": ["Test Artist"],
            "album": "Test Album", "year": "2026", "duration": 215, "explicit": False,
        }]})
        self.assertEqual([row["video_id"] for row in json.loads(videos.getvalue())["tracks"]],
                         ["gwS9BIqbffU"])

    def test_album_matches_split_credits_and_preserves_remaster_year_and_position(self):
        output = io.StringIO()
        split_credits = [{"name": "Sam King"}, {"name": "Ada Jones"}]
        with patch("ytmusicapi.YTMusic", autospec=True) as client:
            yt = client.return_value
            yt.search.return_value = [
                {"browseId": "MPREwrongArtist", "title": "Eden (2016 Remaster)",
                 "artists": [{"name": "Ada Jones"}]},
                {"browseId": "MPREwrongYear", "title": "Eden (Remastered 2021)",
                 "artists": split_credits},
                {"browseId": "MPREcorrect", "title": "Eden (Super Deluxe / Remastered 2016)",
                 "artists": split_credits},
            ]
            yt.get_album.return_value = {
                "title": "Eden (Super Deluxe / Remastered 2016)", "year": 1997,
                "trackCount": 2, "tracks": [
                    {"videoId": "other000001", "title": "Other", "isAvailable": False},
                    {"videoId": "fixture0001", "title": "Test Track", "artists": split_credits,
                     "duration_seconds": 215, "videoType": "MUSIC_VIDEO_TYPE_ATV"},
                ],
            }
            with patch.object(sys, "argv", [str(BRIDGE), "album", "Ada Jones & Sam King",
                                           "Eden (2016 Remaster)", ""]):
                with redirect_stdout(output):
                    runpy.run_path(str(BRIDGE), run_name="__main__")
            yt.get_album.assert_called_once_with("MPREcorrect")
        tracks = json.loads(output.getvalue())["tracks"]
        self.assertEqual([(t["video_id"], t["release_position"]) for t in tracks], [("fixture0001", 2)])

    def test_punctuation_only_album_matches_only_its_own_release(self):
        output = io.StringIO()
        artist = [{"name": "Lindsey Nicole"}]
        with patch("ytmusicapi.YTMusic", autospec=True) as client:
            yt = client.return_value
            yt.search.return_value = [
                {"browseId": "MPREother", "title": "!!!", "artists": artist},
                {"browseId": "MPREsingle", "title": "???", "artists": artist},
            ]
            yt.get_album.return_value = {
                "title": "???", "year": 2024, "tracks": [{
                    "videoId": "ZPwhib2uuJ4", "title": "???", "artists": artist,
                    "duration_seconds": 184, "videoType": "MUSIC_VIDEO_TYPE_ATV",
                    "isExplicit": True,
                }],
            }
            with patch.object(sys, "argv", [str(BRIDGE), "album", "Lindsey Nicole", "???", ""]):
                with redirect_stdout(output):
                    runpy.run_path(str(BRIDGE), run_name="__main__")
            yt.get_album.assert_called_once_with("MPREsingle")

        self.assertEqual(json.loads(output.getvalue())["tracks"][0]["video_id"], "ZPwhib2uuJ4")

    def test_album_audio_reads_the_release_linked_audio_playlist(self):
        output = io.StringIO()
        artist = [{"name": "Example Artist"}]
        with patch("ytmusicapi.YTMusic", autospec=True) as client:
            yt = client.return_value
            yt.search.return_value = [{"browseId": "MPREfixture", "title": "Example Album", "artists": artist}]
            yt.get_album.return_value = {
                "title": "Example Album", "year": "2025", "audioPlaylistId": "OLAK5uy_fixture",
                "tracks": [{"videoId": "videoonly00", "videoType": "MUSIC_VIDEO_TYPE_OMV"}],
            }
            yt.get_playlist.return_value = {"tracks": [{
                "videoId": "audioonly00", "title": "Example Song", "artists": artist,
                "duration_seconds": 130, "videoType": "MUSIC_VIDEO_TYPE_ATV", "isExplicit": True,
            }]}
            with patch.object(sys, "argv", [str(BRIDGE), "album_audio", "Example Artist", "Example Album", ""]):
                with redirect_stdout(output):
                    runpy.run_path(str(BRIDGE), run_name="__main__")
            yt.get_playlist.assert_called_once_with("OLAK5uy_fixture", limit=101)
        self.assertEqual(json.loads(output.getvalue()), {"tracks": [{
            "video_id": "audioonly00", "title": "Example Song", "artists": ["Example Artist"],
            "album": "Example Album", "year": "2025", "duration": 130, "explicit": True,
        }]})

    def test_official_audio_requires_a_verified_artist_and_matching_release(self):
        artist = "Example Artist"
        good = {"id": "artist00001", "title": f"{artist} – Example Song (audio)",
                "channel": artist, "channel_is_verified": True, "age_limit": 0, "duration": 152,
                "description": "'Example Song' is taken from the album 'We’re Here', out now."}
        wrong_release = {**good, "id": "artist00002", "description":
                         "'Example Song' is taken from the album 'We’re Here (2017 Remaster)'."}
        unverified = {**good, "id": "artist00003", "channel_is_verified": False}
        remix = {**good, "id": "artist00004", "title": "Example Song (Remix)"}
        output = io.StringIO()
        with patch("yt_dlp.YoutubeDL", autospec=True) as downloader:
            extract = downloader.return_value.__enter__.return_value.extract_info
            flat_good = {k: v for k, v in good.items() if k != "channel_is_verified"}
            extract.side_effect = [{"entries": [flat_good, wrong_release, unverified, remix]}, good, wrong_release]
            with patch.object(sys, "argv", [str(BRIDGE), "official_audio", artist, "We're Here", "Example Song"]):
                with redirect_stdout(output):
                    runpy.run_path(str(BRIDGE), run_name="__main__")
            self.assertEqual(extract.call_count, 3)
        self.assertEqual(json.loads(output.getvalue())["tracks"], [{
            "video_id": "artist00001", "title": "Example Song", "artists": [artist],
            "album": "We’re Here", "duration": 152, "year": None,
        }])

    def test_official_collaboration_on_a_members_channel_needs_full_release_credits(self):
        artist = "Ada Jones & Sam King"
        good = {"id": "artist00001", "title": "Ada Jones - Example Song (Audio)",
                "channel": "Ada Jones", "channel_is_verified": True, "age_limit": 0,
                "duration": 152, "artists": ["Sam King", "Ada Jones"], "track": "Example Song",
                "album": "Eden"}
        solo = {**good, "id": "artist00002", "artists": ["Ada Jones"]}
        unproven = {**good, "id": "artist00003", "album": None,
                    "description": "'Example Song' is taken from the album 'Eden'."}
        output = io.StringIO()
        with patch("yt_dlp.YoutubeDL", autospec=True) as downloader:
            extract = downloader.return_value.__enter__.return_value.extract_info
            extract.side_effect = [{"entries": [good, solo, unproven]}, good, solo, unproven]
            with patch.object(sys, "argv", [str(BRIDGE), "official_audio", artist, "Eden", "Example Song"]):
                with redirect_stdout(output):
                    runpy.run_path(str(BRIDGE), run_name="__main__")
        self.assertEqual([row["video_id"] for row in json.loads(output.getvalue())["tracks"]],
                         ["artist00001"])

    def test_song_search_can_find_a_recording_below_the_first_eight_results(self):
        output = io.StringIO()
        album = "The Wild Heart (2016 Remastered)"
        with patch("ytmusicapi.YTMusic", autospec=True) as client:
            yt = client.return_value
            yt.search.return_value = [{"isAvailable": False}] * 12 + [{
                "videoId": "q3jrhQvoCSc", "title": "Stand Back",
                "artists": [{"name": "Stevie Nicks"}], "album": {"name": album},
                "duration_seconds": 292, "videoType": "MUSIC_VIDEO_TYPE_ATV",
            }]
            with patch.object(sys, "argv", [str(BRIDGE), "song", "Stevie Nicks", album,
                                           "Stand Back (2016 Remaster)"]):
                with redirect_stdout(output):
                    runpy.run_path(str(BRIDGE), run_name="__main__")
            yt.search.assert_called_once_with(
                f"Stevie Nicks Stand Back (2016 Remaster) {album}", filter="songs",
                limit=20, ignore_spelling=True,
            )

        self.assertEqual(json.loads(output.getvalue())["tracks"][0]["video_id"], "q3jrhQvoCSc")

    def test_tagged_m4a_preserves_duration_and_recording_identity(self):
        metadata = {
            "url": "https://www.deezer.com/track/123",
            "title": "Test Track", "isrc": "USAAA2600001", "track_number": 2,
        }
        ffmpeg = os.getenv("FFMPEG_PATH", "ffmpeg")
        with tempfile.TemporaryDirectory() as directory:
            audio = Path(directory) / "audio.m4a"
            subprocess.run([
                ffmpeg, "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
                "-t", "1", "-c:a", "aac", str(audio),
            ], check=True, timeout=15)
            duration = MP4(audio).info.length
            self.assertGreater(duration, 0)
            subprocess.run([
                sys.executable, str(BRIDGE), "tag", str(audio), json.dumps(metadata), "",
            ], check=True, timeout=15)
            tagged = MP4(audio)
            self.assertEqual(tagged.info.length, duration)
            self.assertEqual(tagged.tags["\xa9nam"], [metadata["title"]])
            self.assertEqual(tagged.tags["----:spotdl:WOAS"], [metadata["url"].encode("utf-8")])
            self.assertEqual(tagged.tags["----:spotdl:ISRC"], [metadata["isrc"].encode("utf-8")])
            self.assertEqual(tagged.tags["trkn"], [(2, 0)])
