/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#schema */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
function canonical(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
export function contentHash(value: unknown) { return createHash("sha256").update(canonical(value)).digest("hex"); }

type Observation = {
  streamId: string;
  value: Prisma.InputJsonValue;
  availableAt?: Date;
};
type Batch = { transitionKey: string; observedAt: Date };
type Stream = { id: string; revision: number; hash: string | null; lastSeenAt: Date };
type Outcome = { sequence: number; changed: boolean; replayed: boolean };

/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#schema */
export async function appendRevision(tx: Prisma.TransactionClient, input: Observation & Batch) {
  const [result] = await appendRevisions(tx, input, [input]);
  return result;
}

/** One transition per stream, in the caller's transaction. Results follow input order.
 * @spec spec://modules/khl/INFRA-002-khl-storage-and-api#schema
 */
export async function appendRevisions(
  tx: Prisma.TransactionClient,
  { transitionKey, observedAt }: Batch,
  observations: Observation[]
): Promise<Outcome[]> {
  if (!observations.length) return [];
  const ids = observations.map(row => row.streamId).sort();
  if (new Set(ids).size !== ids.length) throw new Error("DUPLICATE_REVISION_STREAM");
  if (observations.some(row => row.availableAt && row.availableAt > observedAt)) {
    throw new Error("FUTURE_AVAILABLE_AT");
  }

  // Insert and lock in consistent order even for two partially overlapping batches.
  await tx.khlRevisionStream.createMany({
    data: ids.map(id => ({ id, lastSeenAt: observedAt })),
    skipDuplicates: true
  });
  const locked = await tx.$queryRaw<Stream[]>`
    SELECT id, revision, hash, "lastSeenAt" FROM khl_revision_streams
    WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  const streams = new Map(locked.map(s => [s.id, s]));
  // A separate statement sees receipts committed by a writer we just waited for.
  const retries = await tx.khlObservationReceipt.findMany({
    where: { streamId: { in: ids }, transitionKey },
    select: { streamId: true, hash: true, sequence: true }
  });
  const previous = new Map(retries.map(r => [r.streamId, r]));
  const revisions: Prisma.KhlObservationRevisionCreateManyInput[] = [];
  const receipts: Prisma.KhlObservationReceiptCreateManyInput[] = [];

  const results = observations.map(({ streamId, value, availableAt }) => {
    const hash = contentHash(value);
    const retry = previous.get(streamId);
    if (retry) {
      if (retry.hash !== hash) throw new Error("IDEMPOTENCY_CONFLICT");
      return { sequence: retry.sequence, changed: false, replayed: true };
    }
    const stream = streams.get(streamId);
    if (!stream) throw new Error("MISSING_REVISION_STREAM");
    if (observedAt < stream.lastSeenAt) throw new Error("STALE_OBSERVATION");

    const changed = stream.hash !== hash;
    const sequence = stream.revision + Number(changed);
    const receipt = { streamId, transitionKey, hash, sequence, observedAt };
    if (changed) revisions.push({ ...receipt, value, availableAt });
    receipts.push(receipt);
    return { sequence, changed, replayed: false };
  });

  if (revisions.length) await tx.khlObservationRevision.createMany({ data: revisions });
  if (receipts.length) {
    await tx.khlObservationReceipt.createMany({ data: receipts });
    const updates = receipts.map(r => Prisma.sql`(${r.streamId}, ${r.sequence}::integer, ${r.hash})`);
    await tx.$executeRaw`
      UPDATE khl_revision_streams s
      SET revision = v.revision, hash = v.hash, "lastSeenAt" = ${observedAt.toISOString()}::timestamp
      FROM (VALUES ${Prisma.join(updates)}) AS v(id, revision, hash)
      WHERE s.id = v.id`;
  }
  return results;
}
