/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import { apiError } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import type { AgentOperation } from "@/server/agent-api/contract";
import { calendar, listLeagues, singleMatch, statsPage } from "./queries";

const id = { type: "string", pattern: "^[1-9][0-9]{0,15}$" };
const season = { type: "string", pattern: "^[0-9]{4}(/[0-9]{4})?$" };
const league = { leagueId: id, season, round: { type: "string", minLength: 1, maxLength: 64 } };
const page = { ...league, cursor: id, limit: { type: "integer", minimum: 1, maximum: 20 } };

function operation(name: string, description: string, properties: Record<string, object>, required: string[],
  query: (input: Record<string, unknown>) => Promise<unknown>): AgentOperation {
  return {
    name, description, scopes: ["stats:read"],
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    async execute(actor, input) {
      // The audited dispatcher records this request before executing it.
      const attempts = await prisma.agentCallAudit.count({
        where: { keyId: actor.keyId, createdAt: { gte: new Date(Date.now() - 60_000) }, operation: { startsWith: "football_" } }
      });
      if (attempts > 120) throw apiError("RATE_LIMITED", "Retry after one minute.", 429);
      return query(input);
    }
  };
}

export const footballOperations = [
  operation("football_leagues", "List FotMob leagues and available seasons.", {}, [], listLeagues),
  operation("football_calendar", "Read a league season schedule with match IDs, rounds and status.", league, ["leagueId"], calendar),
  operation("football_match", "Get all player statistics and shots in one match by FotMob ID.", { matchId: id }, ["matchId"], singleMatch),
  operation("football_league_stats", "Read individual match statistics for a season or round, paged by match ID.", page, ["leagueId"], statsPage),
  operation("football_player_stats", "Read one player's individual matches in a league season, paged by match ID.",
    { ...page, playerId: id }, ["playerId", "leagueId"], statsPage)
];
