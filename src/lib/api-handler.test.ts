import assert from "node:assert/strict";
import test from "node:test";

import { apiError, requiredSearchParam, requiredStringParam, withApiHandler } from "./api-handler";

test("requiredStringParam accepts short non-empty strings", () => {
  assert.equal(requiredStringParam("league-1", "leagueId"), "league-1");
});

test("requiredStringParam rejects missing strings with structured api errors", () => {
  assert.throws(() => requiredStringParam("", "leagueId"), /leagueId is required/);
  assert.throws(() => requiredStringParam(null, "leagueId"), /leagueId is required/);
});

test("requiredSearchParam reads required URLSearchParams values", () => {
  const params = new URLSearchParams({ team_id: "team-1" });
  assert.equal(requiredSearchParam(params, "team_id"), "team-1");
  assert.throws(() => requiredSearchParam(params, "missing"), /missing is required/);
});

test("withApiHandler converts ApiError into structured JSON", async () => {
  const handler = withApiHandler(async () => {
    throw apiError("CUSTOM_ERROR", "Custom message.", 418);
  });
  const response = await handler();

  assert.equal(response.status, 418);
  assert.deepEqual(await response.json(), {
    error: {
      code: "CUSTOM_ERROR",
      message: "Custom message."
    }
  });
});

/** @spec spec://common/INFRA-006-continuous-deployment#observability */
test("only the exact disconnected GET signal is classified as a cancelled read", async t => {
  const logged = t.mock.method(console, "error", () => {});
  t.mock.method(console, "info", () => {});
  const aborted = Object.assign(new Error("closed"), { name: "ResponseAborted" });
  const read = new Request("https://example.test/players", { signal: AbortSignal.abort(aborted) });
  const handler = withApiHandler(async (_request: Request, reason: unknown) => { throw reason; });
  const closed = await handler(read, read.signal.reason);
  assert.equal(closed.status, 499);
  assert.equal(await closed.text(), "");
  assert.equal(closed.headers.get("Cache-Control"), "private, no-store");
  assert.equal(logged.mock.callCount(), 0);
  assert.equal((await handler(read, new DOMException("dependency", "AbortError"))).status, 500);
  assert.equal((await handler(new Request(read.url), aborted)).status, 500);
  const post = new Request(read.url, { method: "POST", signal: read.signal });
  assert.equal((await handler(post, post.signal.reason)).status, 500);
  assert.equal(logged.mock.callCount(), 3);
});
