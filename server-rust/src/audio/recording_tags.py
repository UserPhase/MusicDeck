import sys, json, base64, hashlib, math, subprocess
from fractions import Fraction
from mutagen import File
from mutagen.id3 import ID3
from mutagen.flac import Picture
ffprobe, filename = sys.argv[1:]
audio = File(filename)
if audio is None: raise RuntimeError('Unsupported or invalid audio file')
tags = audio.tags or {}
def positive_duration(value):
    try:
        seconds = float(value)
        return seconds if math.isfinite(seconds) and seconds > 0 else None
    except (TypeError, ValueError, OverflowError):
        return None
def probe_audio():
    try:
        result = subprocess.run([
            ffprobe, '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'a:0',
            '-show_entries', 'stream=codec_name,duration,duration_ts,time_base:format=duration',
            '-of', 'json', filename,
        ], stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=10)
        probe = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None, None
    stream = next(iter(probe.get('streams', [])), {})
    duration = positive_duration(stream.get('duration'))
    if duration is None:
        try:
            duration = positive_duration(int(stream['duration_ts']) * Fraction(stream['time_base']))
        except (KeyError, TypeError, ValueError, ZeroDivisionError):
            pass
    return duration or positive_duration(probe.get('format', {}).get('duration')), stream.get('codec_name')
duration, codec = probe_audio()
def value(*keys):
    for key in keys:
        try: item = tags.get(key)
        except (KeyError, ValueError): continue
        if item is None: continue
        item = getattr(item, 'url', getattr(item, 'text', item))
        if not isinstance(item, (list, tuple)): item = [item]
        values = [v.decode('utf-8', 'replace') if isinstance(v, bytes) else str(v) for v in item]
        result = '; '.join(v.strip() for v in values if v.strip())
        if result: return result
    return None
def number(mp4_key, *keys):
    item = tags.get(mp4_key)
    if item and isinstance(item[0], tuple): return item[0][0]
    result = (value(*keys) or '').split('/', 1)[0].strip()
    return int(result) if result.isascii() and result.isdecimal() else None
if isinstance(tags, ID3):
    image_data = [frame.data for frame in tags.getall('APIC')]
elif getattr(audio, 'pictures', None):
    image_data = [picture.data for picture in audio.pictures]
elif tags.get('covr'):
    image_data = [bytes(image) for image in tags.get('covr')]
elif tags.get('metadata_block_picture'):
    image_data = []
    for encoded in tags.get('metadata_block_picture'):
        try: image_data.append(Picture(base64.b64decode(encoded)).data)
        except (ValueError, TypeError): pass
else:
    image_data = []
artwork = [hashlib.sha256(data).hexdigest() for data in image_data if data]
print(json.dumps({
    'artist': value('TPE1', '\xa9ART', 'artist'),
    'albumArtist': value('TPE2', 'aART', 'albumartist', 'album_artist'),
    'title': value('TIT2', '\xa9nam', 'title'),
    'album': value('TALB', '\xa9alb', 'album'),
    'year': value('TDRC', 'TYER', '\xa9day', 'date', 'year'),
    'isrc': value('TSRC', '----:com.apple.iTunes:ISRC', '----:spotdl:ISRC', 'isrc'),
    'sourceUrl': value('WOAS', '----:spotdl:WOAS', 'woas'),
    'duration': duration or positive_duration(getattr(audio.info, 'length', None)),
    'codec': codec,
    'trackNumber': number('trkn', 'TRCK', 'tracknumber'),
    'discNumber': number('disk', 'TPOS', 'discnumber'),
    'hasArtwork': bool(artwork),
    'artworkHashes': artwork
}))
