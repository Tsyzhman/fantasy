/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun */

const origin = "https://sportlab.fun";
const builderPath = "/sportsru/builder";
const maximumPageBytes = 4 * 1024 * 1024;
const requestTimeoutMs = 20_000;

export const sportLabLeagueKeys: ReadonlyMap<bigint, string> = new Map([
  [63n, "rpl"], [47n, "epl"], [48n, "chm"], [87n, "lal"], [54n, "bun"], [55n, "ser"],
  [53n, "lig"], [57n, "ned"], [61n, "por"], [71n, "tur"], [42n, "ucl"], [73n, "uel"]
]);

export type SportLabFunForecast = {
  providerSeasonId: string;
  tours: Array<{ tourId: string; pointsByProviderPlayerId: Record<string, number> }>;
};

type Credentials = { email: string; password: string };

export async function sportLabFunSession(credentials: Credentials, request = fetch) {
  const login = await request(`${origin}/api/auth/login`, {
    method: "POST",
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeoutMs),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin,
      referer: `${origin}/login?next=${encodeURIComponent(builderPath)}`
    },
    body: JSON.stringify({ ...credentials, next: builderPath })
  });
  if (!login.ok) {
    await login.body?.cancel();
    throw new Error(`SportLab sign-in returned HTTP ${login.status}.`);
  }
  const result = record(parseJson(await boundedBody(login, 16 * 1024)));
  const cookie = login.headers.getSetCookie().map((entry) => entry.split(";", 1)[0]).join("; ");
  if (result?.ok !== true || !cookie) throw new Error("SportLab did not establish a session.");

  return async (league: string) => {
    const url = new URL(builderPath, origin);
    url.searchParams.set("league", league);
    const response = await request(url, {
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
      headers: { accept: "text/html", cookie }
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`SportLab builder returned HTTP ${response.status}.`);
    }
    return parseSportLabFunPage(await boundedBody(response, maximumPageBytes), league);
  };
}

export function parseSportLabFunPage(html: string, league: string): SportLabFunForecast {
  // Next.js ships the builder's rendered data as JSON-encoded Flight chunks.
  // Join the chunks before reading rows because a chunk can end mid-record.
  const chunks: Buffer[] = [];
  for (const match of html.matchAll(/<script\b[^>]*>\s*self\.__next_f\.push\((\[[\s\S]*?\])\);?\s*<\/script>/gi)) {
    const packet = parseJson(match[1]);
    if (!Array.isArray(packet) || typeof packet[1] !== "string") continue;
    if (packet[0] === 1) chunks.push(Buffer.from(packet[1]));
    if (packet[0] === 3) chunks.push(Buffer.from(packet[1], "base64"));
  }

  const pools: Record<string, unknown>[] = [];
  for (const line of Buffer.concat(chunks).toString("utf8").split("\n")) {
    const match = /^[0-9a-f]+:([\[{].*)$/i.exec(line);
    if (!match) continue;
    const pending = [parseJson(match[1])];
    while (pending.length) {
      const item = pending.pop();
      if (Array.isArray(item)) {
        for (const value of item) pending.push(value);
        continue;
      }
      const value = record(item);
      if (!value) continue;
      if (value.league === league && "snapshotKey" in value && Array.isArray(value.tours) && Array.isArray(value.rows)) {
        pools.push(value);
        continue;
      }
      for (const child of Object.values(value)) pending.push(child);
    }
  }

  if (pools.length !== 1) throw new Error("SportLab did not identify one forecast pool for the requested league.");
  const pool = pools[0];
  const snapshotKey = typeof pool.snapshotKey === "string" ? parseJson(pool.snapshotKey) : undefined;
  const providerSeasonId = Array.isArray(snapshotKey) ? numericId(snapshotKey[0]) : null;
  const sourceTours = pool.tours as unknown[];
  const players = pool.rows as unknown[];
  if (!providerSeasonId || sourceTours.length === 0 || players.length === 0) {
    throw new Error("SportLab returned an incomplete forecast pool.");
  }

  const tourIds = new Set<string>();
  const tours = sourceTours.map((value) => {
    const tourId = numericId(record(value)?.tourId);
    if (!tourId || tourIds.has(tourId)) throw new Error("SportLab returned a missing or duplicate tour ID.");
    tourIds.add(tourId);
    return { tourId, pointsByProviderPlayerId: {} as Record<string, number> };
  });
  const playerIds = new Set<string>();
  for (const item of players) {
    const player = record(item);
    const id = numericId(player?.id);
    const points = player?.pts;
    if (!id || playerIds.has(id) || !Array.isArray(points) || points.length > tours.length) {
      throw new Error("SportLab returned an invalid player forecast row.");
    }
    playerIds.add(id);
    for (const [index, score] of points.entries()) {
      if (score === null) continue;
      if (typeof score !== "number" || !Number.isFinite(score)) throw new Error("SportLab returned invalid forecast points.");
      tours[index].pointsByProviderPlayerId[id] = score;
    }
  }
  return { providerSeasonId, tours };
}

function numericId(value: unknown) {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === "string" && /^[1-9]\d{0,19}$/.test(id) ? id : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

async function boundedBody(response: Response, maxBytes: number) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return parts.join("") + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("SportLab response exceeded the size limit.");
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
