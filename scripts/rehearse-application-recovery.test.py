"""@spec spec://common/INFRA-006-continuous-deployment#recovery"""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("rehearse-application-recovery.sh")
# Never connect to Docker, the host lock or a real DB. Keep the cleanup guard
# active, including on rejected container ownership and failed capacity checks.
STUBS = r"""
flock() { [[ $mode != locked ]]; }
sleep() { command sleep 0.01; }
timeout() { shift; "$@"; }
df() {
  local free=80000000
  if [[ $mode == before || ( $mode == during && -f restoring ) ]]; then free=100;fi
  printf 'header\nfs 120000000 10000 %s 1%% /\n' "$free"
}
docker() {
  echo "$*" >> calls
  case "$*" in
    *pg_database_size*) echo 5022000000 ;;
    'info '*) echo '/' ;;
    'inspect '*Health*) echo healthy ;;
    'inspect '*revision*) printf '%040d\n' 4 ;;
    'inspect '*Image*) printf 'sha256:%064d\n' 5 ;;
    'inspect '*NetworkMode*) echo none ;;
    'inspect '*Mounts*) printf '%064d\n' 6 ;;
    'inspect '*fantasy.recovery*) if [[ $mode == other ]];then echo stranger;else echo tester;fi ;;
    'run '*PORT=3000*) printf '%064d\n' 2 ;;
    'run '*PORT=3010*) printf '%064d\n' 3 ;;
    'run '*) printf '%064d\n' 1 ;;
    *pg_restore*) cat >/dev/null; touch restoring; command sleep 0.08; [[ $mode != invalid ]] ;;
    *'production-canary.cjs'*) [[ $mode != routes ]] ;;
    *'psql '*'-c '*) return 0 ;;
    *psql*) cat >/dev/null; [[ $mode != checks ]] ;;
    *pg_isready*|*'sys/class/net'*|*'node -e '*) return 0 ;;
    'logs '*) echo '{"scope":"job-diagnostics","job":"ingestion","status":"returned","orm":{"calls":1,"errors":0}}' ;;
    'rm -fv '*) return 0 ;;
    'volume inspect '*) return 1 ;;
    *) echo "Unexpected command: $*" >&2; return 100 ;;
  esac
}
"""


class RecoveryTests(unittest.TestCase):
    def exercise(self, mode, removed):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            dump = root / "snapshot-20261225T014019Z-v0.4.47-abc1234.dump"
            dump.write_bytes(b"keep")
            (root / "verify-restored-data.sql").write_text("SELECT 1;")
            (root / "calls").touch()
            source = SCRIPT.read_text(encoding="utf-8").replace("/var/backups/fantasy-scout", ".")
            source = source.replace("/var/www/fantasy-scout-current/scripts/", "./")
            source = source.replace("/home/deploy/.cache/fantasy-production-deploy.lock", "./test.lock")
            source = source.replace("$(cat /proc/sys/kernel/random/uuid)", "tester")
            source = source.replace("$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)", "6500000")
            (root / "rehearse.sh").write_bytes((f"mode={mode}\n" + STUBS + source).encode())
            result = subprocess.run([shutil.which("bash"), "rehearse.sh"], cwd=root, text=True, capture_output=True, timeout=30)
            calls = (root / "calls").read_text().splitlines()
            self.assertEqual(dump.read_bytes(), b"keep")
            self.assertEqual(result.returncode == 0, mode == "ok", result.stdout + result.stderr)
            self.assertEqual([x for x in calls if x.startswith("rm ")], [f"rm -fv {n:064}" for n in removed], result.stderr)
            runs = [x for x in calls if x.startswith("run ")]
            if mode == "ok":
                self.assertIn("queue_read_seconds=", result.stdout)
                self.assertEqual(len(runs), 3)
                self.assertIn("--network none ", runs[0])
                for cmd in runs[1:]:
                    self.assertIn(f"--network container:{1:064} ", cmd)
                    self.assertNotIn("--env-file", cmd)
            if mode in ("locked", "before"):
                self.assertFalse(runs)

    def test_isolation_and_cleanup(self):
        for mode, removed in (("locked", []), ("before", []), ("during", [1]), ("invalid", [1]),
                              ("checks", [1]), ("routes", [2, 1]), ("other", []), ("ok", [3, 2, 1])):
            with self.subTest(mode=mode):
                self.exercise(mode, removed)


if __name__ == "__main__":
    unittest.main()
