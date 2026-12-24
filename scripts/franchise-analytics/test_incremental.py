"""Differential checks against the season implementation on the same fixtures.

@spec spec://modules/franchises/FEAT-005-franchise-analytics#data
@spec spec://modules/franchises/FEAT-005-franchise-analytics#time
@spec spec://modules/franchises/FEAT-005-franchise-analytics#contracts
"""
import contextlib
import gzip
import io
import json
import os
import pathlib
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import analyze
import delta
import enrich
import export_snapshot
import freezes
import incremental
import research
import research_hypotheses
from fixtures.collector_fixture import create


class IncrementalTest(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = pathlib.Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        stack.enter_context(patch.dict(os.environ, FRANCHISE_INPUT_STORE='0'))
        for module in [research, analyze, enrich, research_hypotheses, export_snapshot]:
            stack.enter_context(patch.object(module, 'ROOT', self.root))
        create(self.root)

    def snapshot(self):
        s = json.loads(gzip.decompress((self.root / 'snapshot.json.gz').read_bytes()))
        del s['generated']
        s['checks'].pop('sourceFingerprint')
        s['checks'].pop('sourceFormat', None)
        return s

    def change(self, name, mutate):
        path = self.root / 'source' / (name + '.jsonl.gz')
        with gzip.open(path) as f:
            data = [json.loads(line) for line in f]
        mutate(data)
        with gzip.open(path, 'wt', encoding='utf8') as f:
            for row in data:
                f.write(json.dumps(row) + '\n')

    def legacy(self):
        analyze.features()
        analyze.aggregate()
        enrich.main()
        research_hypotheses.main()
        export_snapshot.main()
        return self.snapshot()

    def update(self, expected):
        incremental.prepare(self.root)
        self.assertEqual(incremental.build(self.root), expected)
        return self.snapshot()

    def test_season_equivalence_and_one_changed_team(self):
        reference = self.legacy()
        self.assertEqual(self.update(8), reference)
        with patch.object(incremental, 'calculate', side_effect=AssertionError('unexpected recalculation')):
            self.assertEqual(self.update(0), reference)
        path = self.root / 'source/squads/epl_2026-100-2.json'
        row = json.loads(path.read_bytes())
        row['players'][0]['class'].remove('is_captain')
        row['players'][2]['class'].append('is_captain')
        path.write_text(json.dumps(row), encoding='utf8')
        changed = self.update(1)
        self.assertNotEqual(changed['squads'], reference['squads'])
        self.assertEqual(changed, self.legacy())

    def test_corrected_history_includes_later_form_and_earlier_followup(self):
        self.update(8)
        def fix(rows):
            next(r for r in rows if r['match_id'] == 3 and r['player_id'] == 9)['points'] = 53
        self.change('points', fix)
        # Match 3 affects follow-up for rounds 1..3 and form for round 4.
        self.assertEqual(self.update(4), self.legacy())

    def test_current_projections_do_not_invalidate_history(self):
        old = self.update(8)
        self.change('current-players', lambda items: [r['payload'].update(predictedFp=73) for r in items])
        new = self.update(0)
        self.assertNotEqual(new['squads'], old['squads'])
        self.assertEqual(new, self.legacy())

    def test_retry_after_interruption_and_corruption(self):
        reference = self.legacy()
        old = (self.root / 'snapshot.json.gz').read_bytes()
        original = incremental.calculate
        count = 0

        def fail(*args):
            nonlocal count
            count += 1
            if count == 4:
                raise RuntimeError('interrupted')
            return original(*args)

        with patch.object(incremental, 'calculate', fail), self.assertRaisesRegex(RuntimeError, 'interrupted'):
            self.update(8)
        self.assertEqual((self.root / 'snapshot.json.gz').read_bytes(), old)
        self.assertEqual(self.update(5), reference)
        with contextlib.closing(sqlite3.connect(self.root / 'source/rounds.sqlite')) as db, db:
            db.execute("UPDATE parts SET data=x'00' WHERE stage='facts' AND slug='rfpl_2026' AND rn=3")
        self.assertEqual(self.update(1), reference)

    def test_settled_blank_is_rechecked_without_dirtying_whole_round(self):
        original = self.update(8)
        path = self.root / 'source/squads/epl_2026-307-3.json'
        row = json.loads(path.read_bytes())
        self.assertTrue(row['lineup_missing'])
        row.update(fetched_at='2026-12-24T06:10:00Z')
        path.write_text(json.dumps(row), encoding='utf8')
        self.assertEqual(self.update(0), original)

    def test_absent_player_on_existing_board_still_blocks_publication(self):
        self.update(8)
        prior = (self.root / 'snapshot.json.gz').read_bytes()
        path = self.root / 'freezes.json'
        freeze = json.loads(path.read_bytes())
        freeze['states'].pop(0)
        path.write_text(json.dumps(freeze), encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'Missing board state'):
            self.update(1)
        self.assertEqual((self.root / 'snapshot.json.gz').read_bytes(), prior)

    def test_bad_lineup_aborts_before_publication(self):
        self.update(8)
        old = (self.root / 'snapshot.json.gz').read_bytes()
        path = self.root / 'source/squads/epl_2026-100-2.json'
        row = json.loads(path.read_bytes())
        row['players'].pop()
        path.write_text(json.dumps(row), encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'Invalid or repeated lineup'):
            self.update(1)
        self.assertEqual((self.root / 'snapshot.json.gz').read_bytes(), old)


class StageTest(unittest.TestCase):
    def test_only_complete_previous_stage_can_end_franchise_participation(self):
        # The second stage restarts its local numbering. Its football round
        # has already been resolved independently from the H2H fixture.
        html = research.soup('<table><tr><td title="Этап 1, тур 1"></td>'
                             '<td title="Этап 2, тур 1"></td></tr><tr>'
                             '<td class="match"></td><td class="match"></td></tr></table>')
        headers, rows = html.select('td[title]'), html.select('tr')[1:]
        resolved = [(('league', 5), 1), (('league', 6), 1)]
        longer = freezes.resolved_schedule('league', headers, rows, resolved)
        self.assertEqual(longer, ((1, 1, 5), (2, 1, 6)))
        self.assertIsNone(freezes.resolved_schedule('league', headers, rows, resolved[:1]))
        self.assertIsNone(freezes.resolved_schedule('league', headers, rows, [resolved[0], (('league', 6), 0)]))
        competition = ('league', 11, 'cup')
        schedules = {competition: {1: [longer[:1]], 2: [longer], 3: [longer], 4: [None]}}
        absent = freezes.personal_rounds(schedules, [])
        self.assertEqual(absent, {(1, 'league', 6)})
        source = {'slug': 'league', 'memberships': [{'franchise': f, 'personal_only': False} for f in (1, 2)]}
        self.assertEqual([x['personal_only'] for x in research.round_memberships(source, 6, absent)], [True, False])
        self.assertEqual([x['personal_only'] for x in research.round_memberships(source, 5, absent)], [False, False])
        # A partial roster, a lone source or an unmatched regular round must
        # still fail validation, even if a different league has stage 2.
        self.assertFalse(freezes.personal_rounds(schedules, [{'franchise': 1, 'slug': 'league', 'round': 6}]))
        del schedules[competition][3]
        self.assertFalse(freezes.personal_rounds(schedules, []))
        regular = ((1, 1, 5), (1, 2, 6))
        schedules[competition].update({2: [regular], 3: [regular]})
        self.assertFalse(freezes.personal_rounds(schedules, []))


class BoardCacheTest(unittest.TestCase):
    def test_only_unchanged_verified_closed_duels_survive(self):
        meta = [{'slug': 'league', 'rounds': [{'round': 1, 'matches': [{'finished': True}]}]}]
        calls = []
        def check(event, rows):
            calls.append(event['source'])
            rows[0]['board'] = 6
            return dict(event, board_verified=event['source'] != 'pending', valid=True)

        def run(score):
            events = [dict(source=k, slug='league', round=1, franchise=1, finished=True)
                      for k in ('a', 'b', 'pending')]
            states = [dict(e, board=5, score=score if e['source'] == 'a' else 12) for e in events]
            freezes.verify_boards(root, meta, states, events, check)
            self.assertTrue(all(x['board'] == 6 for x in states))

        with tempfile.TemporaryDirectory() as name, patch.object(freezes, 'settled', return_value=True):
            root = pathlib.Path(name)
            (root / 'source').mkdir()
            run(8)
            self.assertCountEqual(calls, ['a', 'b', 'pending'])
            calls.clear()
            run(8)
            self.assertEqual(calls, ['pending'])
            calls.clear()
            run(9)
            self.assertCountEqual(calls, ['pending', 'a'])


class DeltaTest(unittest.TestCase):
    def test_reuse_deletion_and_interrupted_fetch(self):
        with contextlib.closing(sqlite3.connect(':memory:')) as db:
            db.execute('CREATE TABLE inputs(source,scope,signature,checksum,data,PRIMARY KEY(source,scope))')
            def query(sql):
                return markers if 'GROUP BY 1' in sql else values
            markers = [b'1|1|a', b'2|1|b']
            values = [b'1|{"x":1}', b'2|{"x":2}']
            args = db, query, 'stats', delta.SOURCES['stats']
            with db:
                self.assertEqual(delta.update(*args), 2)
            values = []
            self.assertEqual(delta.update(*args), 0)
            markers = [b'2|1|c']
            with self.assertRaisesRegex(ValueError, 'Missing source scopes'), db:
                delta.update(*args)
            self.assertEqual(db.execute('SELECT count(*) FROM inputs').fetchone()[0], 2)
            values = [b'2|{"x":3}']
            with db:
                self.assertEqual(delta.update(*args), 1)
            self.assertEqual(db.execute('SELECT scope,signature FROM inputs').fetchall(), [('2', 'c')])
