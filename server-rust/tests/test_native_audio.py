import asyncio
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from spotdl.download.downloader import Downloader
from spotdl.utils.ffmpeg import async_convert
from yt_dlp import YoutubeDL
from yt_dlp.postprocessor.ffmpeg import FFmpegExtractAudioPP


SRC = Path(__file__).resolve().parents[1] / "src"
NATIVE = runpy.run_path(str(SRC / "acquisition" / "spotdl_native.py"))
FFMPEG = os.getenv("FFMPEG_PATH", "ffmpeg")
FFPROBE = os.getenv("FFPROBE_PATH", "ffprobe")


def tool(*args):
    return subprocess.check_output(args, timeout=20, text=True)


def packet_hash(path):
    return tool(FFMPEG, "-v", "error", "-i", str(path), "-map", "0:a:0",
                "-c:a", "copy", "-f", "hash", "-hash", "sha256", "-").strip()


def make_audio(path, encoder, *options):
    tool(FFMPEG, "-v", "error", "-f", "lavfi", "-i", "sine=frequency=660",
         "-t", "2", "-c:a", encoder, *options, str(path))


def inspect(path):
    return json.loads(tool(sys.executable, "-B", str(SRC / "audio" / "recording_tags.py"),
                           FFPROBE, str(path)))


class NativeAudioTests(unittest.TestCase):
    def test_spotdl_uses_independent_stream_copy_settings_per_song(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            webm, mp4 = root / "source.webm", root / "source.mp4"
            make_audio(webm, "libopus")
            make_audio(mp4, "aac")
            sources = {"opus": webm, "mp4a.40.2": mp4}
            downloader = SimpleNamespace(
                settings={"cookie_file": None, "skip_explicit": False, "format": "mp3", "bitrate": "320k"},
                errors=[], search=lambda song: song.name,
            )

            async def download(worker, song):
                settings = worker.settings
                self.assertEqual(settings["bitrate"], "disable")
                destination = root / ("result." + settings["format"])
                success, result = await async_convert(
                    sources[song.name], destination, FFMPEG, settings["format"],
                    ffmpeg_args=settings["ffmpeg_args"],
                )
                self.assertTrue(success, result)
                self.assertEqual(packet_hash(sources[song.name]), packet_hash(destination))
                return song, destination

            async def download_all():
                songs = [SimpleNamespace(name=codec, url=codec, download_url=None,
                                         explicit=False) for codec in sources]
                return await asyncio.gather(
                    *(Downloader.async_search_and_download(downloader, song) for song in songs)
                )

            with patch.object(Downloader, "async_search_and_download", download):
                with patch("spotdl.providers.audio.base.AudioProvider", autospec=True) as provider:
                    provider.return_value.get_download_metadata.side_effect = lambda url: {
                        "acodec": url, "ext": sources[url].suffix[1:], "abr": 128,
                    }
                    NATIVE["install_native_download"]("bestaudio")
                    results = asyncio.run(download_all())

            self.assertEqual(downloader.errors, [])
            self.assertEqual(downloader.settings["format"], "mp3")
            self.assertEqual([file.suffix for _, file in results], [".opus", ".m4a"])
            for source, file in results:
                metadata = json.loads(file.with_name(file.name + ".source.json").read_text(encoding="utf-8"))
                self.assertEqual(metadata["acodec"], source.name)
                self.assertEqual(metadata["processing"], "streamCopy")

    def test_inspects_original_lossless_and_lossy_stream_properties(self):
        with tempfile.TemporaryDirectory() as directory:
            variants = [
                ("flac", "flac", "flac", 24, ("-sample_fmt", "s32")),
                ("m4a", "alac", "alac", 24, ("-sample_fmt", "s32p")),
                ("wav", "pcm_s24le", "pcm_s24le", 24, ()),
                ("mp3", "libmp3lame", "mp3", None, ("-b:a", "128k")),
            ]
            for extension, encoder, codec, depth, args in variants:
                with self.subTest(codec=codec):
                    audio = Path(directory) / f"source.{extension}"
                    make_audio(audio, encoder, "-ar", "48000", *args)
                    original = audio.read_bytes()
                    tags = inspect(audio)
                    self.assertEqual(tags["codec"], codec)
                    self.assertEqual(tags["sampleRateHz"], 48000)
                    self.assertEqual(tags["bitDepth"], depth)
                    self.assertEqual(tags["lossless"], depth is not None)
                    if codec == "mp3":
                        self.assertEqual(tags["bitrateKbps"], 128)
                    self.assertEqual(audio.read_bytes(), original)

    def test_ytdlp_native_postprocessor_and_tags_keep_opus_packets(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "audio.webm"
            make_audio(source, "libopus")
            with YoutubeDL({"quiet": True, "postprocessor_args": {
                "extractaudio+ffmpeg_o": ["-c:a", "copy"],
            }}) as downloader:
                _, output = FFmpegExtractAudioPP(downloader, preferredcodec="best").run(
                    {"filepath": str(source), "ext": "webm"}
                )
            native = Path(output["filepath"])
            self.assertEqual(native.suffix, ".opus")
            tool(sys.executable, "-B", str(SRC / "acquisition" / "catalog_audio.py"),
                 "tag", str(native), json.dumps({"url": "https://www.deezer.com/track/1",
                                                 "title": "Native fixture"}), "")
            self.assertEqual(packet_hash(source), packet_hash(native))
            tags = inspect(native)
            self.assertEqual(tags["codec"], "opus")
            self.assertEqual(tags["sourceUrl"], "https://www.deezer.com/track/1")
            self.assertAlmostEqual(tags["duration"], 2, delta=0.1)

    def test_fragmented_m4a_gets_duration_from_audio_stream(self):
        with tempfile.TemporaryDirectory() as directory:
            audio = Path(directory) / "fragmented.m4a"
            make_audio(audio, "aac", "-movflags", "+empty_moov+frag_keyframe")
            tags = inspect(audio)
            self.assertEqual(tags["codec"], "aac")
            self.assertAlmostEqual(tags["duration"], 2, delta=0.1)

    def test_audio_stream_duration_wins_over_a_longer_container(self):
        with tempfile.TemporaryDirectory() as directory:
            audio = Path(directory) / "mixed.mp4"
            tool(FFMPEG, "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:duration=6",
                 "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "mpeg4", "-c:a", "aac", str(audio))
            self.assertAlmostEqual(inspect(audio)["duration"], 2, delta=0.1)
