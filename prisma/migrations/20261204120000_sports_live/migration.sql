-- @spec spec://modules/machete/FEAT-011-sports-live#data
CREATE TABLE "sports_live_profiles" (
  "id" TEXT PRIMARY KEY, "teams" JSONB, "checkedAt" TIMESTAMP(3), "lastErrorAt" TIMESTAMP(3),
  "dueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lease" TEXT
);
CREATE INDEX "sports_live_profiles_dueAt_idx" ON "sports_live_profiles" ("dueAt");
CREATE TABLE "sports_live_cohorts" (
  "seasonId" TEXT NOT NULL, "tourId" TEXT NOT NULL, "squadId" TEXT NOT NULL,
  "profileId" TEXT NOT NULL, "tourName" TEXT NOT NULL, "startsAt" TIMESTAMP(3) NOT NULL,
  "previousId" TEXT, "squadSize" INTEGER NOT NULL, "peers" TEXT[] NOT NULL,
  "target" INTEGER NOT NULL, "rank" INTEGER, "delta" INTEGER,
  "settled" BOOLEAN NOT NULL DEFAULT false, "retryAt" TIMESTAMP(3), PRIMARY KEY ("seasonId","tourId","squadId")
);
CREATE INDEX "sports_live_cohorts_profileId_settled_idx" ON "sports_live_cohorts" ("profileId","settled");
CREATE TABLE "sports_live_lineups" (
  "seasonId" TEXT NOT NULL, "tourId" TEXT NOT NULL, "squadId" TEXT NOT NULL, "data" JSONB NOT NULL,
  "observedAt" TIMESTAMP(3) NOT NULL, "final" BOOLEAN NOT NULL, PRIMARY KEY ("seasonId","tourId","squadId")
);
CREATE TABLE "sports_live_round_scores" (
  "seasonId" TEXT NOT NULL, "tourId" TEXT NOT NULL, "matches" JSONB NOT NULL,
  "observedAt" TIMESTAMP(3) NOT NULL, "leaseUntil" TIMESTAMP(3), PRIMARY KEY ("seasonId","tourId")
);
