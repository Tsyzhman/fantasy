/**
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity
 */
import assert from "node:assert/strict";
import test from "node:test";
import { eligiblePlannerDefault, type PlannerReadiness } from "./planner_readiness";
import { reviewedSportsIdentities, reviewedSportsIdentity } from "./reviewed-sports-identities";
import { buildSportsRuCatalogCandidates, isSafeAutomaticSportsRuCandidate } from "./sports_ru_player_mapping";
import { resolveFplSeasonPlayer } from "@/server/fpl-price-sync";

test("provider verification covers only discovery failures and retains all audit requirements", () => {
  const readiness: PlannerReadiness = {
    leagueId: "47", season: "2026/2027", activePlayers: 40, upcomingFixtures: 3, maximumAgeHours: 26,
    ready: false, reasons: ["INCREMENTAL_INGESTION_NOT_COMPLETED", "INGESTION_FIXTURE_COUNT_MISMATCH"],
    ingestion: null, audit: {
      id: "pass", status: "COMPLETED", gatePassed: true, plannerGatePassed: true, mode: "FULL_DATA_QUALITY",
      coverageThreshold: 98, forecastCoverage: 99, finishedMatches: 12, startedAt: "", completedAt: "", ageHours: 2
    },
    sportsRuInputs: {
      verified: true, scheduleRevision: "r", matchStatsAt: null, calendarVerified: true, upcoming: 3, rosterFresh: true,
      missingMatchStats: 0, poolRequiresRefresh: false
    }
  };
  assert.equal(eligiblePlannerDefault(readiness), true);
  assert.equal(readiness.ready, false);
  assert.equal(eligiblePlannerDefault({ ...readiness, audit: null }), false);
  assert.equal(eligiblePlannerDefault({ ...readiness, sportsRuInputs: undefined }), false);
  assert.equal(eligiblePlannerDefault({ ...readiness, sportsRuInputs: { ...readiness.sportsRuInputs!, verified: false } }), false);
  for (const reason of ["DATA_QUALITY_GATE_FAILED", "FORECAST_COVERAGE_GATE_FAILED", "DATA_QUALITY_AUDIT_STALE",
    "NO_ACTIVE_PLAYERS", "AUDIT_PREDATES_INGESTION"] as const) {
    assert.equal(eligiblePlannerDefault({ ...readiness, reasons: [...readiness.reasons, reason] }), false);
  }
});

test("FPL historical identity requires a unique full name, same club, compatible role and no active conflict", () => {
  const entry = { teamId: 1n, position: "Goalkeeper", active: false };
  const lookup = (ids = [1n], rows = [entry], name = "Test Keeper", position = "GK") =>
    resolveFplSeasonPlayer(ids, new Map([["1", rows]]), 1n, position, name);
  assert.equal(lookup()?.id, 1n);
  assert.equal(lookup([1n, 2n]), null);
  assert.equal(lookup([1n], [{ ...entry, teamId: 2n }]), null);
  assert.equal(lookup([1n], [entry, { ...entry, teamId: 2n, active: true }]), null);
  assert.equal(lookup([1n], [entry], "Keeper"), null);
  assert.equal(lookup([1n], [entry], "Test Keeper", "MID"), null);
  assert.equal(resolveFplSeasonPlayer([1n], new Map([["1", [entry]]]), 1n, "GK", "Test Keeper", false), null);
});

test("reviewed spellings are unique and bound to the exact club, stat ID, date, canonical ID and season", () => {
  assert.equal(new Set(reviewedSportsIdentities.map(r => r.stat)).size, reviewedSportsIdentities.length);
  assert.equal(new Set(reviewedSportsIdentities.map(r => r.id)).size, reviewedSportsIdentities.length);
  for (const record of reviewedSportsIdentities) {
    const price = {
      id: "price", season: "2026/2027", providerStatPlayerId: record.stat, providerBirthDate: new Date(record.born),
      lastSeenAt: new Date(), playerName: "Provider", normalizedName: "provider", teamName: "Team",
      fotmobPlayerName: record.stat.replaceAll("_", " "), position: "MID", price: 5
    };
    const player = { id: record.id, name: record.name, birthDate: new Date(record.born) };
    const candidates = buildSportsRuCatalogCandidates(price, [player], { teamId: record.club, team: { name: "Team" } });
    assert.ok(isSafeAutomaticSportsRuCandidate(candidates[0], candidates[1]), record.stat);
    assert.equal(reviewedSportsIdentity(price, 0n, player), false);
    assert.equal(reviewedSportsIdentity(price, record.club, { ...player, id: 1n }), false);
    assert.equal(reviewedSportsIdentity(price, record.club, { ...player, birthDate: null }), false);
    assert.equal(reviewedSportsIdentity({ ...price, season: "next" }, record.club, player), false);
    assert.equal(reviewedSportsIdentity({ ...price, providerStatPlayerId: null }, record.club, player), false);
  }
});
