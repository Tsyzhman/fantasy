"""@spec spec://common/INFRA-006-continuous-deployment#heavy-jobs"""
import importlib.util
import os
import pathlib
import tempfile
import shutil
import subprocess
import sys
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('franchises_job', pathlib.Path(__file__).resolve().parents[2] / 'ops/franchises-job.py')
job = importlib.util.module_from_spec(spec)
spec.loader.exec_module(job)


def worker():
    return {'Image': 'sha256:immutable', 'Config': {'Env': ['DATABASE_URL=private', 'NODE_OPTIONS=--max-old-space-size=2048', 'FRANCHISE_RESUME_AFTER=old']},
            'Mounts': [{'Destination': job.SOURCE_ROOT, 'Type': 'volume', 'Name': 'sources', 'RW': True}],
            'NetworkSettings': {'Networks': {'database': {}}}}


class JobRuntimeTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "linux" and shutil.which("systemd-analyze"), "Linux service manager")
    def test_scheduled_oneshot_loads(self):
        unit = pathlib.Path(job.__file__).with_name('fantasy-franchises.service')
        self.assertIn('franchises-sync.sh --scheduled', unit.read_text())
        subprocess.run(['systemd-analyze', 'verify', '--man=no', str(unit)], check=True)

    @unittest.skipUnless(sys.platform == "linux", "Linux scheduled wrapper")
    def test_scheduler_releases_lock_and_retries_only_temporary_failure(self):
        script = pathlib.Path(job.__file__).with_name('franchises-sync.sh')
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            wrapper = root / script.name
            wrapper.write_text(script.read_text().replace('/home/deploy/.cache', temp))
            for name, body in [('python3', 'echo run >> trace\nexit "$CODE"'),
                               ('sleep', 'flock -n fantasy-franchises.lock true || exit 91\necho "$1" >> trace')]:
                path = root / name
                path.write_text('#!/bin/sh\n' + body + '\n')
                path.chmod(0o700)
            for code, trace in [(75, ['run', '600', 'run', '600', 'run']), (1, ['run']), (0, ['run'])]:
                (root / 'trace').write_text('')
                result = subprocess.run(['/usr/bin/bash', str(wrapper), '--scheduled'], cwd=temp,
                                        env={**os.environ, 'PATH': temp + ':' + os.environ['PATH'], 'CODE': str(code)},
                                        capture_output=True, timeout=10)
                self.assertEqual(result.returncode, code)
                self.assertEqual((root / 'trace').read_text().splitlines(), trace)

    def test_publication_is_readonly_cannot_collect_and_keeps_host_reserve(self):
        config = job.configuration(worker(), worker())
        with tempfile.TemporaryDirectory() as root:
            path = pathlib.Path(root).resolve() / 'verified.json.gz'
            path.write_bytes(b'export')
            command = job.job_command(config, '/private/env', publication=path)
            self.assertEqual(command[-4:-1], ['node', 'scripts/franchises.cjs', '--publish-only'])
            self.assertNotIn('--sync', command)
            self.assertIn(f'type=bind,src={path},dst=/tmp/franchise-publication.json.gz,readonly', command)
            self.assertEqual(command[command.index('--memory') + 1], '1792m')
            self.assertIn('/app/storage/franchises/.heavy-job.lock', command)
            with self.assertRaises(ValueError):
                job.job_command(config, '/private/env', ['--sync'], publication=path)
        with self.assertRaises(RuntimeError):
            job.require_memory(2816 * 1024**2 - 1, publish=True)
        job.require_memory(2816 * 1024**2, publish=True)
        with self.assertRaises(RuntimeError):
            job.require_memory(2816 * 1024**2, command=['python3'])

    def test_one_off_uses_the_same_immutable_image_volume_and_calculation_lock(self):
        with patch.dict(os.environ, {}, clear=True):
            config = job.configuration(worker(), worker())
        command = job.job_command(config, '/private/env')
        self.assertIn('sha256:immutable', command)
        self.assertIn('type=volume,src=sources,dst=/app/storage/franchises', command)
        self.assertIn('/app/storage/franchises/.heavy-job.lock', command)
        self.assertEqual(command[command.index('--memory') + 1], '1536m')
        self.assertEqual(command[command.index('--memory-swap') + 1], '1536m')
        self.assertEqual(command[command.index('--cpus') + 1], '2')
        self.assertEqual(command[command.index('--pids-limit') + 1], '128')
        maintenance = job.job_command(config, '/private/env', ['python3'])
        self.assertEqual(maintenance[maintenance.index('--memory') + 1], '3584m')
        self.assertIn('--rm', command)
        self.assertNotIn('--publish', command)
        self.assertEqual(command[-3:], ['node', 'scripts/franchises.cjs', '--sync'])
        self.assertEqual(config['environment']['NODE_OPTIONS'], '--max-old-space-size=768')
        self.assertNotIn('FRANCHISE_RESUME_AFTER', config['environment'])
        self.assertNotIn('DATABASE_URL=private', command)

    def test_headroom_remains_mandatory_and_bound_matches_the_container_cap(self):
        cap = job.JOB_MEMORY_MIB * 1024**2
        headroom = job.HOST_HEADROOM_MIB * 1024**2
        self.assertEqual(headroom, 1024**3)
        with self.assertRaisesRegex(RuntimeError, 'host headroom'):
            job.require_memory(cap + headroom - 1)
        job.require_memory(cap + headroom)
        job.require_memory(5 * 1024**3)

    def test_insufficient_memory_fails_before_inspection_or_container_start(self):
        with patch.object(job.pathlib.Path, 'read_text', return_value='MemAvailable: 2620416 kB\n'), patch.object(job.subprocess, 'check_output') as inspect, patch.object(job.subprocess, 'run') as run:
            with self.assertRaisesRegex(job.HostBusy, 'available 2559 MiB'):
                job.run_job()
        inspect.assert_not_called()
        run.assert_not_called()

    def test_resume_is_explicit_and_unshared_resources_fail(self):
        with patch.dict(os.environ, {'FRANCHISE_RESUME_AFTER': 'checkpoint'}, clear=True):
            self.assertEqual(job.configuration(worker(), worker())['environment']['FRANCHISE_RESUME_AFTER'], 'checkpoint')
        broken = worker();broken['Mounts'][0]['RW'] = False
        with self.assertRaises(ValueError):job.configuration(broken, worker())
        broken = worker();broken['NetworkSettings']['Networks'] = {'other': {}}
        with self.assertRaises(ValueError):job.configuration(broken, worker())
        broken = worker();broken['Config']['Env'].append('FANTASY_HEAVY_JOB_LOCK_PATH=/tmp/unshared.lock')
        with self.assertRaises(ValueError):job.configuration(broken, worker())


if __name__ == '__main__':unittest.main()
