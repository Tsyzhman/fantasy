/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { repairReviewedUclClubs } from "./reviewed-ucl-clubs";

test("reviewed UCL clubs require the exact result and two unique identities, then rename placeholders once",
  { skip: !process.env.DATABASE_URL || !/^\/fantasy(?:_scout)?_test(?:_\w+)?$/.test(new URL(process.env.DATABASE_URL).pathname) }, async () => {
    const rollback = new Error("test rollback");
    await assert.rejects(prisma.$transaction(async tx => {
      const kickoff = new Date("2026-07-07T19:00:00Z");
      const match = {
        id: 1000022646n, source: "fotmob", rawRef: "1000022646", leagueId: 42n, season: "2026/2027",
        round: "1st Qualifying Round", utcTime: kickoff, matchDate: kickoff, status: "FINISHED",
        started: true, finished: true, cancelled: false, homeTeamId: 6017n, awayTeamId: 5755n, homeScore: 1, awayScore: 0
      };
      await tx.coreLeague.upsert({ where: { id: 42n }, create: { id: 42n, name: "UCL" }, update: {} });
      await tx.coreTeam.createMany({ data: [6017n, 5755n, 1870n].map(id =>
        ({ id, rawRef: String(id), name: "FotMob team " + id, source: "fotmob" })) });
      const original = await tx.coreMatch.create({ data: match });
      const clubs = () => tx.coreTeam.findMany({
        where: { id: { in: [6017n, 5755n, 1870n] } }, orderBy: { id: "desc" }
      });
      const before = await clubs();
      const preview = await repairReviewedUclClubs(tx);
      assert.equal(preview.changed, 0);
      assert.deepEqual(preview.changes, [
        { teamId: "6017", before: "FotMob team 6017", after: "Víkingur Reykjavík" },
        { teamId: "5755", before: "FotMob team 5755", after: "Györi ETO" }
      ]);
      assert.deepEqual(await clubs(), before);
      const where = { id: match.id };
      for (const patch of [
        { source: "other" }, { rawRef: null }, { season: "2025/2026" }, { leagueId: null }, { round: "Other" },
        { homeTeamId: 5755n, awayTeamId: 6017n }, { utcTime: new Date(+kickoff + 1000) }, { matchDate: null },
        { started: false }, { finished: false }, { cancelled: true }, { status: "LIVE" }, { homeScore: 0 }, { awayScore: 1 }
      ]) {
        const { id: _id, ...data } = match;
        await tx.coreMatch.update({ where, data: patch });
        await assert.rejects(repairReviewedUclClubs(tx, true), /references changed/);
        await tx.coreMatch.update({ where, data: { ...data, updatedAt: original.updatedAt } });
      }
      const duplicate = await tx.coreMatch.create({ data: { ...match, id: 1000022647n, rawRef: "1000022647" } });
      await assert.rejects(repairReviewedUclClubs(tx, true), /Conflicting/);
      await tx.coreMatch.update({ where: { id: duplicate.id }, data: { rawRef: match.rawRef, homeTeamId: 1870n } });
      await assert.rejects(repairReviewedUclClubs(tx, true), /Conflicting/);
      await tx.coreMatch.delete({ where: { id: duplicate.id } });
      for (const data of [{ name: "Győri ETO" }, { name: "Vikingur REYKJAVIK" }, { rawRef: "5755" }]) {
        await tx.coreTeam.update({ where: { id: 1870n }, data });
        await assert.rejects(repairReviewedUclClubs(tx, true), /Conflicting/);
        await tx.coreTeam.update({ where: { id: 1870n }, data: before[2] });
      }
      for (const data of [{ name: "Another club" }, { rawRef: "6017" }, { source: "other" }]) {
        await tx.coreTeam.update({ where: { id: 5755n }, data });
        await assert.rejects(repairReviewedUclClubs(tx, true), /Protected|references changed/);
        await tx.coreTeam.update({ where: { id: 5755n }, data: before[1] });
        assert.deepEqual(await clubs(), before);
      }
      const applied = await repairReviewedUclClubs(tx, true);
      assert.deepEqual(applied, { ...preview, changed: 2 });
      const after = await clubs();
      assert.deepEqual(after.map(t => t.name), ["Víkingur Reykjavík", "Györi ETO", "FotMob team 1870"]);
      assert.deepEqual(after[2], before[2]);
      assert.deepEqual(await repairReviewedUclClubs(tx, true), { matchId: "1000022646", changes: [], changed: 0 });
      assert.deepEqual(await clubs(), after);
      await tx.coreTeam.update({ where: { id: 5755n }, data: { name: before[1].name } });
      assert.deepEqual(await repairReviewedUclClubs(tx, true), {
        matchId: "1000022646", changes: [preview.changes[1]], changed: 1
      });
      const partial = await clubs();
      assert.deepEqual(partial[0], after[0]);
      assert.equal(partial[1].name, after[1].name);
      assert.deepEqual(await tx.coreMatch.findUniqueOrThrow({ where }), original);
      throw rollback;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }),
    (error: unknown) => error === rollback);
  });
