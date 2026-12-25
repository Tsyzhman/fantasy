/** @spec spec://modules/machete/FEAT-003-squad-player-card#contracts */
import { loadPhotoOnce, PhotoUnavailable } from "./player-photo-requests";
import assert from "node:assert/strict";
import test from "node:test";

import { cacheFotMobPlayerPhoto, PhotoSourceDenied, fotMobPlayerPhotoSourceUrl, isFotMobPlayerId, isPngPhoto, playerPhotoPublicUrl } from "./player-photo-cache";

test("player photo URLs accept only numeric FotMob IDs", () => {
  assert.equal(isFotMobPlayerId("123456"), true);
  assert.equal(isFotMobPlayerId("../123"), false);
  assert.equal(playerPhotoPublicUrl("123456"), "/api/machete/player-photos/123456");
  assert.equal(playerPhotoPublicUrl("bad"), null);
  assert.equal(fotMobPlayerPhotoSourceUrl("123456"), "https://images.fotmob.com/image_resources/playerimages/123456.png");
});

test("player photo cache rejects non-PNG payloads", () => {
  assert.equal(isPngPhoto(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), true);
  assert.equal(isPngPhoto(Buffer.from("not an image")), false);
});

test("identical photos share work and only confirmed absence is cached", async () => {
  let calls = 0;
  const ok = async () => { calls++; return Buffer.from("ok"); };
  const photos = await Promise.all(Array.from({ length: 10 }, () => loadPhotoOnce("7", ok)));
  assert.equal(photos.length, 10);
  assert.equal(calls, 1);
  await assert.rejects(loadPhotoOnce("8", async () => { throw new Error("timeout"); }));
  await loadPhotoOnce("8", ok);
  await assert.rejects(loadPhotoOnce("9", async () => { throw new PhotoUnavailable(); }));
  await assert.rejects(loadPhotoOnce("9", ok), PhotoUnavailable);
  assert.equal(calls, 2);
});

test("photo access denial cools down only that source and never becomes a missing image", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const upstream = t.mock.method(globalThis, "fetch", async () =>
    new Response("denied", { status: 403 })
  );
  const load = (id: string) => loadPhotoOnce(id, () => cacheFotMobPlayerPhoto(id));
  await assert.rejects(load("941"), PhotoSourceDenied);
  await assert.rejects(load("941"), PhotoSourceDenied);
  assert.equal(upstream.mock.callCount(), 1);
  await assert.rejects(load("942"), PhotoSourceDenied);
  assert.equal(upstream.mock.callCount(), 2);
  assert.equal((await loadPhotoOnce("941", async () => Buffer.from("local"))).toString(), "local");
  now += 60_001;
  upstream.mock.mockImplementation(async () => new Response(null, { status: 404 }));
  await assert.rejects(load("941"), PhotoUnavailable);
  assert.equal(upstream.mock.callCount(), 3);
});
