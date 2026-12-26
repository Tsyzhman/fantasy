/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

const bash = process.platform === "win32" ? join(process.env.ProgramFiles ?? "C:/Program Files", "Git/usr/bin/bash.exe") : "bash";
const stubs = String.raw`
PATH=/usr/bin:$PATH
df() { printf 'cols\n107374182400 10737418240 96636764160 10%% 5000\n'; }
find() { :; }
journalctl() { :; }
docker() {
  case "$1" in
    inspect)
      [[ "$4" != "$FAILED" ]] || return 1
      echo "role=/$4 running=true"
      ;;
    exec)
      cat >/dev/null
      [[ "$FAILED" != sql ]] || return 12
      echo 'database_bytes=1073741824||0|0|0|off|f'
      echo 'indexes|0|1|0||17235,0,8192'
      ;;
    ps) : ;;
    *) return 7 ;;
  esac
}
source "$0"
`;

function sample(failed: string) {
  const result = spawnSync(bash, ["--noprofile", "--norc", "-c", stubs, "ops/monitoring/storage-report.sh"], {
    encoding: "utf8", env: { ...process.env, BASH_ENV: "", FAILED: failed }, timeout: 15_000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, failed === "sql" ? 12 : failed ? 1 : 0, result.stderr);
  return result.stdout;
}

test("the storage sample preserves independent measurements and reports every missing role", () => {
  for (const failed of ["", "fantasy-scout-worker", "fantasy-scout-web", "fantasy-scout-postgres"]) {
    const output = sample(failed);
    if (failed) {
      assert.match(output, new RegExp(`^<4>role=/${failed} running=unknown inspect=failed$`, "m"));
      assert.ok(!output.includes(`role=/${failed} running=true`));
    } else assert.doesNotMatch(output, /inspect=failed/);
    assert.equal(output.match(/running=true/g)?.length, failed ? 2 : 3);
    assert.match(output, /^storage_job=rehearsal state=OK /m);
    assert.match(output, /^indexes\|0\|1\|0\|\|17235,0,8192$/m);
    assert.match(output, /^isolated_test_containers=0$/m);
  }
});

test("a failed SQL sample cannot become a successful report via the awk pipeline", () => {
  assert.doesNotMatch(sample("sql"), /indexes\||storage_job=/);
});
