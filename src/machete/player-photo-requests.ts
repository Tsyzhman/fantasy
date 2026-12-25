/** @spec spec://modules/machete/FEAT-003-squad-player-card#contracts */
export class PhotoUnavailable extends Error {}
export class PhotoQueueBusy extends Error {}

const pending = new Map<string, Promise<Buffer>>();
const missing = new Map<string, number>();
const queue: Array<() => void> = [];
let running = 0;

export function loadPhotoOnce(id: string, fetchPhoto: () => Promise<Buffer>) {
  const active = pending.get(id);
  if (active) return active;
  if ((missing.get(id) ?? 0) > Date.now()) return Promise.reject(new PhotoUnavailable());
  missing.delete(id);
  if (queue.length >= 96) return Promise.reject(new PhotoQueueBusy());
  const task = new Promise<void>(resolve => {
    if (running < 12) { running++; resolve(); }
    else queue.push(resolve);
  }).then(fetchPhoto).catch(error => {
    if (error instanceof PhotoUnavailable) {
      if (missing.size >= 256) missing.delete(missing.keys().next().value!);
      missing.set(id, Date.now() + 15000);
    }
    throw error;
  }).finally(() => {
    pending.delete(id);
    const next = queue.shift();
    if (next) next();
    else running--;
  });
  pending.set(id, task);
  return task;
}
