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
  await assert.rejects(endQaSession(sample.value, async () => new Response(null, { status: 500 })), /logout failed/);
});
