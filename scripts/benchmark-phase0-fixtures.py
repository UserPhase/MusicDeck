"""Supplementary isolated Phase 0 metadata and audio fixture baselines.

This is not a MusicDeck HTTP/streaming benchmark: the metadata case measures the
advanced era rule's SQLite count and ordered page; audio measures FFmpeg decode
including process startup. No live library or credentials are opened.
"""
import argparse
import hashlib
import json
import math
import os
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path


def parent_rss_bytes():
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        class Counters(ctypes.Structure):
            _fields_ = [('cb',wintypes.DWORD),('faults',wintypes.DWORD)] + [(name,ctypes.c_size_t) for name in (
                'peak','working','quota_peak_paged','quota_paged','quota_peak_nonpaged','quota_nonpaged','pagefile','peak_pagefile')]
        data = Counters()
        data.cb = ctypes.sizeof(data)
        ctypes.windll.kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        info = ctypes.windll.psapi.GetProcessMemoryInfo
        info.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
        if info(ctypes.windll.kernel32.GetCurrentProcess(),ctypes.byref(data),data.cb):
            return data.working
    elif Path('/proc/self/statm').exists():
        return int(Path('/proc/self/statm').read_text().split()[1])*os.sysconf('SC_PAGE_SIZE')
    return None


def timings(run, samples):
    values = []
    cpu_start = time.process_time()
    for _ in range(samples):
        start = time.perf_counter()
        run()
        values.append((time.perf_counter()-start)*1000)
    values.sort()
    return {f'p{p}_ms': round(values[math.ceil(p/100*len(values))-1], 3) for p in (50, 95, 99)} | {
        'samples': samples, 'parent_cpu_ms': round((time.process_time()-cpu_start)*1000, 3), 'parent_rss_bytes': parent_rss_bytes()}


def catalog(size, samples):
    with tempfile.TemporaryDirectory(prefix='md-catalog-') as tmp:
        path = Path(tmp)/'metadata.sqlite'
        db = sqlite3.connect(path)
        db.executescript('''CREATE TABLE smart_playlist_tracks(id TEXT PRIMARY KEY, title TEXT NOT NULL,
          artist TEXT NOT NULL, album TEXT NOT NULL, genre TEXT, year INTEGER, original_year INTEGER,
          bpm REAL, revision TEXT NOT NULL) WITHOUT ROWID;
          CREATE INDEX smart_tracks_title ON smart_playlist_tracks(title COLLATE NOCASE,id);
          CREATE INDEX idx_smart_playlist_tracks_era ON smart_playlist_tracks(COALESCE(original_year, year),id);''')
        db.executemany('INSERT INTO smart_playlist_tracks VALUES(?,?,?,?,?,?,?,?,?)', (
            (f't{i}', f'Song {i%50000:05d}', f'Artist {i%10000}', f'Album {i//12}',
             ('Rock','Jazz','Pop','Ambient')[i%4], 1950+i%76, 1950+i%76 if i%7 else 1940+i%76,
             60+i%120, 'fixture') for i in range(size)))
        db.commit()
        db.close()
        db = sqlite3.connect(path)
        predicate = 'COALESCE(t.original_year,t.year) > ? AND COALESCE(t.original_year,t.year) < ?'
        count = 'SELECT COUNT(*) FROM smart_playlist_tracks t WHERE '+predicate
        page = 'SELECT t.id AS track_id FROM smart_playlist_tracks t WHERE '+predicate+' ORDER BY t.title COLLATE NOCASE ASC, t.id ASC LIMIT ? OFFSET ?'
        def query():
            return db.execute(count,(1979,1990)).fetchone()[0], db.execute(page,(1979,1990,50,0)).fetchall()
        start = time.perf_counter()
        expected = query()
        first = (time.perf_counter()-start)*1000
        def check():
            assert query() == expected
        data = timings(check, samples)
        print(json.dumps({'metadata_rows':size, 'matches':expected[0], 'page_rows':len(expected[1]),
            'reopened_first_ms':round(first,3),'db_bytes':path.stat().st_size, **data}), flush=True)
        db.close()


def audio(samples):
    with tempfile.TemporaryDirectory(prefix='md-audio-') as tmp:
        base = Path(tmp)
        def ffmpeg(*args, expected=True):
            result = subprocess.run(['ffmpeg','-nostdin','-hide_banner','-v','error','-xerror',*map(str,args)], capture_output=True)
            assert (result.returncode == 0) == expected, result.stderr.decode(errors='replace')
            return result.stdout
        wav = base/'standard.wav'
        high = base/'high.wav'
        flac = base/'high.flac'
        mp3 = base/'lossy.mp3'
        bad = base/'corrupt.flac'
        ffmpeg('-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=30','-ac','2','-c:a','pcm_s16le',wav)
        ffmpeg('-f','lavfi','-i','sine=frequency=440:sample_rate=96000:duration=60','-ac','2','-c:a','pcm_s24le',high)
        ffmpeg('-i',high,'-c:a','flac',flac)
        ffmpeg('-i',wav,'-c:a','libmp3lame','-b:a','320k',mp3)
        bad.write_bytes(b'Not a valid FLAC file')
        def pcm_hash(path):
            return hashlib.sha256(ffmpeg('-i',path,'-c:a','pcm_s24le','-f','s24le','-')).hexdigest()
        assert pcm_hash(high) == pcm_hash(flac), 'Lossless round trip changed PCM'
        print(json.dumps({'lossless_pcm_identical':True}), flush=True)
        for path in [wav, high, flac, mp3, bad]:
            result = timings(lambda: ffmpeg('-i',path,'-f','null','-',expected=path != bad), samples)
            print(json.dumps({'audio':path.name,'bytes':path.stat().st_size,'expected_decode_success':path != bad,**result}),flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--samples', type=int, default=20)
    parser.add_argument('--sizes', type=int, nargs='+', default=[0,100,10000,100000,1000000])
    args = parser.parse_args()
    for size in args.sizes:
        catalog(size,args.samples)
    audio(args.samples)
