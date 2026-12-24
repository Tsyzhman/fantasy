"""Checked, replaceable, season-local work products. Never load executable pickles.

@spec spec://modules/franchises/FEAT-005-franchise-analytics#data
@spec spec://modules/franchises/FEAT-005-franchise-analytics#time
"""
import bisect
import collections
import datetime as dt
import hashlib
import json
import pathlib
import sys
import sqlite3
import zlib

from sources import memberships, read_squads, write_cache


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(value).hexdigest()


def revision():
    import numpy
    import pandas
    files = ('round_cache', 'incremental', 'analyze', 'research_hypotheses',
             'forecast_sources', 'export_snapshot', 'sources', 'xfo', 'delta')
    h = hashlib.sha256(encode(['2026/2027', sys.platform, tuple(sys.version_info[:3]), pandas.__version__, numpy.__version__]))
    for name in files:
        h.update(pathlib.Path(__file__).with_name(name + '.py').read_bytes())
    return h.hexdigest()


class Cache:
    def __init__(self, root):
        self.root = root
        self.db = sqlite3.connect(root / 'source/rounds.sqlite')
        self.db.execute('PRAGMA cache_size=-8192')
        self.db.execute('''CREATE TABLE IF NOT EXISTS parts(
            stage TEXT, slug TEXT, rn INTEGER, signature TEXT NOT NULL,
            digest TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(stage, slug, rn))''')
        self.version = revision()

    def close(self):
        self.db.close()

    def get(self, stage, scope, signature=None):
        row = self.db.execute('SELECT signature, digest, data FROM parts WHERE stage=? AND slug=? AND rn=?',
                              (stage, *scope)).fetchone()
        if row and (signature is None or row[0] == signature) and digest(row[2]) == row[1]:
            return json.loads(zlib.decompress(row[2]))
        return None

    def put(self, stage, scope, signature, value):
        # A committed part can survive a SIGTERM. It is never a published report.
        blob = zlib.compress(encode(value), 2)
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO parts VALUES (?,?,?,?,?,?)',
                            (stage, *scope, signature, digest(blob), blob))

    def prune(self, scopes):
        with self.db:
            for slug, rn in self.db.execute("SELECT DISTINCT slug,rn FROM parts WHERE stage!='index'").fetchall():
                if (slug, rn) not in scopes:
                    self.db.execute('DELETE FROM parts WHERE slug=? AND rn=?', (slug, rn))


class Features(Cache):
    """Reuse only when the exact pre-kickoff history and retrospective windows match."""
    def inventory(self):
        self.index = collections.defaultdict(list)
        self.sources = collections.defaultdict(hashlib.sha256)
        self.file_hashes = {}
        names = json.loads((self.root / 'squad-index.json').read_bytes())
        if len(set(names)) != len(names):
            raise ValueError('Duplicate source file')
        def checksum(filename, raw):
            self.file_hashes[filename] = digest(raw)

        records = read_squads(self.root, False, names, on_read=checksum)
        for ordinal, (name, record) in enumerate(zip(names, records, strict=True)):
            scope = record['slug'], record['round']
            expected = f"{scope[0]}-{record['team']}-{scope[1]}.json"
            if name != expected:
                raise ValueError('Source file identity mismatch')
            # A retry of the same blank page must not dirty an otherwise unchanged round.
            semantic = [record[k] for k in ('slug', 'team', 'round', 'url', 'players')]
            semantic.extend((memberships(record), record.get('lineup_missing', False)))
            token = digest(encode(semantic))
            self.sources[scope].update(token.encode())
            self.index[scope].append([ordinal, name])
            yield record

    def begin(self, leagues, sports, mapping, hist, dates, snaps, pools):
        self.sports, self.mapping = sports, mapping
        self.hist, self.dates, self.snaps, self.pools = hist, dates, snaps, pools
        self.scopes = {(l['slug'], r['round']) for l in leagues for r in l['rounds']}
        if set(self.index) - self.scopes or not self.scopes:
            raise ValueError('Invalid source scope')
        self.entries = []
        self.reused = 0

    def reuse(self, league, rd, cutoff):
        slug, lid, rn = league['slug'], league['league_id'], rd['round']
        scope = slug, rn
        raw = (self.root / 'source' / f'players-{slug}-{rn}.json').read_bytes()
        h = hashlib.sha256(encode([self.version, scope, lid, cutoff.isoformat(), rd.get('index'),
                                   rd.get('tour'), digest(raw), self.snaps.get((lid, cutoff)),
                                   self.pools.get((lid, rn))]))
        # A correction in any competition can affect a player's last ten appearances.
        # Only the first three subsequent matches within 35 days affect follow-up.
        for player in json.loads(raw):
            sid = self.sports.get((slug, player['id']))
            pid = self.mapping.get((lid, sid), {}).get('player_id')
            h.update(encode([player['id'], sid, pid]))
            if not pid:
                continue
            dates = self.dates.get(pid, [])
            history = self.hist.get(pid, [])
            end = bisect.bisect_left(dates, cutoff - dt.timedelta(hours=3))
            start = bisect.bisect_left(dates, cutoff)
            stop = min(start + 3, bisect.bisect_right(dates, cutoff + dt.timedelta(days=35)))
            window = history[max(0, end - 10):end] + history[start:stop]
            h.update(encode([end, [dict(item, date=item['date'].isoformat()) for item in window]]))
        self.signature = h.hexdigest()
        self.entries.append([slug, rn, self.signature, self.sources[scope].hexdigest(), self.index[scope]])
        if self.get('features', scope, self.signature) is None:
            return False
        self.reused += 1
        return True

    def store(self, league, rd, frame):
        from analyze import clean
        data = {'columns': list(frame), 'dtypes': [str(d) for d in frame.dtypes],
                'rows': [clean(row) for row in frame.itertuples(index=False, name=None)]}
        self.put('features', (league['slug'], rd['round']), self.signature, data)

    def finish(self):
        pools = {}
        for slug, rn in sorted(self.scopes):
            name = f'players-{slug}-{rn}.json'
            pools[name] = digest((self.root / 'source' / name).read_bytes())
        write_cache(self.root / 'source/incremental.json', encode({'squads': self.file_hashes, 'pools': pools}))
        self.put('index', ('', 0), self.version, self.entries)
        self.prune(self.scopes)
        print('FRANCHISE_FEATURES', len(self.entries) - self.reused, 'reused', self.reused, flush=True)
