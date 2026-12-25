/** @spec spec://modules/khl/FEAT-012-khl-squad#table */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ExportGate } from "./export-process";

test("exports serialize, shed excess work and recover after errors and aborted waits", async () => {
  const gate = new ExportGate();
  let unblock!: () => void;
  const lock = new Promise<void>(r => { unblock = r; });
  const live = new AbortController(), aborted = new AbortController();
  const trace: string[] = [];
  const first = gate.run(live.signal, async () => { trace.push("running"); await lock; throw Error("failed"); });
  const stop = gate.run(aborted.signal, async () => trace.push("cancelled"));
  const last = gate.run(live.signal, async () => trace.push("next"));
  await assert.rejects(gate.run(live.signal, async () => trace.push("excess")), { status: 429 });
  aborted.abort();
  assert.deepEqual(trace, ["running"]);
  unblock();
  await Promise.all([assert.rejects(first, /failed/), assert.rejects(stop, { name: "AbortError" }), last]);
  await gate.run(live.signal, async () => trace.push("again"));
  assert.deepEqual(trace, ["running", "next", "again"]);
});
