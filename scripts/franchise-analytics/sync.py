"""Batch collector, no AI.

@spec spec://modules/franchises/FEAT-005-franchise-analytics#data
@spec spec://common/INFRA-006-continuous-deployment#heavy-jobs
"""
import os,sys,subprocess,time,json,pathlib
from contextlib import contextmanager
from research import ROOT,CACHE,franchises,metadata,players,squads,server

@contextmanager
def collection_lock(root):
    legacy = root / '.collection.lock'
    if sys.platform == 'linux':
        import fcntl
        if legacy.exists():
            raise SystemExit('Legacy .collection.lock requires owner verification.')
        with (root / '.collection.flock').open('a') as guard:
            try:
                fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise SystemExit('Another collection is active.')
            # A stage can outlive its parent on interruption.
            yield (guard.fileno(),)
        return

    try:
        handle = legacy.open('x')
    except FileExistsError:
        raise SystemExit('Another collection is active; verify its process before removing the lock.')
    try:
        with handle:
            handle.write(str(os.getpid()))
        yield ()
    finally:
        legacy.unlink(missing_ok=True)


def main():
    ROOT.mkdir(parents=True, exist_ok=True)
    with collection_lock(ROOT) as descriptors:
        # The production path never reloads the full-season pandas pickles.
        env = os.environ.copy()
        if env.get('FRANCHISE_USE_CACHE') != '1':
            env['FRANCHISE_INPUT_STORE'] = '1'
        for name in ['acquire', 'features', 'rounds']:
            result = subprocess.run([sys.executable, __file__, '--stage', name], pass_fds=descriptors, env=env)
            if result.returncode:
                raise SystemExit(result.returncode)
        for path in CACHE.glob('*.json.gz'):
            if time.time() - path.stat().st_mtime > 30 * 86400:
                path.unlink()


def stage(name):
 if name=='acquire':
  import freezes
  from research import save_acquisition
  franchises();metadata();players()
  outside=freezes.main()
  squads(outside)
  save_acquisition()
  if os.environ.get('FRANCHISE_INPUT_STORE')=='1':
   from delta import refresh
   refresh(ROOT)
  else:server()
 elif name in ('features','rounds'):
  import incremental
  if name=='features':incremental.prepare(ROOT)
  else:incremental.build(ROOT)
 else:raise ValueError('Unknown stage')

def measured_stage(name):
 """Report exact Linux child peak RSS and cgroup totals without source payloads."""
 started=time.monotonic();succeeded=False
 try:
  stage(name);succeeded=True
 finally:
  metrics={'stage':name,'succeeded':succeeded,'seconds':round(time.monotonic()-started,3)}
  if sys.platform=='linux':
   import resource
   metrics['peak_rss_bytes']=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss*1024
   cgroup=pathlib.Path('/sys/fs/cgroup')
   for filename in ['memory.current','memory.peak','memory.events']:
    try:metrics[filename]=cgroup.joinpath(filename).read_text().strip()
    except OSError:pass
  print('FRANCHISE_STAGE '+json.dumps(metrics),flush=True)

if __name__=='__main__':
 if len(sys.argv)==3 and sys.argv[1]=='--stage':measured_stage(sys.argv[2])
 else:main()
