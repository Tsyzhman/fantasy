"""@spec spec://common/INFRA-006-continuous-deployment#recovery"""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("verified-production-backup.sh")
# No real container engine, host paths, database, network or production lock.
STUBS = r"""
flock() { :; }
sleep() { command sleep 0.02; }
readlink() { echo /test/20261225T090000Z-v0.4.48-123abcd; }
df() {
  local free=80000000
  if [[ $mode == before || ( $mode == during && -f restoring ) ]]; then free=100; fi
  printf 'header\nfs 120000000 10000 %s 1%% /\n' "$free"
}
docker() {
  echo "$*" >> calls
  case "$*" in
    *pg_database_size*) echo 5036022807 ;;
    *pg_dump*) echo payload ;;
    inspect*) echo image ;;
    run*) printf '%064d\n' 0 ;;
    *'df -Pk'*)
      # Simulate two independent filesystems. Otherwise a mid-loop change
      # between the host and the container probe makes the assertion racy.
      if [[ $mode == verifier && -f restoring ]]; then mode=before df; else mode=ok df; fi ;;
    *pg_isready*) return 0 ;;
    *pg_restore*) cat >/dev/null; touch restoring; command sleep 0.2; [[ $mode != restore ]] ;;
    *pg_tables*) echo 147 ;;
    *psql*) cat >/dev/null; [[ $mode != invalid ]] ;;
    'rm -fv '*) return 0 ;;
    *) echo "Unexpected command: $*" >&2; return 100 ;;
  esac
}
"""


class VerifiedBackupTests(unittest.TestCase):
    def exercise(self, mode):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "existing.dump").write_bytes(b"keep")
            (root / "verify-restored-data.sql").write_text("SELECT 1;")
            source = SCRIPT.read_text(encoding="utf-8").replace("root=/var/backups/fantasy-scout", "root=.")
            source = source.replace("/home/deploy/.cache/fantasy-production-deploy.lock", "./test.lock")
            (root / "backup.sh").write_bytes((f"mode={mode}\n" + STUBS + source).encode())
            result = subprocess.run([shutil.which("bash") or "bash", "backup.sh"], cwd=root, capture_output=True, timeout=15)
            self.assertEqual((root / "existing.dump").read_bytes(), b"keep")
            self.assertEqual(list(root.glob(".verified-backup.*")), [])
            self.assertEqual(len(list(root.glob("snapshot-*.dump"))), int(mode == "success"))
            self.assertEqual(result.returncode == 0, mode == "success", result.stderr)
            return (root / "calls").read_text(), result.stderr

    def test_refuse_before_dump(self):
        calls, errors = self.exercise("before")
        self.assertNotIn("pg_dump", calls)
        self.assertIn(b"before_dump", errors)

    def test_abort_during_restore(self):
        calls, errors = self.exercise("during")
        self.assertIn(b"during_backup", errors)
        self.assertIn("rm -fv " + "0" * 64, calls)

    def test_abort_if_only_verifier_volume_fills(self):
        calls, errors = self.exercise("verifier")
        self.assertIn(b"stopped at verifier.", errors)
        self.assertIn("rm -fv " + "0" * 64, calls)

    def test_failed_restore_or_integrity_check_never_promotes(self):
        for mode in ("restore", "invalid"):
            with self.subTest(mode=mode):
                calls, _ = self.exercise(mode)
                self.assertIn("rm -fv " + "0" * 64, calls)

    def test_success(self):
        calls, _ = self.exercise("success")
        self.assertIn("--network none", calls)
        self.assertIn("rm -fv " + "0" * 64, calls)


if __name__ == "__main__":
    unittest.main()
