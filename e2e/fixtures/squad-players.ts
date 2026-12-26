/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import type { FantasyPlannerPlayer, FantasyPositionGroup } from "../../src/machete/squad_logic";

const positions: FantasyPositionGroup[] = ["GK", "DEF", "DEF", "DEF", "DEF", "MID", "MID", "MID", "MID", "FWD", "FWD", "GK", "DEF", "MID", "FWD", "DEF", "MID", "FWD"];
export const players: FantasyPlannerPlayer[] = positions.map((positionGroup, index) => ({
  id: `fixture-${index}`, playerId: `fixture-${index}`, teamId: `club-${index}`, name: `Fixture Player ${index + 1}`,
  teamName: `Fixture Club ${index + 1}`, teamShortName: `FC${index + 1}`, leagueName: "Fixture League", position: positionGroup,
  positionGroup, price: 5, priceSource: "ESTIMATED", predictedFp: 4, valueScore: 0.8, roundPoints: [4, 5, 6, 7, 8],
  alternativeRoundPoints: [3, 4, 5, 6, 7], fixtures: ["FCA (H)", "FCB (A)", "FCC (H)"], fixtureDifficulties: [2, 3, 2]
}));
