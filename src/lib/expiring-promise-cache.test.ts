import assert from "node:assert/strict";
import test from "node:test";
import { ExpiringPromiseCache, snapshotCacheMetrics } from "./expiring-promise-cache";

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
test("calibration misses share work but do not evict newer results or persist for six hours", async () => {
  const cache = new ExpiringPromiseCache<string, number | null>({ maxEntries: 2, cacheNull: false });
  let release!: (value: null) => void;
  const pending = cache.getOrCreate("league", 10, () => new Promise<null>(resolve => { release = resolve; }), 0);
  assert.equal(cache.getOrCreate("league", 10, async () => 1, 1), pending);
  assert.equal(await cache.getOrCreate("league", 10, async () => 2, 11), 2);
  release(null);
  await pending;
  assert.equal(await cache.getOrCreate("league", 10, async () => 3, 12), 2);
  assert.equal(await cache.getOrCreate("missing", 10, async () => null, 12), null);
  assert.equal(cache.size, 1);
  assert.equal(await cache.getOrCreate("missing", 10, async () => 4, 13), 4);
});

// @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
test("checking for a ready superset ignores pending and expired values without counting a hit", async () => {
  const cache = new ExpiringPromiseCache<string, number>();
  const pending = cache.getOrCreate("all", 10, async () => 1, 100);
  assert.equal(cache.hasFreshValue("all", 100), false);
  await pending;
  assert.equal(cache.hasFreshValue("all", 109), true);
  assert.equal(cache.hasFreshValue("all", 110), false);
  assert.equal(cache.getMetrics().hits, 0);
});

test("expiring promise cache coalesces concurrent loaders", async () => {
  const cache = new ExpiringPromiseCache<string, number>();
  let calls = 0;
  let resolveLoader: ((value: number) => void) | undefined;
  const loader = () => {
    calls += 1;
    return new Promise<number>((resolve) => {
      resolveLoader = resolve;
    });
  };

  const first = cache.getOrCreate("league", 1_000, loader, 10);
  const second = cache.getOrCreate("league", 1_000, loader, 10);
  await Promise.resolve();
  assert.equal(calls, 1);
  resolveLoader?.(47);
  assert.deepEqual(await Promise.all([first, second]), [47, 47]);
});

test("expiring promise cache reloads expired values and removes rejections", async () => {
  const cache = new ExpiringPromiseCache<string, number>();
  let calls = 0;
  const value = async () => ++calls;

  assert.equal(await cache.getOrCreate("league", 100, value, 0), 1);
  assert.equal(await cache.getOrCreate("league", 100, value, 99), 1);
  assert.equal(await cache.getOrCreate("league", 100, value, 100), 2);

  await assert.rejects(cache.getOrCreate("broken", 100, async () => Promise.reject(new Error("failed")), 100));
  assert.equal(cache.size, 1);
  assert.equal(await cache.getOrCreate("broken", 100, async () => 3, 101), 3);
});

test("expiring promise cache enforces a bounded entry count", async () => {
  const cache = new ExpiringPromiseCache<string, number>(2);
  await cache.getOrCreate("one", 1_000, async () => 1, 0);
  await cache.getOrCreate("two", 1_000, async () => 2, 0);
  await cache.getOrCreate("three", 1_000, async () => 3, 0);
  assert.equal(cache.size, 2);

  let reloaded = false;
  await cache.getOrCreate("one", 1_000, async () => {
    reloaded = true;
    return 1;
  }, 1);
  assert.equal(reloaded, true);
});

test("expiring promise cache evicts the least recently used value by byte budget", async () => {
  const cache = new ExpiringPromiseCache<string, string>({
    maxEntries: 10,
    maxBytes: 6,
    estimateBytes: (value) => value.length
  });
  await cache.getOrCreate("one", 1_000, async () => "111", 0);
  await cache.getOrCreate("two", 1_000, async () => "22", 0);
  await cache.getOrCreate("one", 1_000, async () => "unused", 1);
  await cache.getOrCreate("three", 1_000, async () => "33", 1);

  let twoReloaded = false;
  await cache.getOrCreate("two", 1_000, async () => {
    twoReloaded = true;
    return "2";
  }, 2);

  assert.equal(twoReloaded, true);
  assert.ok(cache.bytes <= 6);
  assert.equal(cache.getMetrics(2).evictions, 1);
});

test("expiring promise cache reports hit, miss, build, byte and entry metrics", async () => {
  const cache = new ExpiringPromiseCache<string, string>({
    maxBytes: 100,
    estimateBytes: (value) => value.length
  });
  await cache.getOrCreate("league", 1_000, async () => "value", 0);
  await cache.getOrCreate("league", 1_000, async () => "unused", 1);

  const metrics = cache.getMetrics(1);
  assert.equal(metrics.hits, 1);
  assert.equal(metrics.misses, 1);
  assert.equal(metrics.builds, 1);
  assert.equal(metrics.bytes, 5);
  assert.equal(metrics.entries, 1);
  assert.ok(metrics.buildMs >= 0);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
test("byte limits skip oversized or unmeasurable results without flushing other keys", async () => {
  for (const size of [5, Infinity, NaN, -1, null]) {
    const cache = new ExpiringPromiseCache<string, string>({
      maxBytes: 4,
      estimateBytes(value) {
        if (value === "good") return 4;
        if (size === null) throw new Error("unmeasurable");
        return size;
      }
    });
    await cache.getOrCreate("small", 100, async () => "good", 0);
    const current = cache.getOrCreate("large", 100, async () => "other", 1);
    assert.equal(cache.getOrCreate("large", 100, async () => "duplicate", 2), current);
    assert.equal(await current, "other");
    assert.equal(cache.size, 1);
    assert.equal(cache.bytes, 4);
    assert.equal(await cache.getOrCreate("small", 100, async () => "miss", 3), "good");
    assert.equal(await cache.getOrCreate("large", 100, async () => "retry", 4), "retry");
    assert.equal(cache.getMetrics(5).evictions, 2);
  }
  const noEstimate = new ExpiringPromiseCache<string, string>({ maxBytes: 4 });
  assert.equal(await noEstimate.getOrCreate("key", 100, async () => "value", 0), "value");
  assert.equal(noEstimate.size, 0);
});

test("entry limits also work when the oldest key is undefined", async () => {
  const cache = new ExpiringPromiseCache<string | undefined, string>(1);
  await cache.getOrCreate(undefined, 100, async () => "old", 0);
  await cache.getOrCreate("new", 100, async () => "new", 1);
  assert.equal(cache.size, 1);
});

test("idle cache frees memory without a second lookup, even after key replacement", async () => {
  const cache = new ExpiringPromiseCache<string, string>({ maxEntries: 1, estimateBytes: s => s.length });
  await cache.getOrCreate("a", 5, async () => "old");
  cache.clear();
  await cache.getOrCreate("a", 15, async () => "new");
  assert.equal(cache.bytes, 3);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  assert.equal(cache.getMetrics().expirations, 1);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
test("a full cache keeps the last useful key when a shared loader is too large", async () => {
  const cache = new ExpiringPromiseCache<string, string>({
    name: "featurePool", maxEntries: 1, maxBytes: 2, estimateBytes: value => value.length
  });
  await cache.getOrCreate("private-key", 60000, async () => "ok");
  const pending = cache.getOrCreate("large", 60000, async () => "too large");
  assert.equal(pending, cache.getOrCreate("large", 60000, async () => "no"));
  await pending;
  assert.equal(await cache.getOrCreate("private-key", 60000, async () => "no"), "ok");
  const metrics = snapshotCacheMetrics();
  assert.equal(metrics.featurePool?.hits, 2);
  assert.equal(metrics.featurePool?.bytes, 2);
  assert.equal(JSON.stringify(metrics).includes("private-key"), false);
  cache.clear();
});
