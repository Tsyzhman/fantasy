/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import { footballGet } from "@/server/football-stats/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = footballGet<{ snapshotId: string }>("football_player_stats", ({ snapshotId }) => ({ playerId: snapshotId }));
