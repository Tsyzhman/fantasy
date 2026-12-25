/** @spec spec://modules/machete/FEAT-003-squad-player-card#contracts */
import { PhotoUnavailable } from "./player-photo-requests";
import { constants } from "node:fs";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { localUploadRoot } from "@/lib/storage/local";

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const maximumPhotoBytes = 2 * 1024 * 1024;

// This cooldown applies only to the upstream request. A newly cached local
// image remains available during the cooldown.
export class PhotoSourceDenied extends Error {}
const deniedUntil = new Map<string, number>();
const deniedCooldownMs = 60_000;

export function isFotMobPlayerId(value: string) {
  return /^\d{1,20}$/.test(value);
}

export function fotMobPlayerPhotoSourceUrl(playerId: string) {
  if (!isFotMobPlayerId(playerId)) throw new Error("Invalid FotMob player ID.");
  return `https://images.fotmob.com/image_resources/playerimages/${playerId}.png`;
}

export function playerPhotoPublicUrl(playerId: string) {
  return isFotMobPlayerId(playerId) ? `/api/machete/player-photos/${playerId}` : null;
}

export function playerPhotoCacheDirectory() {
  return path.join(localUploadRoot(), "fotmob-player-photos");
}

export function playerPhotoCachePath(playerId: string) {
  if (!isFotMobPlayerId(playerId)) throw new Error("Invalid FotMob player ID.");
  return path.join(playerPhotoCacheDirectory(), `${playerId}.png`);
}

export function isPngPhoto(buffer: Buffer) {
  return buffer.length >= pngSignature.length && buffer.subarray(0, pngSignature.length).equals(pngSignature);
}

export async function cachedPlayerPhotoExists(playerId: string) {
  try {
    await access(playerPhotoCachePath(playerId), constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export async function readCachedPlayerPhoto(playerId: string) {
  const buffer = await readFile(playerPhotoCachePath(playerId));
  if (!isPngPhoto(buffer)) throw new Error("Cached player photo is not a PNG.");
  return buffer;
}

/** @spec spec://modules/machete/FEAT-003-squad-player-card#contracts */
async function readPhoto(response: Response, playerId: string) {
  const sizeError = () => new Error(`FotMob photo ${playerId} is too large.`);
  const declared = Number(response.headers.get("content-length"));
  if (declared > maximumPhotoBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw sizeError();
  }
  if (!response.body) throw new Error(`FotMob photo ${playerId} has no body.`);
  const reader = response.body.getReader();
  let buffer = Buffer.alloc(0);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return buffer.subarray(0, length);
      const next = length + value.byteLength;
      // Content-Length can be missing or describe the compressed stream.
      if (next > maximumPhotoBytes) throw sizeError();
      if (next > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(maximumPhotoBytes, Math.max(next, buffer.length * 2, 8192)));
        buffer.copy(grown, 0, 0, length);
        buffer = grown;
      }
      buffer.set(value, length);
      length = next;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function cacheFotMobPlayerPhoto(playerId: string, sourceUrl = fotMobPlayerPhotoSourceUrl(playerId)) {
  const retryAt = deniedUntil.get(playerId);
  if (retryAt !== undefined) {
    if (retryAt > Date.now()) throw new PhotoSourceDenied();
    deniedUntil.delete(playerId);
  }
  const response = await fetch(sourceUrl, {
    headers: {
      Accept: "image/png,image/*;q=0.8",
      "User-Agent": "fantasy-scout-player-photo-cache/1.0"
    },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) await response.body?.cancel().catch(() => undefined);
  if (response.status === 403) {
    if (deniedUntil.size >= 256) deniedUntil.delete(deniedUntil.keys().next().value!);
    deniedUntil.set(playerId, Date.now() + deniedCooldownMs);
    throw new PhotoSourceDenied();
  }
  if (response.status === 404 || response.status === 410) throw new PhotoUnavailable();
  if (!response.ok) throw new Error(`FotMob photo ${playerId}: ${response.status} ${response.statusText}`);

  const buffer = await readPhoto(response, playerId);
  if (!isPngPhoto(buffer)) {
    throw new Error(`FotMob photo ${playerId} is not a valid PNG.`);
  }

  const directory = playerPhotoCacheDirectory();
  const destination = playerPhotoCachePath(playerId);
  const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(temporary, buffer, { flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  return buffer;
}
