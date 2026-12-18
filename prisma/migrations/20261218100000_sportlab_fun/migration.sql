-- @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

CREATE TABLE "sportlab_fun_snapshots" (
    "contest_id" TEXT NOT NULL,
    "provider_season_id" TEXT NOT NULL,
    "tour_id" TEXT NOT NULL,
    "points" JSONB NOT NULL,
    "fetched_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sportlab_fun_snapshots_pkey" PRIMARY KEY ("contest_id", "provider_season_id", "tour_id"),
    CONSTRAINT "sportlab_fun_snapshots_contest_id_fkey" FOREIGN KEY ("contest_id")
        REFERENCES "sports_ru_fantasy_contests"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMIT;
