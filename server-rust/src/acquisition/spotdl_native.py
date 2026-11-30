"""Run spotDL with a stream-copy output container selected per recording."""

import asyncio
import json
import logging
import shlex
import sys
from copy import copy
from pathlib import Path


def native_format(codec):
    if codec == "aac" or codec.startswith("mp4a."):
        return "m4a", "^(mp4a[.]|aac$)"
    return {
        "opus": ("opus", "^opus$"),
        "vorbis": ("ogg", "^vorbis$"),
        "mp3": ("mp3", "^mp3$"),
        "flac": ("flac", "^flac$"),
    }.get(codec)


def install_native_download(selector):
    from spotdl.download.downloader import Downloader, reinit_song
    from spotdl.providers.audio.base import AudioProvider

    download = Downloader.async_search_and_download
    logger = logging.getLogger("spotdl.download.downloader")

    async def download_native(self, song):
        # spotDL authenticates, discovers and tags normally. Only the transfer
        # settings are copied, so parallel songs can choose different containers.
        worker = copy(self)
        worker.settings = self.settings.copy()
        loop = asyncio.get_running_loop()
        try:
            if not song.name and song.url:
                song = await loop.run_in_executor(None, reinit_song, song)
            if song.explicit and self.settings["skip_explicit"]:
                return await download(worker, song)
            url = song.download_url or await loop.run_in_executor(None, self.search, song)
            provider = AudioProvider(
                output_format="best",
                cookie_file=self.settings["cookie_file"],
                yt_dlp_args="-f " + shlex.quote(selector),
            )
            info = await loop.run_in_executor(None, provider.get_download_metadata, url)
            output = native_format(info.get("acodec") or "")
            if output is None:
                raise ValueError("No supported native audio format")
        except Exception as error:
            message = f"{song.url} - {type(error).__name__}: {error}"
            logger.error("%s", message)
            self.errors.append(message)
            return song, None

        container, codec = output
        # Restrict the real download to this codec family, even if formats
        # change between extraction and transfer. FFmpeg must only copy audio.
        filter_expression = f"[acodec~='{codec}']"
        worker.settings.update(
            format=container, bitrate="disable",
            yt_dlp_args="-f " + shlex.quote(f"bestaudio{filter_expression}/best{filter_expression}"),
            ffmpeg_args="-map 0:a:0 -vn -c:a copy",
            sponsor_block=False,
        )
        song = copy(song)
        song.download_url = url
        result = await download(worker, song)
        if result[1] is not None:
            path = Path(result[1])
            try:
                path.with_name(path.name + ".source.json").write_text(json.dumps({
                    **{key: info.get(key) for key in ("ext", "acodec", "abr", "asr")},
                    "processing": "streamCopy",
                }), encoding="utf-8")
            except OSError:
                logger.debug("Could not save native audio source diagnostics")
        return result

    Downloader.async_search_and_download = download_native


if __name__ == "__main__":
    from spotdl.console import console_entry_point

    install_native_download(sys.argv.pop(1))
    console_entry_point()
