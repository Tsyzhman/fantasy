/** @spec spec://modules/machete/FEAT-003-squad-player-card#contracts */
import { loadPhotoOnce, PhotoQueueBusy, PhotoUnavailable } from "@/machete/player-photo-requests";
import { prisma } from "@/lib/db";
import { fantasySquadLeagueFotMobIds } from "@/lib/leagues/display";
import { cacheFotMobPlayerPhoto, PhotoSourceDenied, isFotMobPlayerId, readCachedPlayerPhoto } from "@/machete/player-photo-cache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ playerId: string }> }) {
  const { playerId } = await context.params;
  if (!isFotMobPlayerId(playerId)) return new Response(null, { status: 404 });

  try {
    const photo = await loadPhotoOnce(playerId, async () => {
      try {
        return await readCachedPlayerPhoto(playerId);
      } catch {
        const rosterPhoto = await prisma.teamPlayerSeason.findFirst({
          where: {
            playerId: BigInt(playerId),
            leagueId: { in: fantasySquadLeagueFotMobIds.map(BigInt) },
            photoUrl: { not: null }
          },
          select: { photoUrl: true },
          orderBy: { updatedAt: "desc" }
        });
        if (!rosterPhoto?.photoUrl) throw new PhotoUnavailable();
        return cacheFotMobPlayerPhoto(playerId, rosterPhoto.photoUrl);
      }
    });
    return new Response(new Uint8Array(photo), {
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(photo.length),
        "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
        "X-Content-Type-Options": "nosniff"
      }
    });
  } catch (error) {
    if (error instanceof PhotoSourceDenied) {
      return new Response(null, { status: 403, headers: { "Cache-Control": "no-store", "X-Photo-Status": "source-denied" } });
    }
    if (error instanceof PhotoUnavailable) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=15" } });
    }
    return new Response(null, { status: error instanceof PhotoQueueBusy ? 503 : 502, headers: { "Cache-Control": "no-store" } });
  }
}
