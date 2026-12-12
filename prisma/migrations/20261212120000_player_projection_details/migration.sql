-- @spec spec://common/INFRA-006-continuous-deployment#migrations
-- @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
ALTER TABLE "fantasy_player_pool_snapshot_players" ADD COLUMN "projection_details" JSONB;
COMMIT;
