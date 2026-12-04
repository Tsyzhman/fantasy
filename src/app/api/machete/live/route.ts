// @spec spec://modules/machete/FEAT-011-sports-live#source
import { NextResponse } from "next/server";
import { requireApiUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { readSportsLive } from "@/server/sports-live/report";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  const auth = await requireApiUser();
  if (auth.response) return auth.response;
  const reply = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
  const selected = new URL(request.url).searchParams.get("squad");
  if (selected !== null && !/^\d{1,20}$/.test(selected)) return reply({ status: "invalid" }, 400);
  const profile = await prisma.userExternalProfile.findUnique({
    where: { userId_provider: { userId: auth.user.id, provider: "SPORTS_RU" } }, select: { providerUserId: true }
  });
  if (!profile) return reply({ status: "unlinked" });
  try {
    const tour = new URL(request.url).searchParams.get("tour");
    if (tour !== null && !/^\d{1,20}$/.test(tour)) return reply({ status: "invalid" }, 400);
    const report = await readSportsLive(prisma, profile.providerUserId, selected, tour);
    return reply({ status: "ok", report });
  } catch {
    return reply({ status: "unavailable" }, 503);
  }
}
