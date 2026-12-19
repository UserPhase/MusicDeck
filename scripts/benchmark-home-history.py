"""Isolated before/after benchmark of the Jump Back In history SQL.

Run from the repository root: python scripts/benchmark-home-history.py
No application database, network, or audio files are opened. The query is read
from PlaylistService so the experiment cannot silently diverge from production.
"""
import argparse
import json
import math
import os
import re
import sqlite3
import statistics
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / 'server-rust/src/playlists/service.rs').read_text(encoding='utf-8')
QUERY = re.search(r'pub async fn list_recently_played\(.*?sqlx::query\(\s*r"(.*?)",', SOURCE, re.S)[1]
INDEX = '''CREATE INDEX listening_activity_playlist_history_idx
 ON listening_events(user_id, created_at DESC, context_playlist_id, track_id, taste_recording_key)
 WHERE counted = 1 AND taste_excluded = 0 AND context_playlist_id IS NOT NULL'''
SCHEMA = '''
CREATE TABLE listening_events(id TEXT PRIMARY KEY, user_id TEXT, track_id TEXT, created_at TEXT,
 counted INTEGER, taste_excluded INTEGER, context_playlist_id TEXT, taste_recording_key TEXT);
CREATE INDEX listening_events_user_created_idx ON listening_events(user_id, created_at DESC);
CREATE INDEX listening_events_user_track_idx ON listening_events(user_id, track_id, created_at DESC);
CREATE INDEX listening_activity_history_idx ON listening_events(user_id, created_at DESC, id DESC) WHERE counted = 1;
CREATE TABLE taste_settings(user_id TEXT PRIMARY KEY, reset_before TEXT);
CREATE TABLE taste_track_exclusions(user_id TEXT, track_id TEXT, recording_key TEXT, PRIMARY KEY(user_id,track_id));
CREATE INDEX taste_track_recording ON taste_track_exclusions(user_id, recording_key);
CREATE VIEW taste_listening_events AS SELECT e.* FROM listening_events e LEFT JOIN taste_settings s ON s.user_id=e.user_id
 WHERE e.taste_excluded=0 AND e.created_at>COALESCE(s.reset_before,'0000') AND NOT EXISTS (
 SELECT 1 FROM taste_track_exclusions x WHERE x.user_id=e.user_id AND (x.track_id=e.track_id OR x.recording_key=e.taste_recording_key));
CREATE TABLE playlists(id TEXT PRIMARY KEY, name TEXT, owner_user_id TEXT, sharing_mode TEXT, deleted_at TEXT);
CREATE TABLE playlist_permissions(playlist_id TEXT, user_id TEXT, role TEXT, PRIMARY KEY(playlist_id,user_id));
CREATE TABLE playlist_artwork(playlist_id TEXT PRIMARY KEY, updated_at TEXT);
CREATE TABLE smart_playlists(id TEXT PRIMARY KEY, user_id TEXT, name TEXT);
CREATE TABLE playlist_items(id TEXT PRIMARY KEY, playlist_id TEXT, position INTEGER, library_track_id TEXT, connection_id TEXT, provider_track_id TEXT);
CREATE INDEX playlist_items_order ON playlist_items(playlist_id,position,id);
'''
PARAMS = ('u0', '2026-11-01', 4, 'u0', 'u0')


def percentile(samples, p):
    return round(sorted(samples)[math.ceil(len(samples)*p)-1], 3)


def rss_bytes():
    # Current working set of the benchmark/SQLite process, not peak memory or
    # total RAM across MusicDeck, browser, and providers.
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


def measure(db, count):
    start = time.perf_counter()
    expected = db.execute(QUERY, PARAMS).fetchall()
    first = (time.perf_counter()-start)*1000
    samples = []
    cpu = time.process_time()
    for _ in range(count):
        start = time.perf_counter()
        assert db.execute(QUERY, PARAMS).fetchall() == expected
        samples.append((time.perf_counter()-start)*1000)
    return expected, {'first_ms': round(first, 3), 'p50_ms': round(statistics.median(samples), 3),
        'p95_ms': percentile(samples, .95), 'p99_ms': percentile(samples, .99),
        'cpu_ms': round((time.process_time()-cpu)*1000, 3), 'rss_bytes': rss_bytes(), 'samples': count,
        'rows': len(expected), 'query_plan': [row[3] for row in db.execute('EXPLAIN QUERY PLAN '+QUERY, PARAMS)]}


def run(size, count):
    with tempfile.TemporaryDirectory(prefix='musicdeck-history-bench-') as tmp:
        path = Path(tmp)/'fixture.sqlite'
        db = sqlite3.connect(path)
        db.executescript(SCHEMA)
        db.executemany('INSERT INTO playlists VALUES(?,?,?,?,NULL)', ((f'p{i}', f'Playlist {i}', 'u0', 'private') for i in range(80)))
        db.executemany('INSERT INTO playlist_items VALUES(?,?,?,?,?,?)', ((f'i{i}', f'p{i//4}', i%4, f't{i}', 'c', f't{i}') for i in range(320)))
        db.execute("INSERT INTO taste_settings VALUES('u0','2026-11-10')")
        db.execute("INSERT INTO taste_track_exclusions VALUES('u0','t123','r13')")
        # Four accounts, varied dates, 20% playlist-origin events, repeated
        # recording identities and a mixture of counted/private events.
        db.executemany('INSERT INTO listening_events VALUES(?,?,?,?,?,?,?,?)',
            ((f'e{i}', f'u{i%4}', f't{i%20000}', f'2026-11-{1+(i//4)%30:02d}T{(i//120)%24:02d}:00:00Z',
              int(i%7!=0), int(i%11==0), f'p{(i//20)%80}' if i%5==0 else None, f'r{i%15000}') for i in range(size)))
        db.commit()
        db.execute('ANALYZE')
        db.close()
        db = sqlite3.connect(path)
        before_size = path.stat().st_size
        expected, before = measure(db, count)
        start = time.perf_counter()
        db.execute(INDEX)
        db.execute('ANALYZE')
        db.commit()
        build_ms = (time.perf_counter()-start)*1000
        db.close()
        db = sqlite3.connect(path)
        actual, after = measure(db, count)
        assert actual == expected, 'Index changed the ordered result'
        result = {'history_rows': size, 'before': before, 'after': after,
                  'index_and_analyze_ms': round(build_ms, 3), 'extra_db_bytes': path.stat().st_size-before_size,
                  'ordered_results_identical': True}
        db.close()
        return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sizes', type=int, nargs='+', default=[0, 100, 10000, 100000, 1000000])
    parser.add_argument('--samples', type=int, default=100)
    args = parser.parse_args()
    print(json.dumps({'sqlite_version': sqlite3.sqlite_version, 'scope': 'history SQL only; reopened connections, not cleared OS caches'}), flush=True)
    for size in args.sizes:
        print(json.dumps(run(size, args.samples)), flush=True)
