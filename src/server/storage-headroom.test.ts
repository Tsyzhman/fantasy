/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

const awk = process.platform === "win32" ? join(process.env.ProgramFiles ?? "C:/Program Files", "Git/usr/bin/awk.exe") : "awk";
const gib = 2 ** 30;
const line = "database_bytes=" + gib + "|stats|10|400";

function report(available: number, backup = String(available), volume = 100 * gib) {
  return execFileSync(awk, ["-v", "root=" + available, "-v", "backup=" + backup, "-v", "volume=" + volume,
    "-f", "ops/monitoring/storage-headroom.awk"], { input: line + "\n", encoding: "utf8" }).trim().split(/\r?\n/);
}

test("hourly headroom follows both preflights independently and preserves the original sample", () => {
  const [sample, backup, rehearsal] = report(23 * gib, String(14 * gib));
  assert.equal(sample, line);
  assert.match(backup, /^<4>storage_job=backup state=WARN required_kib=14680064 margin_kib=0$/);
  assert.match(rehearsal, /^<4>storage_job=rehearsal state=BLOCKED required_kib=24117249 margin_kib=-1$/);
  assert.match(report(14 * gib - 1024)[1], /state=BLOCKED/);
  assert.match(report(19 * gib)[1], /state=WARN/);
  assert.match(report(19 * gib + 1024)[1], /state=OK/);
  assert.match(report(23 * gib + 1024)[2], /state=WARN/);
  assert.match(report(29 * gib)[2], /state=OK/);
  assert.match(report(9 * gib, String(9 * gib), 32 * gib)[1], /state=WARN .*margin_kib=0$/);
  assert.match(report(40 * gib, "")[1], /state=UNKNOWN/);
});
