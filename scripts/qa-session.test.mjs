// @spec spec://common/PROP-002-editorial-sport-design#checklist
import assert from "node:assert/strict";
import test from "node:test";
import { endQaSession, qaSessionToken } from "./qa-session.mjs";

const sample = { name: "fantasy_session", domain: "fantasy.tsyzhman.ru", path: "/", secure: true, value: "x".repeat(43) };

test("only the production browser session is eligible for masking", () => {
  assert.equal(qaSessionToken({ cookies: [sample] }), sample.value);
  for (const bad of [[], [sample, sample], [{ ...sample, domain: "example.com" }], [{ ...sample, secure: false }], [{ ...sample, value: "bad\nvalue" }]]) {
    assert.throws(() => qaSessionToken({ cookies: bad }), /QA session/);
  }
});

test("logout stays on the production origin and requires a confirmed result", async () => {
  await endQaSession(sample.value, async (url, options) => {
    assert.equal(url, "https://fantasy.tsyzhman.ru/api/auth/logout");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.cookie, "fantasy_session=" + sample.value);
    return Response.json({ ok: true });
  });
  await assert.rejects(endQaSession(sample.value, async () => Response.json({ ok: false })), /logout failed/);
  await assert.rejects(endQaSession(sample.value, async () => new Response(null, { status: 500 }), async () => {}), /logout failed/);
});

test("session cleanup retries only transient failures with a new timeout on the same origin", async () => {
  const delays = [], attempts = [];
  await endQaSession(sample.value, async (url, options) => {
    attempts.push({ url, options });
    if (attempts.length === 1) throw Error("fetch timeout");
    if (attempts.length === 2) return new Response(null, { status: 502 });
    return Response.json({ ok: true });
  }, async ms => delays.push(ms));
  assert.deepEqual(delays, [500, 2000]);
  assert.equal(new Set(attempts.map(a => a.options.signal)).size, 3);
  assert.ok(attempts.every(a => a.url === "https://fantasy.tsyzhman.ru/api/auth/logout" && a.options.redirect === "error"));
  let calls = 0;
  await assert.rejects(endQaSession(sample.value, async () => {
    calls++;
    return new Response(null, { status: 403 });
  }, async () => {}), /QA logout failed/);
  assert.equal(calls, 1);
});

test("persistent transport failure is bounded and does not expose its original message", async () => {
  let calls = 0;
  await assert.rejects(endQaSession(sample.value, async () => {
    calls++;
    throw Error(sample.value);
  }, async () => {}), { message: "QA logout failed" });
  assert.equal(calls, 3);
});
