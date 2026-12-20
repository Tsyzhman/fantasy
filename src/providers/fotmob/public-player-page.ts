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

export async function readPublicPlayerPage(id: bigint, read = fetch) {
  if (id <= 0n || id > 999999999n) throw new Error("Invalid FotMob player ID");
  const response = await read("https://www.fotmob.com/players/" + id, {
    signal: AbortSignal.timeout(9000), cache: "no-store"
  });
  const url = new URL(response.url);
  if (!response.ok || url.origin !== "https://www.fotmob.com"
      || url.pathname.split("/")[2] !== String(id) || !response.body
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
      if (length > 2 * 1024 * 1024) throw new Error("Oversized public player page");
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  return parsePublicPlayerPage(Buffer.concat(chunks).toString("utf8"), id);
}
