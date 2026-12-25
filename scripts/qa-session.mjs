// @spec spec://common/PROP-002-editorial-sport-design#checklist
import { readFile, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const origin = "https://fantasy.tsyzhman.ru";
const state = "output/playwright-auth/qa-user.json";

export function qaSessionToken(data) {
  const matches = data?.cookies?.filter(c => c.name === "fantasy_session" && c.domain === new URL(origin).hostname && c.path === "/");
  if (matches?.length !== 1 || !matches[0].secure || !/^[A-Za-z0-9_-]{43}$/.test(matches[0].value)) {
    throw new Error("Missing or unexpected QA session");
  }
  return matches[0].value;
}

// The server removes only this token with deleteMany, so a lost reply is
// safe to retry. Never log the fetch error or forward the cookie on redirects.
export async function endQaSession(token, request = fetch, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (const delay of [0, 500, 2_000]) {
    if (delay) await wait(delay);
    try {
      const response = await request(origin + "/api/auth/logout", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { cookie: "fantasy_session=" + token, origin, "user-agent": "fantasy-production-browser-smoke/logout" }
      });
      if (response.ok) {
        if ((await response.json()).ok === true) return;
        break;
      }
      await response.body?.cancel();
      if (![408, 500, 502, 503, 504].includes(response.status)) break;
    } catch {
      // A transport failure can also occur while reading the response body.
    }
  }
  throw new Error("QA logout failed");
}

async function main(mode) {
  if (process.env.GITHUB_ACTIONS !== "true" || !["mask", "logout"].includes(mode)) throw new Error("CI only");
  let raw;
  try {
    raw = await readFile(state, "utf8");
  } catch (error) {
    if (mode === "logout" && error.code === "ENOENT") return;
    throw error;
  }
  const token = qaSessionToken(JSON.parse(raw));
  if (mode === "mask") {
    // Register the generated credential with the runner before Playwright
    // can include request headers in failure and retry diagnostics.
    process.stdout.write("::add-mask::" + token + "\n");
    return;
  }
  try {
    await endQaSession(token);
    console.log("QA session closed.");
  } finally {
    await unlink(state);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(() => {
    // Parser and network errors can include the original request.
    console.error("Could not protect or close the QA session.");
    process.exitCode = 1;
  });
}
