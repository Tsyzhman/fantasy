import { NextResponse } from "next/server";

import { jsonError, withApiHandler } from "@/lib/api-handler";
import { requireApiUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { loadSportLabFunForecast } from "@/machete/sportlab-fun";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun */
export const GET = withApiHandler(async (request: Request) => {
  const auth = await requireApiUser();
  if (auth.response) return auth.response;

  const params = new URL(request.url).searchParams;
  const leagueId = params.get("leagueId");
  const season = params.get("season")?.trim();
  const roundKey = params.get("roundKey");
  if (!leagueId || !/^[1-9]\d{0,17}$/.test(leagueId) || !season || !roundKey) {
    return jsonError("BAD_REQUEST", "leagueId, season and roundKey are required.", 400);
  }

  const forecast = await loadSportLabFunForecast(prisma, { leagueId: BigInt(leagueId), season }, roundKey);
  return NextResponse.json({ forecast }, { headers: { "Cache-Control": "private, no-store" } });
});
