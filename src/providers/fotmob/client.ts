import { setTimeout as delay } from "node:timers/promises";
import { fetchPublishedCalendar } from "./published-calendar";
import { mockFotMobFixtures, mockFotMobLeague, mockFotMobTeams } from "./mock-data";
import { createXMasHeader, xMasSigningPath } from "./signing";
import type { FotMobFixture, FotMobFixtureDetails, FotMobLeague, FotMobPlayer, FotMobPlayerSeasonAggregate, FotMobTeam } from "./types";

import { createLogger } from "@/lib/logger";

const logger = createLogger("fotmob-client");

export interface FotMobClient {
  getLeague(leagueId: string, season?: string): Promise<FotMobLeague>;
  getTeams(leagueId: string, season?: string): Promise<FotMobTeam[]>;
  getFixtures(leagueId: string, season?: string): Promise<FotMobFixture[]>;
  getFixtureDetails(fixtureId: string): Promise<FotMobFixtureDetails>;
  getKnownMatchPage?(fixtureId: string): Promise<unknown>;
  getPublishedCalendar?: typeof fetchPublishedCalendar;
  getPlayer(playerId: string): Promise<FotMobPlayer>;
  getPlayerSeasonAggregates?(playerId: string): Promise<FotMobPlayerSeasonAggregate[]>;
}

export class FotMobFixtureDetailsUnavailableError extends Error {
  constructor(
    readonly fixtureId: string,
    readonly reason: string
  ) {
    super(`FotMob matchDetails unavailable for ${fixtureId}: ${reason}`);
    this.name = "FotMobFixtureDetailsUnavailableError";
  }
}

export class MockFotMobClient implements FotMobClient {
  async getLeague() {
    return mockFotMobLeague;
  }

  async getTeams() {
    return mockFotMobTeams;
  }

  async getFixtures() {
    return mockFotMobFixtures.map(({ playerStats: _playerStats, ...fixture }) => fixture);
  }

  async getFixtureDetails(fixtureId: string) {
    const fixture = mockFotMobFixtures.find((item) => item.id === fixtureId);
    if (!fixture) throw new Error(`Mock FotMob fixture not found: ${fixtureId}`);
    return { ...fixture, raw: fixture };
  }

  async getPlayer(playerId: string) {
    const player = mockFotMobTeams.flatMap((team) => team.players).find((item) => item.id === playerId);
    if (!player) throw new Error(`Mock FotMob player not found: ${playerId}`);
    return player;
  }

  async getPlayerSeasonAggregates() {
    return [];
  }
}

type JsonRecord = Record<string, unknown>;

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export class UnofficialFotMobClient implements FotMobClient {
  /** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
   * The bounded history pass owns its own client. Its optional deadline also
   * covers waiting, build discovery and confirmation of a referenced game. */
  constructor(private readonly pageSignal?: AbortSignal) {}

  private readonly denied = new Map<string, FotMobAccessError>();
  protected readonly baseUrl = process.env.MACHETE_FOTMOB_BASE_URL || "https://www.fotmob.com/api";
  protected readonly siteUrl = process.env.MACHETE_FOTMOB_SITE_URL || "https://www.fotmob.com";
  readonly getPublishedCalendar = this.baseUrl === "https://www.fotmob.com/api" && this.siteUrl === "https://www.fotmob.com"
    ? fetchPublishedCalendar : undefined;
  protected readonly ccode3 = process.env.MACHETE_FOTMOB_CCODE3 || "GBR";
  protected readonly timezone = process.env.MACHETE_FOTMOB_TIMEZONE || "Europe/London";
  protected readonly requestTimeoutMs = integerEnv("MACHETE_FOTMOB_REQUEST_TIMEOUT_MS", 20_000, { min: 1 });
  protected readonly unsignedMaxAttempts = integerEnv("MACHETE_FOTMOB_UNSIGNED_ATTEMPTS", 3, { min: 1 });
  protected readonly apiMaxAttempts = integerEnv("MACHETE_FOTMOB_API_ATTEMPTS", 5, { min: 1 });
  protected readonly retryBaseDelayMs = integerEnv("MACHETE_FOTMOB_RETRY_BASE_DELAY_MS", 750, { min: 0 });
  protected readonly rateLimitRetryBaseDelayMs = integerEnv("MACHETE_FOTMOB_RATE_LIMIT_RETRY_BASE_DELAY_MS", 3_000, { min: 0 });
  protected readonly retryJitterMs = integerEnv("MACHETE_FOTMOB_RETRY_JITTER_MS", 500, { min: 0 });
  // Minimum spacing between requests, useful when looping many fixtures.
  // Override via MACHETE_FOTMOB_REQUEST_INTERVAL_MS. Default 1500ms is safe
  // for long worker runs; set 0 explicitly to disable throttling.
  protected readonly requestIntervalMs = integerEnv("MACHETE_FOTMOB_REQUEST_INTERVAL_MS", 1500, { min: 0 });
  private lastRequestAt = 0;
  private cachedBuildId: string | null = null;
  private buildIdInflight: Promise<string> | null = null;
  // Optional cookie passthrough for /api/data/playerData and /api/data/matchDetails,
  // which are gated by Cloudflare Turnstile. We don't need them for
  // getFixtureDetails (handled via the unsigned /_next/data/.../playbyplay path),
  // but getPlayer still hits the signed endpoint.
  protected readonly cookieHeader = process.env.MACHETE_FOTMOB_COOKIE || "";

  // Endpoints that require the x-mas signature + Turnstile cookie.
  private static readonly SIGNED_PATHS = ["/data/matchDetails", "/data/playerData"];

  async getLeague(leagueId: string, season?: string): Promise<FotMobLeague> {
    const requestSeason = fotMobRequestSeason(leagueId, season);
    const payload = await this.getJson("/data/leagues", {
      id: leagueId,
      ccode3: this.ccode3,
      ...(requestSeason ? { season: requestSeason } : {})
    });
    const data = asRecord(payload);
    const details = asRecord(data.details);

    return {
      id: stringValue(details.id) ?? leagueId,
      name: stringValue(details.name) ?? "FotMob league",
      country: stringValue(details.country),
      season: stringValue(details.selectedSeason) ?? (leagueId === "77" ? requestSeason : season),
      logoUrl: leagueLogoUrl(stringValue(details.id) ?? leagueId)
    };
  }

  async getTeams(leagueId: string, season?: string): Promise<FotMobTeam[]> {
    const requestSeason = fotMobRequestSeason(leagueId, season);
    const leaguePayload = await this.getJson("/data/leagues", {
      id: leagueId,
      ccode3: this.ccode3,
      ...(requestSeason ? { season: requestSeason } : {})
    });
    const league = asRecord(leaguePayload);
    const tableTeams = extractLeagueTeamsFromLeaguePayload(league, { leagueId, season: requestSeason ?? season });
    const teams: FotMobTeam[] = [];

    for (const tableTeam of tableTeams) {
      if (!tableTeam.id) continue;
      const teamPayload = await this.getJson("/data/teams", {
        id: tableTeam.id,
        ccode3: this.ccode3
      });
      teams.push(normalizeTeam(teamPayload, leagueId, tableTeam));
    }

    return teams;
  }

  async getFixtures(leagueId: string, season?: string): Promise<FotMobFixture[]> {
    const requestSeason = fotMobRequestSeason(leagueId, season);
    const leaguePayload = await this.getJson("/data/leagues", {
      id: leagueId,
      ccode3: this.ccode3,
      ...(requestSeason ? { season: requestSeason } : {})
    });
    const leagueFixtures = asRecord(asRecord(leaguePayload).fixtures).allMatches;
    if (Array.isArray(leagueFixtures)) {
      const normalized = normalizeFixtures(leagueFixtures, leagueId);
      // The league payload includes round numbers while /data/fixtures omits
      // them. Round-aware projections must use this richer source whenever it
      // is available.
      if (normalized.length > 0) return normalized;
    }

    const fallbackPayload = await this.getJson("/data/fixtures", {
      id: leagueId,
      ccode3: this.ccode3,
      timezone: this.timezone,
      ...(requestSeason ? { season: requestSeason } : {})
    });

    return Array.isArray(fallbackPayload) ? normalizeFixtures(fallbackPayload, leagueId) : [];
  }

  async getFixtureDetails(fixtureId: string): Promise<FotMobFixtureDetails> {
    // The Next.js page-data endpoint /_next/data/{buildId}/match/{matchId}/playbyplay.json
    // returns the EXACT match we ask for — by matchId in the URL path, not via
    // a slug redirect — and ships the same content shape as the signed
    // /api/data/matchDetails endpoint (general, header, content.{matchFacts,
    // playerStats, shotmap, stats, lineup, ...}). It is edge-cached at
    // CloudFront and requires neither x-mas signature nor a Turnstile cookie.
    const summaryPayload = await this.getJson("/data/match", { id: fixtureId });
    if (isEmptyRecord(summaryPayload)) {
      throw new FotMobFixtureDetailsUnavailableError(fixtureId, "empty payload");
    }

    const fixture = normalizeFixture(summaryPayload, stringValue(asRecord(summaryPayload).leagueId) ?? "");
    if (!fixture) {
      throw new FotMobFixtureDetailsUnavailableError(fixtureId, "payload could not be normalized");
    }

    if (fixture.id !== fixtureId) throw new FotMobFixtureDetailsUnavailableError(fixtureId, "summary id mismatch");
    const validated = await this.getKnownMatchPage(fixtureId);

    return {
      ...fixture,
      playerStats: [],
      raw: validated
    };
  }

  // Match pages are already independently addressed by ID. They never
  // establish which fixtures or players belong to the full season.
  async getKnownMatchPage(matchId: string) {
    if (!/^[1-9]\d*$/.test(matchId)) throw new Error("Invalid FotMob match ID");
    return validatedMatchDetailsPayload(matchId, await this.fetchMatchPlayByPlay(matchId), "playbyplay");
  }

  private async fetchMatchPlayByPlay(matchId: string): Promise<unknown> {
    const buildId = await this.getBuildId();
    try {
      return await this.fetchPlayByPlayWithBuildId(matchId, buildId);
    } catch (error) {
      if (isStaleBuildIdError(error)) {
        const refreshed = await this.getBuildId({ force: true });
        if (refreshed !== buildId) return this.fetchPlayByPlayWithBuildId(matchId, refreshed);
        // The CDN can serve an old homepage even after the deployment has
        // changed. Read the same page's server-rendered JSON once. Never
        // take this path on an access denial, rate limit or malformed data.
        return this.readUpdatedMatchPage(matchId, buildId);
      }
      throw error;
    }
  }

  /** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
  private async readUpdatedMatchPage(matchId: string, staleBuildId: string) {
    const html = await this.fetchUnsignedText(`${this.siteUrl}/match/${matchId}/playbyplay`);
    const script = /<script\b[^>]*\sid=["']__NEXT_DATA__["'][^>]*>([^<]*)<\/script>/i.exec(html);
    if (!script) throw new FotMobFixtureDetailsUnavailableError(matchId, "Missing match page JSON");
    const document = asRecord(JSON.parse(script[1]));
    const build = document.buildId;
    if (document.page !== "/match/[matchId]/playbyplay" || asRecord(document.query).matchId !== matchId ||
        typeof build !== "string" || !/^[\w-]{1,128}$/.test(build) || build === staleBuildId) {
      throw new FotMobFixtureDetailsUnavailableError(matchId, "Unverified match page or unchanged build");
    }
    const page = validatedMatchDetailsPayload(matchId, asRecord(document.props).pageProps, "playbyplay HTML");
    if (this.cachedBuildId === staleBuildId) this.cachedBuildId = build;
    return page;
  }

  private async fetchPlayByPlayWithBuildId(matchId: string, buildId: string): Promise<unknown> {
    const url = `${this.siteUrl}/_next/data/${buildId}/match/${matchId}/playbyplay.json`;
    const text = await this.fetchUnsignedText(url);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new FotMobFixtureDetailsUnavailableError(
        matchId,
        `next-data playbyplay returned non-JSON: ${(error as Error).message}`
      );
    }
    const pageProps = asRecord(asRecord(parsed).pageProps);
    if (Object.keys(pageProps).length === 0) {
      throw new FotMobFixtureDetailsUnavailableError(matchId, "next-data playbyplay missing pageProps");
    }
    return pageProps;
  }

  private async getBuildId(options: { force?: boolean } = {}): Promise<string> {
    if (options.force) this.cachedBuildId = null;
    if (this.cachedBuildId) return this.cachedBuildId;
    if (!this.buildIdInflight) {
      this.buildIdInflight = this.fetchBuildId().finally(() => { this.buildIdInflight = null; });
    }
    this.cachedBuildId = await this.buildIdInflight;
    return this.cachedBuildId;
  }

  private async fetchBuildId(): Promise<string> {
    const html = await this.fetchUnsignedText(this.siteUrl);
    const match = html.match(/"buildId":"([^"]+)"/);
    if (!match?.[1] || !/^[\w-]{1,128}$/.test(match[1])) {
      throw new Error("FotMob homepage did not include a buildId — unable to use Next.js data endpoint.");
    }
    return match[1];
  }

  private async fetchUnsignedText(url: string): Promise<string> {
    const resource = url === this.siteUrl ? "homepage" : "playbyplay";
    const denied = this.denied.get(resource);
    if (denied) throw denied;
    const maxAttempts = this.unsignedMaxAttempts;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        this.pageSignal?.throwIfAborted();
        await this.throttle(this.pageSignal);
        this.pageSignal?.throwIfAborted();
        const timeout = AbortSignal.timeout(this.requestTimeoutMs);
        const response = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
            Accept: "application/json, text/plain, */*",
            "Accept-Language": "en-US,en;q=0.9",
            Referer: this.siteUrl
          },
          signal: this.pageSignal ? AbortSignal.any([this.pageSignal, timeout]) : timeout
        });

        if (!response.ok) await response.body?.cancel().catch(() => undefined);
        if (response.status === 404) {
          throw new NextDataNotFoundError(url);
        }
        if (response.status === 401 || response.status === 403 || response.status === 429) {
          throw new FotMobAccessError(resource, response.status);
        }
        if (!response.ok) {
          throw new Error(`FotMob next-data request failed with ${response.status} ${response.statusText} for ${url}`);
        }
        return await response.text();
      } catch (error) {
        if (error instanceof FotMobAccessError) {
          this.denied.set(resource, error);
          throw error;
        }
        this.pageSignal?.throwIfAborted();
        if (error instanceof NextDataNotFoundError) throw error;
        lastError = error;
        if (attempt === maxAttempts - 1) break;
        logger.warn("Retrying FotMob next-data request.", { url, attempt: attempt + 1, maxAttempts, error });
        await delay(retryDelay(this.retryBaseDelayMs, attempt, this.retryJitterMs), undefined, { signal: this.pageSignal });
      }
    }
    throw lastError instanceof Error ? lastError : new Error("FotMob next-data request failed.");
  }

  async getPlayer(playerId: string): Promise<FotMobPlayer> {
    const payload = await this.getJson("/data/playerData", { id: playerId });
    const data = asRecord(payload);
    const primaryTeam = asRecord(data.primaryTeam);
    const playerInformation = asRecord(data.playerInformation);

    return {
      id: playerId,
      teamId: stringValue(primaryTeam.teamId) ?? "",
      name: stringValue(data.name) ?? stringValue(playerInformation.name) ?? `FotMob player ${playerId}`,
      position: stringValue(playerInformation.positionDescription) ?? stringValue(data.positionDescription),
      age: numberValue(playerInformation.age),
      nationality: stringValue(playerInformation.country),
      height: formatHeight(numberValue(playerInformation.height)),
      foot: stringValue(playerInformation.foot),
      photoUrl: playerPhotoUrl(playerId),
      raw: payload
    };
  }

  async getPlayerSeasonAggregates(playerId: string): Promise<FotMobPlayerSeasonAggregate[]> {
    const payload = await this.getJson("/data/playerData", { id: playerId });
    const player = asRecord(payload);
    const senior = asRecord(asRecord(asRecord(player.careerHistory).careerItems).senior);
    if (stringValue(player.id ?? player.playerId) !== playerId || !Array.isArray(senior.seasonEntries)) {
      throw new Error("FotMob player archive identity or season list missing");
    }
    return extractPlayerSeasonAggregates(payload, playerId);
  }

  protected async getJson(path: string, params: Record<string, string | number | undefined>): Promise<unknown> {
    const denied = this.denied.get(path);
    if (denied) throw denied;
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const needsSigning = UnofficialFotMobClient.SIGNED_PATHS.some((signed) => path.startsWith(signed));
    const headers: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://www.fotmob.com/"
    };
    if (needsSigning) {
      headers["x-mas"] = createXMasHeader(xMasSigningPath(url));
    }
    if (this.cookieHeader) {
      headers.Cookie = this.cookieHeader;
    }

    const maxAttempts = this.apiMaxAttempts;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await this.throttle();
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(this.requestTimeoutMs) });

        if ([401, 403, 429].includes(response.status)) {
          const body = await response.text();
          const challenge = body.match(/TURNSTILE_(?:SILENT|REQUIRED)|Verification required/i)?.[0];
          if (challenge) throw new TurnstileRequiredError(path, response.status, challenge);
          if (response.status !== 429) throw new FotMobAccessError(path, response.status);
          throw new RateLimitedError(response.status);
        }

        if (!response.ok) {
          throw new Error(`FotMob request failed with ${response.status} ${response.statusText}`);
        }

        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          throw new Error(`FotMob returned ${contentType || "non-JSON"} for ${path}.`);
        }

        const data = await response.json();
        const record = asRecord(data);
        if (record.code === "TURNSTILE_REQUIRED" || record.code === "TURNSTILE_SILENT" || record.error === "Verification required") {
          throw new TurnstileRequiredError(path, response.status, String(record.code ?? "Verification required"));
        }

        return data;
      } catch (error) {
        lastError = error;
        if (error instanceof FotMobAccessError) {
          this.denied.set(path, error);
          throw error;
        }
        if (attempt === maxAttempts - 1) break;
        const isRateLimit = error instanceof RateLimitedError;
        logger.warn("Retrying FotMob API request.", { path, attempt: attempt + 1, maxAttempts, rateLimited: isRateLimit, error });
        await wait(retryDelay(isRateLimit ? this.rateLimitRetryBaseDelayMs : this.retryBaseDelayMs, attempt, this.retryJitterMs));
      }
    }

    throw lastError instanceof Error ? lastError : new Error("FotMob request failed.");
  }

  private async throttle(signal?: AbortSignal): Promise<void> {
    if (this.requestIntervalMs <= 0) return;
    const now = Date.now();
    const earliestNext = this.lastRequestAt + this.requestIntervalMs;
    if (now < earliestNext) {
      const jitter = Math.floor(Math.random() * 300);
      await delay(earliestNext - now + jitter, undefined, { signal });
    }
    this.lastRequestAt = Date.now();
  }
}

export class FotMobAccessError extends Error {
  constructor(readonly path: string, readonly status: number, challenge?: string) {
    const reason = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : status === 429 ? "Too Many Requests" : "verification";
    super(`FotMob request failed with ${status} ${reason} for ${path}${challenge ? " (" + challenge + ")" : ""}. Check the configured provider access.`);
    this.name = "FotMobAccessError";
  }
}

export class RateLimitedError extends Error {
  constructor(readonly status: number) {
    super(`FotMob rate-limited the request with ${status}`);
    this.name = "RateLimitedError";
  }
}

export class TurnstileRequiredError extends FotMobAccessError {
  constructor(path: string, status = 403, challenge = "TURNSTILE_REQUIRED") {
    super(path, status, challenge);
    this.name = "TurnstileRequiredError";
  }
}

class NextDataNotFoundError extends Error {
  constructor(readonly url: string) {
    super(`FotMob next-data 404: ${url}`);
    this.name = "NextDataNotFoundError";
  }
}

function isStaleBuildIdError(error: unknown): boolean {
  return error instanceof NextDataNotFoundError;
}

export function validatedMatchDetailsPayload(fixtureId: string, payload: unknown, source: string) {
  const record = asRecord(payload);
  const general = asRecord(record.general);
  const header = asRecord(record.header);
  const matchId = stringValue(general.matchId) ?? stringValue(header.matchId) ?? stringValue(record.matchId) ?? stringValue(record.id);

  if (matchId !== fixtureId) {
    throw new FotMobFixtureDetailsUnavailableError(fixtureId, `${source} payload id mismatch: ${matchId ?? "missing"}`);
  }

  if (!hasDetailedMatchContent(record)) {
    throw new FotMobFixtureDetailsUnavailableError(fixtureId, `${source} payload missing detailed match content`);
  }

  return payload;
}

function hasDetailedMatchContent(payload: JsonRecord) {
  const content = asRecord(payload.content);
  return ["playerStats", "shotmap", "lineup", "stats", "matchFacts"].some((key) => content[key] !== undefined);
}

export class RealFotMobClient implements FotMobClient {
  private readonly baseUrl = process.env.MACHETE_FOTMOB_BASE_URL;
  private readonly apiKey = process.env.MACHETE_FOTMOB_API_KEY;

  async getLeague(): Promise<FotMobLeague> {
    return this.unconfigured();
  }

  async getTeams(): Promise<FotMobTeam[]> {
    return this.unconfigured();
  }

  async getFixtures(): Promise<FotMobFixture[]> {
    return this.unconfigured();
  }

  async getFixtureDetails(): Promise<FotMobFixtureDetails> {
    return this.unconfigured();
  }

  async getPlayer(): Promise<FotMobPlayer> {
    return this.unconfigured();
  }

  async getPlayerSeasonAggregates(): Promise<FotMobPlayerSeasonAggregate[]> {
    return this.unconfigured();
  }

  private unconfigured(): never {
    if (!this.baseUrl || !this.apiKey) {
      throw new Error("Real FotMob provider is not configured. Set MACHETE_FOTMOB_BASE_URL and MACHETE_FOTMOB_API_KEY for an approved data source.");
    }
    throw new Error("Real FotMob provider boundary exists, but no scraping or unofficial API implementation is included.");
  }
}

export function createFotMobClient(options: { pageSignal?: AbortSignal } = {}): FotMobClient {
  const mode = process.env.MACHETE_FOTMOB_PROVIDER_MODE;
  if (mode === "real") return new RealFotMobClient();
  if (mode === "unofficial") return new UnofficialFotMobClient(options.pageSignal);
  return new MockFotMobClient();
}

type FotMobTeamSummary = {
  id: string;
  name: string;
  shortName?: string;
};

type ExtractLeagueTeamsOptions = {
  leagueId?: string;
  season?: string;
};

export function extractLeagueTeamsFromLeaguePayload(payload: unknown, options: ExtractLeagueTeamsOptions = {}): FotMobTeamSummary[] {
  const league = asRecord(payload);
  const tableTeams = extractLeagueTableTeams(league);
  if (tableTeams.length > 0) return tableTeams;

  const fixtureTeams = extractLeagueFixtureTeams(league);
  if (options.leagueId === "77" && options.season === "2026" && fixtureTeams.length > 48) {
    logger.warn(`World Cup fallback extracted ${fixtureTeams.length} teams after placeholder filtering; review fixture payload shape.`, {
      leagueId: options.leagueId,
      season: options.season,
      teamCount: fixtureTeams.length
    });
  }

  return fixtureTeams;
}

function extractLeagueTableTeams(league: JsonRecord): FotMobTeamSummary[] {
  const tableBlocks = Array.isArray(league.table) ? league.table : [];
  for (const block of tableBlocks) {
    const data = asRecord(asRecord(block).data);
    const table = asRecord(data.table);
    const all = table.all;
    if (Array.isArray(all)) {
      return all
        .map((item) => {
          const team = asRecord(item);
          return {
            id: stringValue(team.id) ?? "",
            name: stringValue(team.name) ?? "",
            shortName: stringValue(team.shortName)
          };
        })
        .filter((team) => team.id && team.name);
    }
  }
  return [];
}

function extractLeagueFixtureTeams(payload: unknown): FotMobTeamSummary[] {
  const teams: FotMobTeamSummary[] = [];
  const indexesById = new Map<string, number>();
  const indexesByName = new Map<string, number>();

  function addTeam(value: unknown) {
    const record = asRecord(value);
    const rawId = stringValue(record.id) ?? stringValue(record.teamId) ?? "";
    const id = isNumericFotMobId(rawId) ? rawId : "";
    const name = stringValue(record.name) ?? stringValue(record.teamName);
    if (!name || is_placeholder_team(name)) return;

    const nameKey = normalizeTeamNameKey(name);
    if (id && indexesById.has(id)) return;
    if (!id && (!nameKey || indexesByName.has(nameKey))) return;

    const team = {
      id,
      name,
      shortName: stringValue(record.shortName)
    };

    const existingNameIndex = nameKey ? indexesByName.get(nameKey) : undefined;
    if (existingNameIndex !== undefined) {
      if (teams[existingNameIndex]?.id) return;
      if (id && !teams[existingNameIndex]?.id) indexesById.set(id, existingNameIndex);
      teams[existingNameIndex] = team;
      return;
    }

    if (id) indexesById.set(id, teams.length);
    if (nameKey && existingNameIndex === undefined) indexesByName.set(nameKey, teams.length);
    teams.push(team);
  }

  function addFixtureTeams(record: JsonRecord) {
    if ("home" in record && "away" in record) {
      addTeam(record.home);
      addTeam(record.away);
    }
    if ("homeTeam" in record && "awayTeam" in record) {
      addTeam(record.homeTeam);
      addTeam(record.awayTeam);
    }
  }

  function visit(value: unknown) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }

    const record = asRecord(value);
    addFixtureTeams(record);
    for (const nested of Object.values(record)) {
      visit(nested);
    }
  }

  visit(payload);
  return teams;
}

export function is_placeholder_team(name: unknown): boolean {
  const value = typeof name === "string" ? name.trim() : "";
  if (!value) return true;

  const normalized = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (/^(tbd|tba|to be decided|to be determined|unknown|placeholder|n\/a|na)$/.test(normalized)) return true;
  if (/^(winner|loser|runner up|runnerup)\s+(group\s+)?[a-z0-9]+$/.test(normalized)) return true;
  if (/^([a-z]\d+|\d+[a-z])$/.test(normalized)) return true;
  if (/^[wl]\d+$/.test(normalized)) return true;

  const cyrillic = value.toLowerCase();
  if (/(победител|группа|не\s*определ|будет\s*определ|заглушк)/i.test(cyrillic)) return true;

  return false;
}

function normalizeTeam(payload: unknown, leagueId: string, tableTeam: { id: string; name: string; shortName?: string }): FotMobTeam {
  const data = asRecord(payload);
  const details = asRecord(data.details);
  const teamId = stringValue(details.id) ?? tableTeam.id;

  return {
    id: teamId,
    leagueId,
    name: stringValue(details.name) ?? tableTeam.name,
    shortName: extractCompactTeamShortName(data, teamId) ?? stringValue(details.shortName) ?? tableTeam.shortName,
    country: stringValue(details.country),
    logoUrl: teamLogoUrl(teamId),
    players: extractSquadPlayers(data, teamId)
  };
}

function extractSquadPlayers(teamPayload: JsonRecord, teamId: string): FotMobPlayer[] {
  const squadContainer = asRecord(teamPayload.squad);
  const groups = Array.isArray(squadContainer.squad) ? squadContainer.squad : [];

  return groups.flatMap((group) => {
    const groupRecord = asRecord(group);
    if (groupRecord.title === "coach") return [];

    const members = Array.isArray(groupRecord.members) ? groupRecord.members : [];
    return members
      .map((member) => normalizeSquadMember(member, teamId))
      .filter((player): player is FotMobPlayer => player !== null);
  });
}

function normalizeSquadMember(member: unknown, teamId: string): FotMobPlayer | null {
  const data = asRecord(member);
  const id = stringValue(data.id);
  const name = stringValue(data.name);
  if (!id || !name) return null;

  const role = asRecord(data.role);
  const goals = numberValue(data.goals) ?? 0;
  const assists = numberValue(data.assists) ?? 0;
  const yellowCards = numberValue(data.ycards) ?? 0;
  const redCards = numberValue(data.rcards) ?? 0;
  const rating = numberValue(data.rating) ?? null;

  return {
    id,
    teamId,
    name,
    position: stringValue(data.positionIdsDesc) ?? stringValue(role.fallback),
    shirtNumber: numberValue(data.shirtNumber ?? data.shirt_number ?? data.number),
    age: numberValue(data.age),
    nationality: stringValue(data.cname) ?? stringValue(data.ccode),
    height: formatHeight(numberValue(data.height)),
    photoUrl: playerPhotoUrl(id),
    raw: data,
    seasonStat: {
      playerId: id,
      teamId,
      minutes: nullNumber(),
      rating,
      goals,
      assists,
      shots: 0,
      shotsOnTarget: 0,
      keyPasses: 0,
      tackles: 0,
      interceptions: 0,
      saves: 0,
      yellowCards,
      redCards
    }
  };
}

/**
 * FotMob exposes the human-readable short name in `details.shortName`, while
 * its compact fixture code (ARS, MUN, ZEN, ...) lives in `table.nextOpponent`.
 * Prefer only a space-free 2-5 character code belonging to the requested team.
 */
export function extractCompactTeamShortName(payload: unknown, teamId: string) {
  const root = asRecord(payload);
  const tables = Array.isArray(root.table) ? root.table : [];

  for (const table of tables) {
    const nextOpponent = asRecord(asRecord(table).nextOpponent);
    for (const fixture of Object.values(nextOpponent)) {
      if (!Array.isArray(fixture)) continue;
      for (const value of fixture) {
        const candidate = asRecord(value);
        if (stringValue(candidate.id) !== teamId) continue;
        const shortName = stringValue(candidate.shortName)?.trim();
        if (shortName && /^[\p{L}\p{N}]{2,5}$/u.test(shortName)) return shortName;
      }
    }
  }

  return undefined;
}

function normalizeFixture(payload: unknown, leagueId: string): FotMobFixture | null {
  const data = asRecord(payload);
  const id = stringValue(data.id);
  const home = asRecord(data.home);
  const away = asRecord(data.away);
  const homeTeamId = stringValue(home.id);
  const awayTeamId = stringValue(away.id);
  const status = asRecord(data.status);
  const statusScore = parseFixtureScore(stringValue(status.scoreStr));

  if (!id || !homeTeamId || !awayTeamId) return null;

  return {
    id,
    leagueId: stringValue(data.leagueId) ?? leagueId,
    homeTeamId,
    awayTeamId,
    kickoffAt: stringValue(status.utcTime) ?? stringValue(data.matchDate) ?? new Date(0).toISOString(),
    status: normalizeStatus(status),
    round: stringValue(data.round) ?? stringValue(data.roundName) ?? stringValue(data.roundLabel),
    homeScore: numberValue(data.homeScore) ?? numberValue(home.score) ?? statusScore?.home,
    awayScore: numberValue(data.awayScore) ?? numberValue(away.score) ?? statusScore?.away
  };
}

function parseFixtureScore(value: string | undefined) {
  const match = value?.match(/^\s*(\d+)\s*[-\u2013:]\s*(\d+)/);
  if (!match) return null;
  return { home: Number(match[1]), away: Number(match[2]) };
}

function normalizeFixtures(payloads: unknown[], leagueId: string) {
  return payloads.map((item) => normalizeFixture(item, leagueId)).filter((item): item is FotMobFixture => item !== null);
}

function normalizeStatus(status: JsonRecord): FotMobFixture["status"] {
  if (status.postponed === true || /postpon/i.test(String(asRecord(status.reason).long ?? status.reason))) return "POSTPONED";
  if (status.cancelled === true) return "CANCELLED";
  if (status.finished === true) return "FINISHED";
  if (status.started === true || status.ongoing === true) return "LIVE";
  return "SCHEDULED";
}

export function extractPlayerSeasonAggregates(payload: unknown, playerId: string): FotMobPlayerSeasonAggregate[] {
  const data = asRecord(payload);
  const senior = asRecord(asRecord(asRecord(data.careerHistory).careerItems).senior);
  const seasonEntries = Array.isArray(senior.seasonEntries) ? senior.seasonEntries : [];
  const rows: FotMobPlayerSeasonAggregate[] = [];

  for (const rawEntry of seasonEntries) {
    const entry = asRecord(rawEntry);
    const teamId = stringValue(entry.teamId);
    const season = stringValue(entry.seasonName) ?? stringValue(entry.season);
    if (!teamId || !season) continue;
    const teamName = stringValue(entry.team) ?? stringValue(entry.teamName) ?? null;
    const tournamentStats = Array.isArray(entry.tournamentStats) ? entry.tournamentStats : [];

    if (tournamentStats.length === 0) {
      rows.push(playerSeasonAggregateFromRecord({
        playerId,
        teamId,
        teamName,
        season,
        record: entry,
        competitionName: "All competitions",
        providerLeagueId: null,
        aggregateScope: "TEAM_SEASON",
        raw: rawEntry
      }));
      continue;
    }

    for (const rawTournament of tournamentStats) {
      const tournament = asRecord(rawTournament);
      if (tournament.isFriendly === true) continue;
      const record =
        tournamentStats.length === 1 && nullableInteger(tournament.assists) === null
          ? { ...tournament, assists: entry.assists }
          : tournament;
      rows.push(playerSeasonAggregateFromRecord({
        playerId,
        teamId,
        teamName,
        season,
        record,
        competitionName:
          stringValue(tournament.leagueName) ??
          stringValue(tournament.tournamentName) ??
          stringValue(tournament.name) ??
          "Unknown competition",
        providerLeagueId:
          stringValue(tournament.leagueId) ??
          stringValue(tournament.tournamentId) ??
          null,
        aggregateScope: "LEAGUE",
        raw: rawTournament
      }));
    }
  }

  return rows;
}

function playerSeasonAggregateFromRecord(input: {
  playerId: string;
  teamId: string;
  teamName: string | null;
  season: string;
  record: JsonRecord;
  competitionName: string;
  providerLeagueId: string | null;
  aggregateScope: "LEAGUE" | "TEAM_SEASON";
  raw: unknown;
}): FotMobPlayerSeasonAggregate {
  return {
    playerId: input.playerId,
    teamId: input.teamId,
    teamName: input.teamName,
    season: normalizeFotMobSeason(input.season),
    providerLeagueId: validProviderLeagueId(input.providerLeagueId),
    competitionName: input.competitionName,
    aggregateScope: input.aggregateScope,
    appearances: nullableInteger(input.record.appearances),
    starts: nullableInteger(input.record.starts),
    minutes: nullableInteger(input.record.minutes),
    goals: nullableInteger(input.record.goals),
    assists: nullableInteger(input.record.assists),
    yellowCards: nullableInteger(input.record.yellowCards),
    redCards: nullableInteger(input.record.redCards),
    raw: input.raw
  };
}

function validProviderLeagueId(value: string | null) {
  if (!value || value === "-1" || value === "0") return null;
  return value;
}

function nullableInteger(value: unknown) {
  const number = numberValue(value);
  return number === undefined || number < 0 ? null : Math.round(number);
}

function normalizeFotMobSeason(season: string) {
  const match = season.match(/^(\d{4})\/(\d{2})$/);
  if (!match) return season;
  return `${match[1]}/20${match[2]}`;
}

function fotMobRequestSeason(leagueId: string, season: string | undefined) {
  if (leagueId === "77") return fotMobWorldCupSeason(season);
  return season ? normalizeFotMobSeason(season) : undefined;
}

function fotMobWorldCupSeason(season: string | undefined) {
  if (!season) return "2026";
  const years = season.match(/\d{4}/g);
  return years?.length ? years[years.length - 1] : season;
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function isEmptyRecord(value: unknown): boolean {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.keys(value as JsonRecord).length === 0;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isNumericFotMobId(value: string) {
  return /^\d+$/.test(value.trim());
}

function normalizeTeamNameKey(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nullNumber(): number | null {
  return null;
}

function formatHeight(heightCm: number | undefined) {
  return heightCm ? `${heightCm} cm` : undefined;
}

function teamLogoUrl(teamId: string) {
  return `https://images.fotmob.com/image_resources/logo/teamlogo/${teamId}.png`;
}

function leagueLogoUrl(leagueId: string) {
  return `https://images.fotmob.com/image_resources/logo/leaguelogo/${leagueId}.png`;
}

function playerPhotoUrl(playerId: string) {
  return `https://images.fotmob.com/image_resources/playerimages/${playerId}.png`;
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay(baseDelayMs: number, attempt: number, jitterMs: number) {
  const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
  return baseDelayMs * 2 ** attempt + jitter;
}

function integerEnv(name: string, fallback: number, options: { min: number }) {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < options.min) return fallback;
  return value;
}
