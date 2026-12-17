-- @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats
CREATE TABLE "match_player_details" (
    "match_id" BIGINT NOT NULL,
    "round" TEXT,
    "players" JSONB NOT NULL,
    "finished" BOOLEAN NOT NULL,
    "fetched_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "match_player_details_pkey" PRIMARY KEY ("match_id"),
    CONSTRAINT "match_player_details_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
