/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
import { readFileSync } from "node:fs";
import { measureJob } from "./job-diagnostics";

type ActivationCheck = {
  path?: string;
  commit?: string;
  read?: (path: string) => string;
};

type ActivationOptions = ActivationCheck & {
  schedule?: (callback: () => void) => ReturnType<typeof setTimeout>;
  clear?: (timer: ReturnType<typeof setTimeout>) => void;
  onError?: (error: unknown) => void;
};

function webSchedulersActivated(options: ActivationCheck) {
  const path = options.path ?? process.env.WEB_SCHEDULER_ACTIVATION_PATH;
  if (!path) return true;
  const commit = options.commit ?? process.env.APP_RELEASE_COMMIT;
  if (!commit) return false;
  try {
    return (options.read ? options.read(path) : readFileSync(path, "utf8")).trim() === commit;
  } catch {
    return false;
  }
}

/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
export async function runManualWebSync<T extends { started: boolean }>(
  run: () => Promise<T>, options: ActivationCheck = {}
): Promise<T | { started: false }> {
  if (!webSchedulersActivated(options)) return { started: false };
  return run();
}

export type WebSyncTrigger = "STARTUP" | "SCHEDULED" | "MANUAL";
export type WebSyncState = {
  started: boolean;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  scheduled?: boolean;
};

/** @spec spec://common/INFRA-006-continuous-deployment#runtime
 * Reserve exactly one scheduled pass behind manual work. Only admitted
 * scheduled work contributes to job diagnostics. A release always resolves
 * the wait, including a rejected request or revoked scheduler ownership. */
export async function runWebSync<T>(
  state: WebSyncState, job: "fpl" | "lineups", trigger: WebSyncTrigger,
  run: () => Promise<T>, options: ActivationCheck = {}
): Promise<T | undefined> {
  const scheduled = trigger === "SCHEDULED";
  if (state.scheduled || (state.running && !scheduled) || !webSchedulersActivated(options)) return;
  const previous = state.running;
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  state.running = done;
  state.scheduled = scheduled;
  try {
    if (previous) {
      await previous;
      if (!webSchedulersActivated(options)) return;
    }
    return scheduled ? await measureJob(job, run) : await run();
  } finally {
    if (state.running === done) {
      state.running = undefined;
      state.scheduled = false;
    }
    release();
  }
}

/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
export function scheduleWebSync(
  state: WebSyncState, runAt: Date, run: () => Promise<unknown>, next: () => void, onError: (error: unknown) => void
) {
  if (!state.started || state.timer) return;
  const timer = setTimeout(async () => {
    if (state.timer !== timer) return;
    state.timer = undefined;
    if (!state.started) return;
    // A wall-clock correction must not cause two runs for the same slot.
    if (Date.now() < +runAt) return scheduleWebSync(state, runAt, run, next, onError);
    try { await run(); }
    catch (error) { onError(error); }
    finally { next(); }
  }, Math.max(0, +runAt - Date.now()));
  state.timer = timer;
  timer.unref?.();
}

export function startWebSchedulersWhenActivated(start: () => Promise<void>, options: ActivationOptions = {}) {
  const schedule = options.schedule ?? ((callback: () => void) => setTimeout(callback, 1000));
  const clear = options.clear ?? clearTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let started = false;
  let failures = 0;

  const check = () => {
    if (cancelled || started) return;
    if (!webSchedulersActivated(options)) {
      timer = schedule(check);
      timer.unref?.();
      return;
    }
    started = true;
    // Scheduler start functions guard their own timers. A failed module import
    // must not permanently disable a schedule in an otherwise healthy web.
    const retry = (error: unknown) => {
      if (cancelled) return;
      started = false;
      failures++;
      const delay = Math.min(60_000, 1_000 * 2 ** Math.min(failures - 1, 6));
      timer = options.schedule ? options.schedule(check) : setTimeout(check, delay);
      timer.unref?.();
      options.onError?.(error);
    };
    try {
      void start().catch(retry);
    } catch (error) {
      retry(error);
    }
  };

  check();
  return () => {
    cancelled = true;
    if (timer) clear(timer);
  };
}
