"""@spec spec://modules/franchises/FEAT-005-franchise-analytics#data"""
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest import TestCase
from unittest.mock import patch
import os
import tempfile


class ConcurrentAcquisition(TestCase):
    def test_shared_results_and_errors_are_released_for_retry(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, FRANCHISE_DATA_DIR=root):
            import research

        for fail in (False, True):
            shared = Event()
            def record(group, kind, started):
                if kind == "shared":
                    shared.set()

            def read(*args):
                self.assertTrue(shared.wait(3))
                if fail:
                    raise ValueError("unavailable")
                return "payload"

            with patch.object(research, "record_fetch", record), patch.object(
                research, "_read_source", side_effect=read
            ) as source, ThreadPoolExecutor(max_workers=2) as pool:
                results = [pool.submit(research.get, "/team", {"id": 42}) for _ in range(2)]
                for result in results:
                    if fail:
                        with self.assertRaisesRegex(ValueError, "unavailable"):
                            result.result(timeout=5)
                    else:
                        self.assertEqual(result.result(timeout=5), "payload")
                self.assertEqual(source.call_count, 1)
                self.assertFalse(research._inflight)
                source.side_effect = None
                source.return_value = "fresh"
                self.assertEqual(research.get("/team", {"id": 42}), "fresh")
                self.assertEqual(source.call_count, 2)
