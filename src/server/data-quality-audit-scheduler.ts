/** @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { runFantasyDataQualityAudit } from "@/machete/data_quality_audit";
import { readDataQualityAuditScheduleConfig } from "@/machete/data_quality_schedule";
import { type DailyLeague, loadActiveFantasySourceScopes } from "./fantasy-source-registry";

const logger = createLogger("data-quality:scheduler");
let running = false;

export async function runDailyQualityAudit(scheduledFor: string, league?: DailyLeague) {
  if (process.env.DATA_QUALITY_AUDIT_ENABLED === "false" || running) return;
  running = true;
  try {
    const config = readDataQualityAuditScheduleConfig();
    config.scopes = league ? [league] : await loadActiveFantasySourceScopes(prisma);
    if (config.scopes.length === 0) throw new Error("No active fantasy source scopes.");

    for (const scope of config.scopes) {
      logger.info("Running scheduled fantasy data-quality audit.", { scheduledFor, ...scope });
      try {
        const report = await runFantasyDataQualityAudit(prisma, {
          ...scope,
          coveragePercent: config.coveragePercent,
          maximumLatencyHours: config.maximumLatencyHours
        });
        const fields = {
          runId: report.runId,
          leagueId: report.scope.leagueId,
          season: report.scope.season,
          gatePassed: report.quality.betaGate.passed,
          reasons: report.quality.betaGate.reasons
        };
        if (report.quality.betaGate.passed) logger.info("Scheduled fantasy data-quality audit passed.", fields);
        else logger.warn("Scheduled fantasy data-quality audit failed its beta gate.", fields);
      } catch (error) {
        logger.error("Scheduled fantasy data-quality audit scope crashed.", { ...scope, error });
        if (league) throw error;
      }
    }
  } catch (error) {
    logger.error("Scheduled fantasy data-quality audit crashed.", { error });
    throw error;
  } finally {
    running = false;
  }
}
