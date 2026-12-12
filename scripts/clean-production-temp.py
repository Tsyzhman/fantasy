#!/usr/bin/env python3
"""@spec spec://common/INFRA-006-continuous-deployment#recovery"""
import argparse
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import time

# Only the two host-side staging archives from the production promoter.
ARCHIVE = re.compile(r'fantasy-scout-(?:release|images)-((\d{8}T\d{6}Z)-v\d+\.\d+\.\d+-[a-f0-9]{7,40})\.tar\.gz')
LOCK = Path('/home/deploy/.cache/fantasy-production-deploy.lock')
RELEASES = Path('/var/www/fantasy-scout-releases')
MAX_AGE = 48 * 3600


def clean(root, releases, lock, *, apply=False, now=None):
    if any(p.resolve(strict=True) != p or not p.is_dir() for p in (root, releases, lock.parent)):
        raise ValueError('Unexpected temporary, release or lock directory')
    result = dict(applied=apply, eligible=0, eligibleBytes=0, removed=0, removedBytes=0, skipped=0)
    cutoff = (time.time() if now is None else now) - MAX_AGE
    with os.fdopen(os.open(lock, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600), 'wb') as gate:
        if not stat.S_ISREG(os.fstat(gate.fileno()).st_mode):
            raise ValueError('Unexpected deployment lock')
        try:
            fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return dict(result, busy=True)
        for path in root.iterdir():
            match = ARCHIVE.fullmatch(path.name)
            if not match:
                continue
            result['skipped'] += 1
            try:
                released = datetime.strptime(match[2], '%Y%m%dT%H%M%SZ').replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            if released.timestamp() > cutoff or (releases / match[1]).exists():
                continue
            try:
                before = path.lstat()
                if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid()
                        or before.st_nlink != 1 or max(before.st_mtime, before.st_ctime) > cutoff):
                    continue
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), 'rb') as src:
                    fcntl.flock(src, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    current = os.fstat(src.fileno())
                    if current != before or current.st_ctime_ns != before.st_ctime_ns or path.lstat() != current:
                        continue
                    result['eligible'] += 1
                    result['eligibleBytes'] += current.st_size
                    result['skipped'] -= 1
                    if apply:
                        path.unlink()
                        result['removed'] += 1
                        result['removedBytes'] += current.st_size
            except (FileNotFoundError, BlockingIOError):
                continue
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Preview stale Fantasy Scout release uploads')
    parser.add_argument('--apply', action='store_true', help='remove only eligible release uploads')
    args = parser.parse_args()
    print(json.dumps(clean(Path('/tmp'), RELEASES, LOCK, apply=args.apply), sort_keys=True))
