#!/usr/bin/env python3
"""One bounded franchise CLI container, sharing the calculation lock and source volume.

@spec spec://common/INFRA-006-continuous-deployment#heavy-jobs
"""
import argparse
import hashlib
import json
import os
import pathlib
import subprocess
import tempfile
import sys

JOB_NAME = 'fantasy-scout-franchises-job'
SOURCE_ROOT = '/app/storage/franchises'
# The scheduled stages are separately measured. Keep the legacy budget for
# custom maintenance commands that may still load a full season into memory.
JOB_MEMORY_MIB = 1536
MAINTENANCE_MEMORY_MIB = 3584
# Import of a finished export has no Python/collector process. The December
# 98,440-squad snapshot used <1 GiB RSS for decoding plus a full report.
PUBLISH_MEMORY_MIB = 1792
HOST_HEADROOM_MIB = 1024


class HostBusy(RuntimeError):
    """Retryable only before taking a container slot."""


def memory_cap(command=None, publish=False):
    if publish:
        return PUBLISH_MEMORY_MIB
    return MAINTENANCE_MEMORY_MIB if command is not None else JOB_MEMORY_MIB


def require_memory(available, *, publish=False, command=None):
    cap = memory_cap(command, publish)
    required = (cap + HOST_HEADROOM_MIB) * 1024**2
    if available < required:
        raise HostBusy(
            f'Franchise job requires {cap + HOST_HEADROOM_MIB} MiB available host memory '
            f'for its {cap} MiB cap and {HOST_HEADROOM_MIB} MiB host headroom; '
            f'available {available // 1024**2} MiB')


def configuration(worker, postgres):
    mounts = [m for m in worker['Mounts'] if m['Destination'] == SOURCE_ROOT]
    networks = set(worker['NetworkSettings']['Networks']) & set(postgres['NetworkSettings']['Networks'])
    if len(mounts) != 1 or mounts[0]['Type'] != 'volume' or not mounts[0]['RW'] or len(networks) != 1:
        raise ValueError('Franchise job requires one writable source volume and one database network')
    environment = dict(value.split('=', 1) for value in worker['Config']['Env'] if '=' in value)
    lock = environment.get('FANTASY_HEAVY_JOB_LOCK_PATH', SOURCE_ROOT + '/.heavy-job.lock')
    if pathlib.PurePosixPath(lock).parent != pathlib.PurePosixPath(SOURCE_ROOT):
        raise ValueError('Heavy-job lock must use the shared franchise volume')
    environment['NODE_OPTIONS'] = '--max-old-space-size=768'
    if os.environ.get('FRANCHISE_RESUME_AFTER'):
        environment['FRANCHISE_RESUME_AFTER'] = os.environ['FRANCHISE_RESUME_AFTER']
    else:
        environment.pop('FRANCHISE_RESUME_AFTER', None)
    return {'image': worker['Image'], 'volume': mounts[0]['Name'], 'network': next(iter(networks)), 'environment': environment, 'lock': lock}


def job_command(config, env_file, command=None, mounts=(), *, publication=None):
    cap = memory_cap(command, publication is not None)
    if publication is not None:
        if command is not None or mounts:
            raise ValueError('Publication runs only the fixed import command')
        path = pathlib.Path(publication)
        if (not path.is_absolute() or path.resolve(strict=True) != path or not path.is_file()
                or ',' in str(path) or not path.name.endswith('.json.gz') or not 0 < path.stat().st_size <= 64 * 1024**2):
            raise ValueError('Invalid publication file')
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        mounts = (f'type=bind,src={path},dst=/tmp/franchise-publication.json.gz,readonly',)
        command = ['node', 'scripts/franchises.cjs', '--publish-only', digest]
    args = ['docker', 'run', '--rm', '--init', '--name', JOB_NAME,
            '--memory', f'{cap}m', '--memory-swap', f'{cap}m', '--cpus', '2', '--pids-limit', '128',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--no-healthcheck',
            '--network', config['network'], '--env-file', str(env_file),
            '--mount', f"type=volume,src={config['volume']},dst={SOURCE_ROOT}"]
    for mount in mounts:
        args += ['--mount', mount]
    return args + [config['image'], 'timeout', '--signal=TERM', '--kill-after=15', '10200',
                   'flock', '--exclusive', '--no-fork', config['lock']] + (command or ['node', 'scripts/franchises.cjs', '--sync'])


def run_job(command=None, mounts=(), input_bytes=None, *, publication=None):
    available = next(int(line.split()[1]) * 1024 for line in pathlib.Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:'))
    require_memory(available, publish=publication is not None, command=command)
    def inspect(name):
        return json.loads(subprocess.check_output(['docker', 'container', 'inspect', name]))[0]
    config = configuration(inspect('fantasy-scout-worker'), inspect('fantasy-scout-postgres'))
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', prefix='fantasy-franchises-env-', delete=False) as target:
            temporary = pathlib.Path(target.name)
            for key, value in config['environment'].items():
                if '\n' in value or '\r' in value:
                    raise ValueError('Multiline container environment is unsupported')
                target.write(key + '=' + value + '\n')
        args = job_command(config, temporary, command, mounts, publication=publication)
        if input_bytes is not None:
            args.insert(2, '-i')
        return subprocess.run(args, input=input_bytes, timeout=10250).returncode
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--publish-only', metavar='ABSOLUTE_SNAPSHOT_PATH', help='Import an already verified export from the same source volume')
    try:
        raise SystemExit(run_job(publication=parser.parse_args().publish_only))
    except HostBusy as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(75)
