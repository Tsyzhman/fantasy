/** @spec spec://modules/khl/FEAT-012-khl-squad#table
 * @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import { Writable } from 'node:stream';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import {Prisma,type PrismaClient} from '@prisma/client';
import {historicalTableStats,seasonStatFields,expectedStatKeys,type KhlPlayer,type KhlSeasonStats} from '@/khl/contracts';
import {expectedStatLabels,expectedTotals,forecastFixtures,goalCalculation,rateCalculation} from '@/khl/forecast-explanation';
import {khlStatHelp} from '@/khl/stat-help';
import {hydratePlayers, playerScope, readKhlMatches} from './read-model';
const labels={toiSeconds:'TOI',ppToiSeconds:'PP',pkToiSeconds:'PK',attackZoneSeconds:'Атака',goals:'Голы',assists:'Передачи',shotsOnGoal:'Броски',blockedShots:'Блоки',pimMinutes:'Штраф, мин',plusMinus:'+/−',saves:'Сэйвы',goalsAgainst:'Пропущено'};
export async function loadKhlExport(db: PrismaClient, contestId: string, historyWindow: 5 | 10 | 20) {
  return db.$transaction(async tx => {
    const contest = await tx.khlContest.findUniqueOrThrow({ where: { id: contestId }, select: playerScope });
    const rows = await tx.khlFantasyPlayer.findMany({ where: { contestId }, orderBy: { id: 'asc' }, take: 2001 });
    if (rows.length > 2000) throw new Error('EXPORT_POOL_LIMIT');
    const now = new Date(), players: KhlPlayer[] = [];
    const matches = rows.length ? await readKhlMatches(tx, contest, now) : [];
    for (let i = 0; i < rows.length; i += 500) {
      players.push(...await hydratePlayers(tx, rows.slice(i, i + 500), { now, historyWindow, contest, matches }));
    }
    return { players, season: contest.season.seasonKey, revision: contest.revision, asOf: now.toISOString(), historyWindow };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60000 });
}
/** @spec spec://modules/khl/FEAT-012-khl-squad#table */
export async function buildKhlWorkbook(input:{players:KhlPlayer[];season:string;revision:number;asOf:string;historyWindow:number}) {
 if(input.players.length>2000||new Set(input.players.map(p=>p.id)).size!==input.players.length)throw new Error('EXPORT_POOL_INVALID');
 const { default: ExcelJS } = await import('exceljs');
 // Release committed rows while retaining shared strings and the compressed
 // HTTP payload. Let other requests run between batches.
 const chunks: Buffer[] = [];
 const output = new Writable({
   write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); }
 });
 const book = new ExcelJS.stream.xlsx.WorkbookWriter({
   stream: output, useStyles: true, useSharedStrings: true,
   zip: { zlib: { level: 6 } }
 });
 book.creator = 'Fantasy Scout';
 book.created = new Date(input.asOf);
 let written = 0;
 const identity=(p:KhlPlayer)=>[p.id,p.name,p.clubName,p.position];
 const sheet=(name:string,headers:string[])=>{const ws=book.addWorksheet(name,{views:[{state:'frozen',ySplit:1,xSplit:2}]});ws.addRow(headers);ws.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};ws.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF17354A'}};ws.getRow(1).alignment={wrapText:true,vertical:'middle'};ws.getRow(1).height=34;ws.autoFilter={from:{row:1,column:1},to:{row:1,column:headers.length}};headers.forEach((h,i)=>{ws.getColumn(i+1).width=i===0?30:i===1?28:Math.min(32,Math.max(14,h.length+2));ws.getColumn(i+1).numFmt='0.##';});return ws;};
 const summary=sheet('Игроки',['ID','Игрок','Клуб','Позиция','Цена, единицы','FP: среднее окна','EP: ближайшие 7 дней','ixG','Текущих матчей','Прошлых матчей Sports','Прошлых матчей КХЛ','FP за сыгранный матч (EP)','Частота участия','Источник EP','Обновлено']);
 summary.getColumn(13).numFmt='0.##%';summary.getCell('E1').note=khlStatHelp.price;summary.getCell('F1').note=khlStatHelp.officialFp;summary.getCell('G1').note=khlStatHelp.ep;
 for (const p of input.players) {
   summary.addRow([...identity(p),p.price.value,p.officialFp.value,p.ep.value,p.ixg.value,p.seasonStats?.games??null,p.previousSeasonStats?.games??null,p.previousSeasonStats?.protocolStats?.games??null,p.forecastExplanation?.perGame??null,p.forecastExplanation?.appearanceRate??null,p.ep.source,p.ep.asOf]).commit();
   if (++written % 64 === 0) await yieldToRequests();
 }
 summary.commit();
 for(const period of ['season','recent','previous'] as const){const ws=sheet(period==='season'?'Текущий сезон':period==='recent'?'Последние матчи':'Прошлый сезон',['ID','Игрок','Клуб','Позиция','Матчей',...seasonStatFields.flatMap(k=>[labels[k],`${labels[k]}: известно матчей`]),'Источник','Обновлено']);
  seasonStatFields.forEach((k,i)=>{ws.getCell(1,6+i*2).note=khlStatHelp[k];if(k.endsWith('Seconds'))ws.getColumn(6+i*2).numFmt='[m]:ss';});
  for(const p of input.players){const archive=p.previousSeasonStats;const stats:KhlSeasonStats|undefined=period==='season'?p.seasonStats:period==='previous'?archive&&historicalTableStats(archive):undefined;
   const recent=p as unknown as Record<string,{value:number|null;knownGames?:number;totalGames?:number;source?:string;asOf?:string}>;
   ws.addRow([...identity(p),period==='recent'?p.toiSeconds.totalGames??null:stats?.games??null,...seasonStatFields.flatMap(k=>{const s=period==='recent'?recent[k]:stats?.totals[k];const n=s?.value??null;return [n!==null&&k.endsWith('Seconds')?n/86400:n,s?.knownGames??0];}),period==='previous'?[archive?.source,archive?.protocolStats?.source].filter(Boolean).join(' ; '):period==='season'?'Sports / протоколы КХЛ':'Sports / КХЛ; среднее известных наблюдений',period==='recent'?p.toiSeconds.asOf:stats?.asOf??archive?.protocolStats?.asOf??null]).commit();
   if (++written % 64 === 0) await yieldToRequests();
  }
  ws.commit();
 }
 const expectations=sheet('Ожидаемые показатели',['ID','Игрок','Клуб','Позиция','Матчей в горизонте','Частота участия',...expectedStatKeys.flatMap(k=>[`${expectedStatLabels[k]}: база за сыгранный матч`,`${expectedStatLabels[k]}: за 7 дней`]),'База FP за сыгранный матч','EP за 7 дней','Разбивка','Расчёт голов','Источник','Обновлено']);
 expectations.getColumn(6).numFmt='0.##%';
 for(const p of input.players){const e=p.forecastExplanation,d=e?.details,total=expectedTotals(p);const row=expectations.addRow([...identity(p),forecastFixtures(p).length,e?.appearanceRate??null,...expectedStatKeys.flatMap(k=>[d?.expected[k]??null,total[k]]),e?.perGame??null,p.ep.value,d?.mode??'Нет снимка',e?goalCalculation(e):null,p.ep.source,p.ep.asOf]);if(d)expectedStatKeys.forEach((k,i)=>{row.getCell(7+i*2).note=rateCalculation(d.rates[k]);});
   row.commit();
   if (++written % 64 === 0) await yieldToRequests();
 }
 expectations.commit();
 const fixtures=sheet('Предстоящие матчи',['ID игрока','Игрок','Клуб','Позиция','ID матча','Начало UTC','Соперник','Статус','EP матча','Качество EP',...expectedStatKeys.map(k=>`${expectedStatLabels[k]}: с участием`),'Поправка атаки','Сила по линии','Источник линии','Дата линии','Причина']);
 for (const p of input.players) for (const f of p.fixtures) {
   fixtures.addRow([...identity(p),f.id,f.startsAt,f.opponent,f.status,f.expectedPoints?.value??null,f.expectedPoints?.quality??null,...expectedStatKeys.map(k=>f.forecast?.expected[k]!=null&&p.forecastExplanation?f.forecast.expected[k]!*p.forecastExplanation.appearanceRate:null),f.forecast?.adjustment.factor??null,f.forecast?.adjustment.probability??null,f.forecast?.adjustment.source??null,f.forecast?.adjustment.observedAt??null,f.forecast?.adjustment.reason??null]).commit();
   if (++written % 64 === 0) await yieldToRequests();
 }
 fixtures.commit();
 const help=sheet('Справка',['Показатель','Значение / расчёт']);help.getColumn(1).width=28;help.getColumn(2).width=110;help.getColumn(2).alignment={wrapText:true,vertical:'top'};
 for(const [key,value]of Object.entries(khlStatHelp))help.addRow([key,value]);help.addRow(['Снимок',`${input.season}; ревизия ${input.revision}; ${input.asOf}; ${input.players.length} уникальных игроков. Фильтры и страница не ограничивают экспорт.`]);help.addRow(['Периоды',`Текущий/прошлый сезон — суммы. Последние матчи — средние по окну ${input.historyWindow} сыгранных матчей. FP — среднее этого окна; EP — будущие 7 дней. Отсутствие — пустая ячейка, известный ноль — число 0. Время — минуты:секунды.`]);
 help.addRow(['Ожидания','База — за сыгранный матч без поправки соперника. Итог — сумма будущих матчей с участием ровно один раз. Входы доступны в примечаниях ячеек базы; окно модели фиксировано: последние 10 записей PLAYED/DNP, в отличие от выбранного окна табличных средних. Нет событийной разбивки — пустые ячейки. Поправка атаки — фиксированное beta-допущение, не обученная xG-модель.']);
 help.commit();
 const finishStart = performance.now();
 await book.commit();
 const bytes = Buffer.concat(chunks);
 if (process.env.NODE_ENV === "production") console.info(JSON.stringify({scope: "khl-export-finish", ms: Math.round(performance.now()-finishStart), bytes: bytes.length}));
 return bytes;
}
