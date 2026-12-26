/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
import { readFileSync } from "node:fs";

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
