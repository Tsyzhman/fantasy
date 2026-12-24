"""Read a consistent, projected PostgreSQL delta; keep the prior mirror on any failure.

@spec spec://modules/franchises/FEAT-005-franchise-analytics#data
"""
import hashlib
import itertools
import json
import os
import pathlib
import re
import sqlite3
import subprocess
import zlib
from contextlib import closing, contextmanager

from database import postgres_environment

SPORTS = "s.season='2026/2027' AND s.provider='SPORTS_RU'"
CURRENT = f"""SELECT DISTINCT ON (league_id) id FROM fantasy_player_pool_snapshots s
              WHERE {SPORTS} ORDER BY league_id,calculated_at DESC,id DESC"""

# Group, ordered row identity, revision, projection, source. The raw forecast
# breakdowns are deliberately excluded. Never restrict form to a single competition.
SOURCES = {
    'matches': ('m.id', 'm.id', 'm.xmin',
                'm.id,league_id,season,round,home_team_id,away_team_id,finished,cancelled,match_date',
                "matches m WHERE m.season='2026/2027' AND m.finished AND NOT m.cancelled"),
    'stats': ('p.match_id', 'p.player_id', 'p.xmin,m.xmin',
              'p.match_id,p.player_id,p.team_id,p.opponent_team_id,p.minutes,p.xg,p.xa,p.goals,p.assists,'
              'p.recoveries,p.yellow_cards,p.red_cards,p.shots,p.key_passes,p.saves,m.match_date,m.league_id,m.season',
              'match_player_stats p JOIN matches m ON m.id=p.match_id WHERE m.finished AND NOT m.cancelled'),
    'points': ('p.match_id', 'p.player_id', 'p.xmin', 'p.match_id,p.player_id,p.ruleset_id,p.points',
               'fantasy_points p WHERE p.ruleset_id=1'),
    'team-stats': ('t.match_id', 't.team_id', 't.xmin,m.xmin', 't.match_id,t.team_id,t.xg',
                   "match_team_stats t JOIN matches m ON m.id=t.match_id WHERE m.season='2026/2027' AND m.finished AND NOT m.cancelled"),
    'price-mapping': ('s.league_id', 's.id', 's.xmin', 's.league_id,s.provider_player_id,s.player_id',
                      f'fantasy_player_prices s WHERE {SPORTS} AND s.player_id IS NOT NULL'),
    'planning': ('s.id', 's.id', 's.xmin', 's.league_id,s.round_key,s.first_kickoff_at,s.captured_at,s.players_count,s.players',
                 f"squad_planning_snapshots s WHERE {SPORTS} AND s.status='READY'"),
    'foontasy': ("concat(s.league_id,':',s.round_number)", 's.id', 's.xmin',
                 's.league_id,s.round_number,s.source_player_id,s.player_id,s.foontasy_points,s.captured_at,s.source_round_number,s.position',
                 "foontasy_forecast_samples s WHERE s.season='2026/2027' AND s.source_variant='sports' AND s.player_id IS NOT NULL"),
    'current': ('s.id', 's.id', 's.xmin', 's.id,s.league_id,s.calculated_at,s.revision,s.players_count',
                f'fantasy_player_pool_snapshots s WHERE s.id IN ({CURRENT})'),
    'current-players': ('p.snapshot_id', 'p.id', 'p.xmin', 'p.snapshot_id,p.player_id,p.payload',
                        f'fantasy_player_pool_snapshot_players p WHERE p.snapshot_id IN ({CURRENT})'),
}


@contextmanager
def postgres():
    env = os.environ.copy()
    if env.get('DATABASE_URL') and not env.get('FRANCHISE_SSH'):
        command = ['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1']
        env = postgres_environment(env)
    else:
        command = ['ssh', '-T', '-o', 'BatchMode=yes', env.get('FRANCHISE_SSH', 'deploy'),
                   'docker exec -i fantasy-scout-postgres psql -XAtq -v ON_ERROR_STOP=1 -U fantasy_app -d fantasy_scout']
    with subprocess.Popen(command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as process:
        def query(sql):
            batch = 4 if 's.players_count,s.players' in sql else 512
            process.stdin.write((f"\\set FETCH_COUNT {batch}\n" + sql + ";\n\\echo END_FRANCHISE_RESULT\n").encode())
            process.stdin.flush()
            for line in process.stdout:
                if line.rstrip() == b'END_FRANCHISE_RESULT':
                    return
                yield line.rstrip(b'\r\n')
            raise RuntimeError('Franchise source query failed; mirror not committed')
        try:
            list(query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='120s'; "
                       "SET LOCAL lock_timeout='3s'; SET LOCAL work_mem='8MB'; SET LOCAL max_parallel_workers_per_gather=0"))
            yield query
            list(query('COMMIT'))
            process.stdin.close()
            if process.wait(timeout=15):
                raise RuntimeError('Source transaction exited unsuccessfully')
        finally:
            if process.poll() is None:
                process.kill()


def rows(root, name):
    with closing(sqlite3.connect((root / 'source/inputs.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
        for checksum, data in db.execute('SELECT checksum,data FROM inputs WHERE source=? ORDER BY scope', (name,)):
            if hashlib.sha256(data).hexdigest() != checksum:
                raise ValueError(f'Corrupt local input: {name}')
            for line in zlib.decompress(data).splitlines():
                yield json.loads(line)


def update(db, query, name, spec):
    group, identity, version, fields, source = spec
    # Compare complete key sets in one snapshot. xmin covers even corrections
    # which retain the business timestamp. Include the joined match's revision.
    marker_sql = f"""SELECT ({group})::text, count(*),
        md5(string_agg(concat_ws('/',{identity},{version}),',' ORDER BY {identity}))
        FROM {source} GROUP BY 1"""
    markers = {}
    for line in query(marker_sql):
        k, n, sig = line.decode().split('|')
        if not re.fullmatch(r'[A-Za-z0-9_:-]{1,160}', k) or k in markers:
            raise ValueError('Invalid or duplicate source scope')
        markers[k] = (int(n), sig)
    changed = set(markers)
    for k, sig, checksum, data in db.execute('SELECT scope,signature,checksum,data FROM inputs WHERE source=?', (name,)):
        if k not in markers:
            db.execute('DELETE FROM inputs WHERE source=? AND scope=?', (name, k))
        elif sig == markers[k][1] and hashlib.sha256(data).hexdigest() == checksum:
            changed.remove(k)
    total = 0
    if changed:
        where = ''
        if len(changed) != len(markers):
            # All keys were allowlisted above. SQL expressions come only from SOURCES.
            where = f" AND ({group})::text IN (" + ','.join("'" + k + "'" for k in sorted(changed)) + ')'
        sql = f"""SELECT src.scope, row_to_json(projected) FROM
               (SELECT ({group})::text AS scope, {identity} AS ordinal, {fields}
                FROM {source}{where}) src
               CROSS JOIN LATERAL (SELECT {','.join('src.'+f.split('.')[-1] for f in fields.split(','))}) projected
               ORDER BY src.scope, src.ordinal"""
        data = (line.split(b'|', 1) for line in query(sql))
        for raw_key, block in itertools.groupby(data, lambda pair: pair[0]):
            k = raw_key.decode()
            changed.remove(k)
            expected, signature = markers[k]
            parts = [line for _, line in block]
            if len(parts) != expected:
                raise ValueError('Incomplete franchise source export')
            blob = zlib.compress(b'\n'.join(parts), 2)
            db.execute('INSERT OR REPLACE INTO inputs VALUES(?,?,?,?,?)',
                       (name, k, signature, hashlib.sha256(blob).hexdigest(), blob))
            total += expected
        if changed:
            raise ValueError('Missing source scopes')
    return total


def refresh(root):
    version = hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest()
    with closing(sqlite3.connect(root / 'source/inputs.sqlite')) as db, db, postgres() as query:
        db.execute('PRAGMA cache_size=-8192')
        db.execute('CREATE TABLE IF NOT EXISTS meta(version TEXT)')
        db.execute('''CREATE TABLE IF NOT EXISTS inputs(source TEXT,scope TEXT,signature TEXT,
                      checksum TEXT,data BLOB,PRIMARY KEY(source,scope))''')
        if db.execute('SELECT version FROM meta').fetchone() != (version,):
            db.execute('DELETE FROM inputs')
            db.execute('DELETE FROM meta')
            db.execute('INSERT INTO meta VALUES(?)', (version,))
        for name, spec in SOURCES.items():
            n = update(db, query, name, spec)
            print('FRANCHISE_DELTA', name, n, flush=True)
