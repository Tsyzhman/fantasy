/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity */
export type PublicProfile = {
  id: number;
  name: string;
  birthDate?: { utcTime?: string };
  recentMatches?: unknown[];
  firstSeasonStats?: { shotmap?: unknown[] };
};

export function parsePublicPlayerPage(html: string, id: bigint): PublicProfile {
  const script = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s)?.[1];
  if (!script) throw new Error("Missing public player page data");
  const player = JSON.parse(script)?.props?.pageProps?.data;
  if (String(player?.id) !== String(id) || typeof player.name !== "string" || !player.name.trim())
    throw new Error("Unexpected public player identity");
  return player;
}

export class PlayerPageUnavailable extends Error {}
export class PlayerPageNotFound extends PlayerPageUnavailable {}

export async function readPublicPlayerPage(id: bigint, read = fetch, deadline?: AbortSignal) {
  if (id <= 0n || id > 999999999n) throw new Error("Invalid FotMob player ID");
  const requested = "https://www.fotmob.com/players/" + id;
  const timeout = AbortSignal.timeout(9000);
  const response = await read(requested, {
    signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout, cache: "no-store"
  });
  // Only an exact, direct miss is local to one player. A redirect, challenge
  // or request to back off must still stop the entire recovery pass.
  if (response.status === 404 && response.url === requested && !response.redirected &&
      !response.headers.has("retry-after") && !response.headers.has("cf-mitigated")) {
    await response.body?.cancel();
    throw new PlayerPageNotFound("Public player page HTTP 404");
  }
  const url = URL.canParse(response.url) ? new URL(response.url) : null;
  if (!response.ok || !url || url.origin !== "https://www.fotmob.com" || url.username || url.password ||
      !url.pathname.startsWith("/players/") || url.pathname.split("/")[2] !== String(id) || !response.body
      || !response.headers.get("content-type")?.includes("text/html")) {
    await response.body?.cancel();
    throw new PlayerPageUnavailable("Public player page HTTP " + response.status);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 2 * 1024 * 1024) throw new PlayerPageUnavailable("Oversized public player page");
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  try {
    return parsePublicPlayerPage(Buffer.concat(chunks).toString("utf8"), id);
  } catch {
    throw new PlayerPageUnavailable("Unverified public player page");
  }
}
