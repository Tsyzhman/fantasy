-- @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
ALTER TABLE "player_archive_fetch_states" ADD COLUMN "verified_history" JSONB;
COMMIT;
