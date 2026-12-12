"""@spec spec://common/INFRA-006-continuous-deployment#recovery"""
import fcntl
import importlib.util
import os
from pathlib import Path
import tempfile
import time
import unittest

spec = importlib.util.spec_from_file_location('cleanup', Path(__file__).with_name('clean-production-temp.py'))
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)
RELEASE = '20261204T121138Z-v0.4.16-94f8f76'


class CleanupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.releases = self.root / 'releases'
        self.releases.mkdir()
        self.lock = self.root / 'promotion.lock'
        self.files = [self.root / f'fantasy-scout-{kind}-{RELEASE}.tar.gz' for kind in ('images', 'release')]
        for p in self.files:
            p.write_bytes(b'old')
        self.future = max(time.time(), 1800000000) + cleanup.MAX_AGE + 30

    def clean(self, apply=True, now=None):
        return cleanup.clean(self.root, self.releases, self.lock, apply=apply, now=now or self.future)

    def test_preview_then_apply_is_repeatable_and_preserves_unrelated_files(self):
        others = [self.root / name for name in ['pgsql_tmp123.0', 'foo.tar.gz', 'backup.dump',
                  'fantasy-franchises.lock', self.files[0].name + '.partial']]
        for p in others:
            p.touch()
        self.assertEqual(self.clean(False)['eligibleBytes'], 6)
        self.assertTrue(all(p.exists() for p in self.files))
        self.assertEqual(self.clean()['removedBytes'], 6)
        self.assertEqual(self.clean()['removed'], 0)
        self.assertTrue(all(p.exists() for p in others))

    def test_recent_and_rollback_archives_survive(self):
        self.assertEqual(self.clean(now=time.time())['removed'], 0)
        (self.releases / RELEASE).mkdir()
        self.assertEqual(self.clean()['eligible'], 0)

    def test_no_follow_and_no_hardlinks(self):
        self.files[0].unlink()
        self.files[0].symlink_to(self.files[1])
        os.link(self.files[1], self.root / 'copy')
        self.assertEqual(self.clean()['eligible'], 0)

    def test_busy_promotion_or_file_is_skipped(self):
        with self.lock.open('wb') as gate:
            fcntl.flock(gate, fcntl.LOCK_EX)
            self.assertTrue(self.clean()['busy'])
        with self.files[0].open('rb') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertEqual(self.clean()['removed'], 1)
            self.assertTrue(self.files[0].exists())


if __name__ == '__main__':
    unittest.main()
