/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import type { PrismaClient } from "@prisma/client";

const provider = "KHL_HTTP", scope = "www.khl.ru";
const holds = { ACCESS: 24 * 3600000, TRANSPORT: 50 * 60000 } as const;

export function officialFailureKind(message: string) {
  const match = /^(?:PROTOCOL|INJURY|KHL_BIO)_(HTTP_\d{3}|TRANSPORT_FAILED|SESSION_UNAVAILABLE|BODY_UNAVAILABLE|BODY_TOO_LARGE)$/.exec(message);
  if (!match) return null;
  return /^HTTP_(401|403|429)$/.test(match[1]) ? "ACCESS" : "TRANSPORT";
}

/** Short failures cannot shorten an access restriction. Read only the two
 * host checkpoints before network I/O, never on a raw-cache hit. */
export async function officialRequest<T>(db: PrismaClient, read: () => Promise<T>): Promise<T> {
  const restrictions = await db.khlProviderCheckpoint.findMany({
    where: { provider, scope, jobType: { in: Object.keys(holds) } },
    select: { jobType: true, completedAt: true }, take: 2
  });
  const now = Date.now();
  if (restrictions.some(r => +r.completedAt + holds[r.jobType as keyof typeof holds] > now)) {
    throw new Error("KHL_OFFICIAL_SOURCE_BACKOFF");
  }
  try {
    return await read();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const jobType = officialFailureKind(message);
    if (jobType) {
      const key = { provider, scope, jobType };
      const data = { completedAt: new Date(), cursor: { error: message } };
      await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
    }
    throw error;
  }
}
