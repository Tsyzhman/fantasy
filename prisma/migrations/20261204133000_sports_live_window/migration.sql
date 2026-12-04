-- @spec spec://modules/machete/FEAT-011-sports-live#source
ALTER TABLE "sports_live_cohorts" ADD COLUMN "windowTotal" INTEGER,
  ADD COLUMN "lineupCursor" INTEGER NOT NULL DEFAULT 0;
