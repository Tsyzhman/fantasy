/** @spec spec://modules/khl/FEAT-012-khl-squad#table
 * @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
import { existsSync } from "node:fs";
import { fork } from "node:child_process";
import { resolve } from "node:path";
import { apiError } from "@/lib/api-handler";

export type ExportSelection = { contestId: string; historyWindow: 5 | 10 | 20 };
export type ExportFile = { bytes: Uint8Array; revision: number; count: number; asOf: string };

// The entire read and workbook belong to one process. Do not retain player
// graphs, or start a second child until the OS has closed the first one.
export class ExportGate {
  private pending = 0;
  private tail = Promise.resolve();

  async run<T>(signal: AbortSignal, job: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.pending >= 3) throw apiError("EXPORT_BUSY", "Идёт несколько выгрузок. Повторите позже.", 429);
    this.pending++;
    const prior = this.tail;
    let unlock!: () => void;
    this.tail = new Promise<void>(resolve => { unlock = resolve; });
    try {
      await prior;
      signal.throwIfAborted();
      return await job();
    } finally {
      this.pending--;
      unlock();
    }
  }
}

const gate = new ExportGate();

function startWorker() {
  const dev = process.env.NODE_ENV !== "production";
  const compiled = "scripts/khl-export-child.cjs";
  const file = dev ? "scripts/khl-export-child.ts" :
    existsSync(resolve(process.cwd(), compiled)) ? compiled : ".next/standalone/" + compiled;
  const database = new URL(process.env.DATABASE_URL!);
  database.searchParams.set("connection_limit", "1");
  const child = fork(resolve(process.cwd(), file), [], {
    execArgv: ["--max-old-space-size=384", ...(dev ? ["--import", "tsx"] : [])],
    env: { ...process.env, DATABASE_URL: database.href },
    serialization: "advanced",
    stdio: ["ignore", "inherit", "inherit", "ipc"]
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const stop = () => {
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    return closed;
  };
  child.on("error", stop);
  return { child, stop, jobs: 0 };
}

type Worker = ReturnType<typeof startWorker>;
type Reply = { file: ExportFile; rss: number } | { error: string };
let idle: { worker: Worker; timer: NodeJS.Timeout } | undefined;
let draining = Promise.resolve();

// Reuse only the loaded code. Each job opens and closes its own DB connection.
// Release the heap after ten idle seconds, three jobs, or a large workbook.
function release(worker: Worker, rss: number) {
  const dispose = () => {
    idle = undefined;
    draining = worker.stop();
  };
  if (++worker.jobs >= 3 || rss > 256 * 1024 ** 2) dispose();
  else idle = { worker, timer: setTimeout(dispose, 10_000).unref() };
}

function request(worker: Worker, selection: ExportSelection, signal: AbortSignal) {
  const { child } = worker;
  return new Promise<Reply>((accept, reject) => {
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      child.off("message", received);
      child.off("close", closed);
    }
    function fail(error: Error) {
      cleanup();
      reject(error);
    }
    function received(reply: Reply) {
      cleanup();
      accept(reply);
    }
    const timer = setTimeout(() => fail(apiError("EXPORT_TIMEOUT", "Время выгрузки истекло", 504)), 90_000);
    const cancel = () => fail(apiError("EXPORT_ABORTED", "Выгрузка отменена", 499));
    const closed = () => fail(apiError("EXPORT_FAILED", "Выгрузка прервана", 503));
    signal.addEventListener("abort", cancel, { once: true });
    child.once("message", received);
    child.once("close", closed);
    child.send(selection, error => { if (error) closed(); });
  });
}

export function exportKhlWorkbook(selection: ExportSelection, signal: AbortSignal) {
  return gate.run(signal, async () => {
    if (idle) {
      clearTimeout(idle.timer);
      if (!idle.worker.child.connected) {
        draining = idle.worker.stop();
        idle = undefined;
      }
    }
    await draining;
    const worker = idle?.worker;
    idle = undefined;
    if (signal.aborted && worker) await worker.stop();
    signal.throwIfAborted();
    const active = worker ?? startWorker();
    try {
      const result = await request(active, selection, signal);
      if ("error" in result || !result.file.bytes.byteLength) {
        if ("error" in result && result.error === "EXPORT_POOL_LIMIT")
          throw apiError("EXPORT_POOL_LIMIT", "Каталог превышает 2000 игроков", 422);
        throw apiError("EXPORT_FAILED", "Не удалось сформировать выгрузку", 503);
      }
      release(active, result.rss);
      return result.file;
    } catch (error) {
      await active.stop();
      throw error;
    }
  });
}
