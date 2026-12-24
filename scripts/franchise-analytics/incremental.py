"""League-round calculation, resumable checkpoints and bounded v3 assembly.

@spec spec://modules/franchises/FEAT-005-franchise-analytics#data
@spec spec://modules/franchises/FEAT-005-franchise-analytics#xfo
@spec spec://modules/franchises/FEAT-005-franchise-analytics#contracts
"""
import collections
import datetime as dt
import gzip
import hashlib
import json
import functools
import os
import zlib
import sqlite3
from contextlib import closing, contextmanager

import pandas as pd

from analyze import (LEAGUE_NAMES, avg, clean, features, round_metrics, stream,
                     validated_board_states)
from export_snapshot import (SQUAD_FIELDS, PURCHASE_FIELDS, add_xfo, calendar,
                             compact, write_snapshot)
from research_hypotheses import annotate
from round_cache import Cache, Features, digest, encode
from sources import franchise_squad_keys, read_squads, write_cache

XI_COLUMNS = ['franchise', 'manager', 'slug', 'round', 'team', 'h2h_id', 'name',
              'player_id', 'pos', 'is_cap', 'is_xi', 'is_buy', 'source', 'personal_only']
CURRENT = {'current_fo': 'predictedFp', 'current_alt': 'alternativePredictedFp',
           'current_ffo': 'foontasyPoints'}
HISTORY = ['minutes', 'xg', 'xa', 'goals', 'assists']


def prepare(root):
    with closing(Features(root)) as cache:
        features(cache)


def forecast_overlay():
    ids = {x['id']: x['league_id'] for x in stream('current')}
    current = {}
    for item in stream('current-players'):
        p = item['payload']
        current[(ids[item['snapshot_id']], str(p['playerId']))] = tuple(p.get(k) for k in CURRENT.values())
    return current


def projection(frame):
    # JSON null is restored to the column's original dtype before doing arithmetic.
    return pd.DataFrame(frame['rows'], columns=frame['columns']).astype(
        dict(zip(frame['columns'], frame['dtypes'], strict=True)))


@contextmanager
def read_stats(root, matches):
    if os.environ.get('FRANCHISE_INPUT_STORE') == '1':
        # The local mirror is indexed by match. Look up prior appearances only
        # on a miss, with bounded reuse across neighbouring rounds.
        path = (root / 'source/inputs.sqlite').as_uri() + '?mode=ro'
        with closing(sqlite3.connect(path, uri=True)) as db:
            @functools.lru_cache(maxsize=256)
            def match(mid):
                block = db.execute("SELECT checksum,data FROM inputs WHERE source='stats' AND scope=?",
                                   (str(mid),)).fetchone()
                if not block:
                    return {}
                checksum, data = block
                if digest(data) != checksum:
                    raise ValueError('Corrupt local match')
                rows = (json.loads(line) for line in zlib.decompress(data).splitlines())
                return {row['player_id']: row for row in rows}

            def lookup(needed):
                values = {}
                for mid, pid in sorted(needed):
                    row = match(mid).get(pid)
                    if row and (row['minutes'] or 0) > 0:
                        values[mid, pid] = {k: row.get(k) for k in HISTORY}
                return values

            try:
                yield lambda mid: list(match(mid).values()), lookup
            finally:
                match.cache_clear()
        return
    # Offline replay of pre-upgrade JSONL fixtures.

    by_match = collections.defaultdict(list)
    history = {}
    for item in stream('stats'):
        mid, pid = item['match_id'], item['player_id']
        if mid in matches:
            by_match[mid].append(item)
        if (item['minutes'] or 0) > 0:
            history[(mid, pid)] = tuple(item.get(k) for k in HISTORY)
    yield by_match.__getitem__, lambda needed: {k: dict(zip(HISTORY, history[k])) for k in needed if k in history}


def calculate(root, scope, names, frame, states, franchises, history, fixtures, rounds, roundids):
    """The full comparison population of a round must be present before calculating peer gaps."""
    if not names:
        return {'squads': [], 'purchases': [], 'examples': [], 'players': 0, 'decisions': 0}
    scores = {}

    def records():
        for squad in read_squads(root, names=names):
            if (squad['slug'], squad['round']) != scope:
                raise ValueError('Mismatched lineup scope')
            for player in squad['players']:
                if 'prev' not in player['class']:
                    scores[(*scope, str(squad['team']), str(player['id']))] = player.get('score')
            yield squad

    s, z, buy, errors = round_metrics(projection(frame), states, records())
    if errors or s.duplicated(['franchise', 'slug', 'round', 'team']).any():
        raise ValueError(f'Invalid or repeated lineup in {scope}')
    if (s.active.isna() & ~s.personal_only).any():
        raise ValueError(f'Missing board state in {scope}')
    if z.duplicated(['franchise', 'slug', 'round', 'team', 'h2h_id']).any():
        raise ValueError(f'Duplicate player in {scope}')
    if (pd.to_datetime(z.last_history_date) >= pd.to_datetime(z.cutoff) - pd.Timedelta(hours=3)).any():
        raise ValueError(f'Future history in {scope}')

    unique = buy.drop_duplicates(['slug', 'round', 'h2h_id'])
    needed = {(mid, int(r.player_id)) for r in unique.itertuples()
              if pd.notna(r.player_id) and isinstance(r.history_matches, list) for mid in r.history_matches}
    buy = annotate(buy, unique, history(needed))
    data = {'squads': clean(s.to_dict('records'))}
    eligible = franchise_squad_keys(data['squads'], franchises)
    stats, matches, xg = collections.defaultdict(list), {}, {}
    for match, team_stats, players in fixtures:
        mid = match['id']
        matches[mid] = match
        xg.update({(mid, tid): v for tid, v in team_stats})
        for row in players:
            stats[row['player_id']].append(row)
    _, examples = add_xfo(data, z[XI_COLUMNS], XI_COLUMNS, eligible, stats, xg, matches, rounds, roundids, scores)
    order = {}
    starters = collections.defaultdict(list)
    for row in z.itertuples():
        if row.is_xi:
            starters[(row.franchise, str(row.team))].append(int(row.player_id) if pd.notna(row.player_id) else None)
    packed, first = [], {}
    for i, row in enumerate(data['squads']):
        key = row['franchise'], str(row['team'])
        order[key] = i
        if row['xfo_known'] and (key[0], *scope, key[1]) in eligible:
            first.setdefault(key[0], i)
        packed.append([[row.get(k) for k in SQUAD_FIELDS], starters[key]])
    purchases = []
    for row in buy.reindex(columns=PURCHASE_FIELDS).itertuples(index=False, name=None):
        purchases.append([order[(row[0], str(row[4]))], clean(row)])
    return {'squads': packed, 'purchases': purchases,
            'examples': [[first[e['franchise']], e] for e in compact(examples, rounds)],
            'players': z.h2h_id.nunique(), 'decisions': len(z)}


class Merge:
    """Disk merge by original order, independent of which parts were rebuilt."""
    def __init__(self):
        self.db = sqlite3.connect('')  # Private temporary file, removed even on interrupted runs.
        self.db.execute('PRAGMA cache_size=-8192')
        self.db.execute('PRAGMA journal_mode=OFF')
        self.db.execute('CREATE TABLE result(kind TEXT, seq INT, local INT, body BLOB, PRIMARY KEY(kind,seq,local)) WITHOUT ROWID')
        self.counts = collections.Counter()
        self.active = collections.Counter()
        self.checks = collections.Counter()
        self.examples = []

    def close(self):
        self.db.close()

    def insert(self, part, index, lid, current):
        # A team can appear in both a franchise and the personal group. The raw
        # source order and membership order are separate, stable keys.
        positions = []
        prev = None
        offset = -1
        for row, xi in part['squads']:
            team = str(row[3])
            if team != prev:
                offset += 1
                prev = team
            positions.append(index[offset][0])
            values = [current.get((lid, str(pid)), (None, None, None)) for pid in xi if pid is not None]
            for j, field in enumerate(CURRENT):
                row[SQUAD_FIELDS.index(field)] = avg([v[j] for v in values])
            if row[SQUAD_FIELDS.index('active')]:
                self.active[str(row[0])] += 1
            if row[SQUAD_FIELDS.index('lineup_missing')]:
                self.checks['missing_lineups'] += 1
        if offset + 1 != len(index):
            raise ValueError('Source coverage mismatch')
        self.db.executemany('INSERT INTO result VALUES (?,?,?,?)',
                            (('s', positions[i], i, encode(r)) for i, (r, _) in enumerate(part['squads'])))
        self.db.executemany('INSERT INTO result VALUES (?,?,?,?)',
                            (('p', positions[i], j, encode(r)) for j, (i, r) in enumerate(part['purchases'])))
        self.examples.extend((positions[i], i, e) for i, e in part['examples'])
        self.counts.update(n_squads=len(positions), n_decisions=part['decisions'],
                           n_buys=len(part['purchases']), n_player_rounds=part['players'])

    def items(self, kind):
        for row, in self.db.execute('SELECT body FROM result WHERE kind=? ORDER BY seq,local', (kind,)):
            yield json.loads(row)


def acquisition(root):
    # The acquisition stage records requests actually used, excluding unrelated stale cache entries.
    path = root / 'source/acquisition.json'
    if path.exists():
        return json.loads(path.read_bytes())
    times, urls, size = [], set(), 0
    for p in (root / 'source/http').glob('*.json.gz'):
        v = json.loads(gzip.decompress(p.read_bytes()))
        times.append(v['fetchedAt'])
        urls.add(v['url'])
        size += p.stat().st_size
    return dict(zip(('from', 'to', 'cached_requests', 'unique_urls', 'http_bytes'),
                    (min(times), max(times), len(times), len(urls), size)))


def export(root, merge, franchises, freeze, rounds):
    if not merge.counts['n_squads']:
        raise ValueError('Empty season')
    checks = dict(unique_squads=merge.counts['n_squads'], all_xi_11=True,
                  missing_lineups=merge.checks['missing_lineups'],
                  active_squads_per_franchise={str(f['id']): merge.active[str(f['id'])] for f in franchises},
                  missing_active_state=0, duplicate_selections=0, future_history=0,
                  source_fnl_files=len(list((root / 'source/squads').glob('*fnl*'))),
                  freeze_verified=sum(x['board_verified'] for x in freeze['events']))
    fingerprint = hashlib.sha256()
    for name in ('squad-index.json', 'leagues.json', 'franchises.json', 'freezes.json', 'source/incremental.json'):
        with (root / name).open('rb') as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b''):
                fingerprint.update(chunk)
    checks.update(sourceFormat='rounds-v1', sourceFingerprint=fingerprint.hexdigest())
    meta = acquisition(root)
    snapshot = {
        'version': 3, 'season': '2026/2027', 'generated': dt.datetime.now(dt.timezone.utc).isoformat(),
        'acquisition': meta, 'personalHistory': True, 'xfoCaptainMultiplier': 1,
        'franchises': [{k: f[k] for k in ('id', 'name', 'kind') if k in f} for f in franchises],
        'leagues': LEAGUE_NAMES, 'rounds': list(rounds.values()),
        'columns': {'squads': SQUAD_FIELDS, 'purchases': PURCHASE_FIELDS},
        'squads': merge.items('s'), 'purchases': merge.items('p'),
        'freeze': {k: freeze[k] for k in ('events', 'basis')},
        'xfoExamples': [e for _, _, e in sorted(merge.examples, key=lambda x: x[:2])],
        'checks': checks,
    }
    size = write_snapshot(snapshot)
    write_cache(root / 'validation.json', encode({'counts': merge.counts, 'checks': checks, 'acquisition': meta}))
    print('FRANCHISE_SNAPSHOT', size, dict(merge.counts), flush=True)


def build(root):
    leagues, franchises, freeze = (json.loads((root / name).read_bytes())
                                  for name in ('leagues.json', 'franchises.json', 'freezes.json'))
    states = validated_board_states(freeze.pop('states'))
    state_groups = collections.defaultdict(dict)
    for k, v in states.items():
        state_groups[k[1:3]][k] = v
    virtual = sorted(f['id'] for f in franchises if f.get('kind') == 'virtual')
    lids = {l['slug']: l['league_id'] for l in leagues}
    matches = {r['id']: r for r in stream('matches')
               if r['season'] == '2026/2027' and r['finished'] and not r['cancelled']}
    rounds, roundids = calendar(leagues, matches)
    xg = collections.defaultdict(list)
    for r in stream('team-stats'):
        xg[r['match_id']].append((r['team_id'], r['xg']))
    current = forecast_overlay()
    reused = 0
    with (closing(Cache(root)) as cache, closing(Merge()) as merge,
          read_stats(root, set().union(*roundids.values())) as (by_match, history)):
        entries = cache.get('index', ('', 0), cache.version)
        if not entries or len(entries) != len(rounds) or {(e[0], e[1]) for e in entries} != set(rounds):
            raise ValueError('Incomplete round inventory')
        for slug, rn, signature, source, index in entries:
            scope = slug, rn
            local_states = state_groups[scope]
            fixtures = [(matches[m], sorted(xg[m]), by_match(m)) for m in sorted(roundids[scope])]
            key = digest(encode([cache.version, signature, source, virtual, rounds[scope],
                                 sorted(local_states.items()), fixtures]))
            part = cache.get('facts', scope, key)
            if part is None:
                frame = cache.get('features', scope, signature)
                if frame is None:
                    raise ValueError('Missing verified features')
                part = calculate(root, scope, [name for _, name in index], frame, local_states, franchises,
                                 history, fixtures, rounds, roundids)
                cache.put('facts', scope, key, part)
            else:
                reused += 1
            merge.insert(part, index, lids[slug], current)
        export(root, merge, franchises, freeze, rounds)
    print('FRANCHISE_ROUNDS', len(rounds) - reused, 'reused', reused, flush=True)
    return len(rounds) - reused
