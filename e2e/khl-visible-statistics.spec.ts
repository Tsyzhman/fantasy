import {unpackKhlPool} from '../src/khl/player-pool-wire';
import {test,expect,type Page,type Response} from '@playwright/test';
import {formatToi,formatKhlNumber,historicalTableStats,type KhlPlayer} from '../src/khl/contracts';
import {KHL_SYNC_SOURCE_LIMIT} from '../src/khl/sync-status';
import ExcelJS from 'exceljs';
import {readFile} from 'node:fs/promises';

// @spec spec://modules/khl/FEAT-012-khl-squad#layout
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("fantasy-language", "ru"));
});

test.use({ actionTimeout: 20000 });

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#sync-status
 * @spec spec://modules/khl/FEAT-012-khl-squad#layout
 */
test('KHL visible statistics include refresh status on every view and preserve it on polling failure', async ({page}, testInfo) => {
 test.skip(process.env.KHL_PRODUCTION_SMOKE !== 'true', 'Explicit production status check');
 test.setTimeout(120000);
 const contests = await page.request.get('/api/machete/khl/contests');
 expect(contests.status()).toBe(200);
 const contestId = (await contests.json()).data.map((c: {id: string}) => c.id).sort()[0];
 expect(contestId).toBeTruthy();
 const result = await page.request.get(`/api/machete/khl/sync-status?contestId=${encodeURIComponent(contestId)}`);
 expect(result.status()).toBe(200);
 expect(result.headers()['cache-control']).toContain('no-store');
 const status = (await result.json()).data;
 expect(status.catalogUpdatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
 expect(status.lastAttempt?.sources.length ?? 0).toBeLessThanOrEqual(KHL_SYNC_SOURCE_LIMIT);
 expect(JSON.stringify(status)).not.toContain('"detail"');
 await page.clock.install();
 for (const view of ['squad','players','calendar']) {
  await page.goto(`/machete/khl/${view}?contestId=${encodeURIComponent(contestId)}`);
  const panel = page.getByRole('region', {name: 'Обновление данных КХЛ'});
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Каталог и цены:');
  await expect(panel).toContainText('Полное успешное обновление:');
  await expect(panel).toContainText('МСК');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
 }
 await page.screenshot({path: testInfo.outputPath('khl-refresh-status.png')});
 const panel = page.getByRole('region', {name: 'Обновление данных КХЛ'});
 const catalogTime = await panel.locator('time').first().getAttribute('datetime');
 await page.route('**/api/machete/khl/sync-status?*', route => route.fulfill({status: 503, contentType: 'application/json', body: '{}'}));
 await page.clock.runFor(61000);
 await expect(panel).toContainText('Статус сейчас проверить не удалось.');
 expect(await panel.locator('time').first().getAttribute('datetime')).toBe(catalogTime);
});

/** @spec spec://modules/khl/FEAT-012-khl-squad#cards
 * @spec spec://modules/khl/FEAT-012-khl-squad#table
 */
test('KHL visible statistics survive partial matches and history switches',async({page},testInfo)=>{
 test.skip(process.env.KHL_PRODUCTION_SMOKE!=='true','Explicit production statistics check');
 test.setTimeout(240000);
 await page.goto('/machete/khl/players');
 await expect(page.getByRole('region',{name:'Обновление данных КХЛ'})).toBeVisible();
 const poolCount=Number((await page.locator('caption').innerText()).match(/Каталог · (\d+)/)?.[1]);
 expect(poolCount).toBeGreaterThan(50);
 expect(await page.locator('th,td').evaluateAll(cells=>cells.filter(cell=>!cell.getAttribute('title')).length)).toBe(0);
 const initialRows=await page.locator('tbody tr').allTextContents().then(rows=>rows.slice(0,10));
 console.log('Initial catalog',initialRows);
 expect(initialRows.some(row=>/[1-9]\d*:[0-5]\d/.test(row)),'Initial catalog must show players with known ice time').toBe(true);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
 for (const [label, column] of [['TOI',6],['PP',7],['PK',8],['Атака',9]] as const) {
  const sort = page.getByRole('button',{name:`Сортировать: ${label}`,exact:true});
  for (const direction of ['descending','ascending'] as const) {
   await sort.click(); await expect(sort.locator('..')).toHaveAttribute('aria-sort',direction);
   const cells=await page.locator(`tbody tr td:nth-child(${column})`).allTextContents();
   const values=cells.map(s=>/^(\d+):([0-5]\d)/.exec(s)).map(m=>m?Number(m[1])*60+Number(m[2]):null);
   const known=values.filter((n):n is number=>n!==null);
   expect(known.length).toBeGreaterThan(0);
   expect(known).toEqual([...known].sort((a,b)=>direction==='ascending'?a-b:b-a));
   expect(values.slice(0,known.length).every(n=>n!==null)).toBe(true);
  }
 }
 for (const [label,column] of [['Броски',13],['Голы',14],['Передачи',15],['Штраф, мин',16],['+/−',17]] as const) {
  const sort=page.getByRole('button',{name:`Сортировать: ${label}`,exact:true});
  for(const direction of ['descending','ascending'] as const){
   await sort.click();await expect(sort.locator('..')).toHaveAttribute('aria-sort',direction);
   const texts=await page.locator(`tbody tr td:nth-child(${column}) > span`).allTextContents();
   const values=texts.map(s=>s==='—'?null:Number(s.replace(/\s/g,'').replace(',','.')));
   const known=values.filter((n):n is number=>n!==null);
   expect(known.length).toBeGreaterThan(0);
   expect(known).toEqual([...known].sort((a,b)=>direction==='ascending'?a-b:b-a));
  }
 }
 await page.getByRole('combobox',{name:'Сортировать по',exact:true}).selectOption('ep');
 await page.getByRole('combobox',{name:'Период прогноза'}).selectOption('week');
 const weekRows=await page.locator('tbody tr').allTextContents().then(rows=>rows.slice(0,10));
 expect(weekRows.some(row=>/[1-9]\d*:[0-5]\d/.test(row)),'Unknown week EP must not hide players with known ice time').toBe(true);
 await page.getByRole('combobox',{name:'Период прогноза'}).selectOption('rolling');
 await page.getByRole('combobox',{name:'Позиция',exact:true}).selectOption('ALL');
 await page.getByRole('textbox',{name:'Поиск игрока',exact:true}).fill('Грегуар');
 const options=page.getByRole('combobox',{name:'Открыть карточку игрока'}).locator('option');
 await expect(options).toHaveCount(2);
 const id=await options.nth(1).getAttribute('value');
 const p=(await refreshStatistics(page,10)).find(player=>player.id===id)!;
 expect(p,'Displayed catalog must contain the selected player').toBeTruthy();
 const exportResponse=page.waitForResponse(r=>r.url().includes('/players-export?'));
 const downloadReady=page.waitForEvent('download');
 await page.getByRole('button',{name:'Excel · все игроки',exact:true}).click();
 const xlsx=await exportResponse;expect(xlsx.status()).toBe(200);
 const exportedCount=Number(xlsx.headers()['x-export-row-count']);
 expect(exportedCount).toBeGreaterThan(50);
 const download=await downloadReady;
 const workbookPath=testInfo.outputPath('khl-all-players.xlsx');await download.saveAs(workbookPath);
 const workbookBytes=await readFile(workbookPath);
 console.log('Downloaded Excel',{bytes:workbookBytes.length,players:exportedCount});
 expect(workbookBytes.length).toBeGreaterThan(10000);
 const book=new ExcelJS.Workbook();await book.xlsx.load(new Uint8Array(workbookBytes).buffer);
 expect(book.worksheets).toHaveLength(7);
 for(const name of ['Игроки','Текущий сезон','Последние матчи','Прошлый сезон','Ожидаемые показатели']) {
  const sheet=book.getWorksheet(name)!;
  expect(sheet.rowCount-1).toBe(exportedCount);
  expect(new Set(sheet.getColumn(1).values.slice(2)).size).toBe(exportedCount);
 }
 await expect(page.getByRole('status').filter({hasText:`Excel готов: ${exportedCount} игроков`})).toBeVisible();
 expect(p.previousSeasonStats?.games).toBeGreaterThan(40);
 expect(p.previousSeasonStats?.protocolStats?.games).toBeGreaterThan(40);
 for(const key of ['shotsOnGoal','ppToiSeconds','pkToiSeconds','attackZoneSeconds'] as const) expect(p.previousSeasonStats!.protocolStats!.totals[key].value).toBeGreaterThan(0);
 const row=page.locator('tbody tr').filter({hasText:'Грегуар'});
 await page.getByText('Справка показателей',{exact:true}).click();
 await expect(page.locator('details[open]').filter({hasText:'Справка показателей'})).toContainText('частота участия');
 await page.getByText('Справка показателей',{exact:true}).click();
 if(await row.getByRole('button',{name:'Выбрать',exact:true}).count()) await row.getByRole('button',{name:'Выбрать',exact:true}).click();
 for(const key of ['toiSeconds','ppToiSeconds','pkToiSeconds','attackZoneSeconds'] as const){
  const total=p.seasonStats!.totals[key];
  expect(total.knownGames).toBeGreaterThan(0);
  await expect(row).toContainText(formatToi(total.value));
 }
 await page.screenshot({path:`output/playwright-test-results/khl-statistics-season-${testInfo.project.name}.png`,fullPage:true});
 await page.getByRole('combobox',{name:'Период статистики'}).selectOption('recent');
 console.log('Recent catalog',await row.innerText());
 for(const key of ['toiSeconds','ppToiSeconds','pkToiSeconds','attackZoneSeconds'] as const){
  expect(p[key]?.value,`${key} must retain known observations`).not.toBeNull();
  await expect(row).toContainText(formatToi(p[key]!.value));
 }
 // Use the completed browser response that supplies this view. A background
 // publication can change facts and forecast availability between requests.
 const cardPlayer=(await refreshStatistics(page,5,()=>page.getByRole('combobox',{name:'История для средних'}).selectOption('5'))).find(player=>player.id===id)!;
 expect(cardPlayer,'Refreshed catalog must contain the selected player').toBeTruthy();
 await expect(page.getByRole('textbox',{name:'Поиск игрока',exact:true})).toHaveValue('Грегуар');
 await expect(row.getByRole('button',{name:'Убрать',exact:true})).toBeVisible();
 const reference=cardPlayer.forecastExplanation?.deferred;
 const opened=reference ? page.waitForResponse(response=>{
  const u=new URL(response.url());
  return u.pathname==='/api/machete/khl/players/forecast' && u.searchParams.get("projectionId")===reference.projectionId;
 }) : null;
 await row.getByRole('button',{name:'Разобрать прогноз: Грегуар',exact:true}).click();
 const card=page.getByRole('region',{name:'Карточка Грегуар'});
 await expect(card).toBeVisible();
 expect(cardPlayer.attackZoneSeconds!.totalGames).toBeLessThanOrEqual(5);
 await expect(card).toContainText(`Данные: ${cardPlayer.attackZoneSeconds!.knownGames} из ${cardPlayer.attackZoneSeconds!.totalGames} матчей`);
 let explanation=cardPlayer.forecastExplanation;
 if(opened && reference){
  const response=await opened;
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toContain("no-store");
  const {data}=await response.json();
  expect(data.id).toBe(reference.projectionId);
  expect(data.playerId).toBe(cardPlayer.playerId);
  expect(data.components.details.expected).toEqual(reference.preview.expected);
  explanation=data.components;
 }
 if(explanation?.details) {
  testInfo.annotations.push({type:'forecast-state',description:'Published formula verified against the displayed snapshot'});
  await expect(row.locator('td').nth(10)).toHaveAttribute('title',/За сыгранный матч:/);
  await expect(card.getByRole('region',{name:'Формула EP'})).toBeVisible();
  await expect(card.getByRole('heading',{name:'Ожидаемые показатели',exact:true})).toBeVisible();
  expect(explanation.details.version).toBe(1);
  expect(explanation.previousGames).toBeGreaterThan(40);
  const expectedTable=card.getByRole('region',{name:'Формула EP'}).getByRole('table');
  const expectedGoals=expectedTable.getByRole('row').filter({has:page.getByRole('rowheader',{name:'Голы',exact:true})});
  await expect(expectedGoals.getByRole('cell').first()).toHaveText(formatKhlNumber(explanation.details.expected.goals));
  await card.getByText('Из чего получился прогноз',{exact:true}).click();
  await expect(card).toContainText('Вес прошлого: min(20;');
  await card.getByText('Из чего получился прогноз',{exact:true}).click();
 } else {
  testInfo.annotations.push({type:'forecast-state',description:'Unavailable formula verified without inventing a forecast'});
  await expect(card.getByRole('region',{name:'Формула EP'})).toHaveCount(0);
  if(explanation) await expect(card).toContainText('Подробный расчёт ожидаемых показателей появится после обновления прогноза.');
  else {
   expect(cardPlayer.ep.value).toBeNull();
   await expect(row.getByRole('button',{name:'Разобрать прогноз: Грегуар',exact:true})).toHaveText('—');
   await expect(card).toContainText('Ожидаемые показатели: прогноз ещё не готов.');
  }
 }
 await expect(card).toContainText(`Прошлый сезон ${cardPlayer.previousSeasonStats!.seasonKey}`);
 await card.screenshot({path:`output/playwright-test-results/khl-statistics-card-${testInfo.project.name}.png`});
 await page.getByRole('button',{name:'Закрыть карточку',exact:true}).click();
 // A fresh tab switch intentionally reuses the loaded pool.
 const squadLink=page.getByRole('navigation',{name:'Разделы КХЛ'}).getByRole('link',{name:'Состав',exact:true});
 await squadLink.click();
 await expect(squadLink).toHaveAttribute('aria-current','page');
 const squadPlayer=(await refreshStatistics(page,5)).find(player=>player.id===id)!;
 expect(squadPlayer,'Squad catalog must contain the selected player').toBeTruthy();
 await expect(row.getByRole('button',{name:'Убрать',exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Импортировать состав Sports',exact:true})).toBeVisible();
 const roster=page.getByLabel('Хоккейный состав, все 17 активны');
 const rosterCards=roster.locator('article');
 await expect(rosterCards.first()).toBeVisible();
 const box=await rosterCards.first().boundingBox();
 if(testInfo.project.name==='desktop-chromium') expect(box!.width).toBeLessThan(90);
 else expect(box!.width).toBeGreaterThan(200);
 await roster.screenshot({path:`output/playwright-test-results/khl-roster-${testInfo.project.name}.png`});
 const epBeforePast=await row.locator('td').nth(10).innerText();
 await page.getByRole('combobox',{name:'Период статистики'}).selectOption('previous');
 const previous=historicalTableStats(squadPlayer.previousSeasonStats!);
 for(const key of ['toiSeconds','ppToiSeconds','pkToiSeconds','attackZoneSeconds'] as const) await expect(row).toContainText(formatToi(previous.totals[key].value));
 await expect(row.locator('td').nth(12).locator('span')).toHaveText(formatKhlNumber(previous.totals.shotsOnGoal.value));
 await expect(row.locator('td').nth(13).locator('span')).toHaveText(formatKhlNumber(previous.totals.goals.value));
 await expect(row.locator('td').nth(10)).toHaveText(epBeforePast);
 await page.screenshot({path:`output/playwright-test-results/khl-previous-season-${testInfo.project.name}.png`,fullPage:true});
 await page.getByRole('combobox',{name:'Период статистики'}).selectOption('season');
 await expect(row).toContainText(formatToi(squadPlayer.seasonStats!.totals.attackZoneSeconds.value));
 await page.screenshot({path:`output/playwright-test-results/khl-statistics-refreshed-${testInfo.project.name}.png`,fullPage:true});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
});

async function refreshStatistics(page: Page, historyWindow: 5 | 10 | 20 = 5, update?: () => Promise<unknown>) {
 const refresh=page.getByRole('button',{name:'Обновить статистику',exact:true});
 const status=refresh.locator('..').getByRole('status');
 for(let attempt=0;attempt<3;attempt++) {
  await expect(refresh).toBeEnabled({timeout:30000});
  const pages:Promise<KhlPlayer[]>[]=[];
  const capture=(response:Response)=>{
   const url=new URL(response.url());
   if(url.pathname==='/api/machete/khl/players' && url.searchParams.get('historyWindow')===String(historyWindow) && response.request().method()==='GET') {
    pages.push(response.json().then(({data})=>{
     if(data.packed){
      const contestId=url.searchParams.get('contestId');
      if(!contestId)throw new Error('Missing KHL contest ID');
      return unpackKhlPool(data.packed,contestId);
     }
     if(!Array.isArray(data.players))throw new Error('Missing KHL player rows');
     return data.players as KhlPlayer[];
    }));
   }
  };
  page.on('response',capture);
  try {
   const response=page.waitForResponse(r=>{
    const url=new URL(r.url());
    return url.pathname==='/api/machete/khl/players' && url.searchParams.get('historyWindow')===String(historyWindow) && r.request().method()==='GET';
   });
   if(attempt===0 && update) await update();
   else await refresh.click();
   const catalogResponse=await response;
   expect(catalogResponse.status()).toBe(200);
   await expect(refresh).toBeEnabled({timeout:30000});
   const players=(await Promise.all(pages)).flat();
   const message=await status.innerText();
   if(message==='Статистика обновлена.') {
    expect(players.length).toBeGreaterThan(0);
    expect(new Set(players.map(player=>player.id)).size).toBe(players.length);
    return players;
   }
   // A published revision may change between catalog pages. Exercise the UI's
   // explicit retry; unrelated errors and persistent conflicts still fail.
   expect(message).toBe('Каталог изменился во время загрузки. Повторите выбор окна.');
   if(attempt<2) {
    const contestId=new URL(catalogResponse.url()).searchParams.get('contestId');
    expect(contestId).toBeTruthy();
    await waitForKhlPublication(page,contestId!);
   }
  } finally {
   page.off('response',capture);
  }
 }
 throw new Error('KHL catalog changed during all three bounded refresh attempts.');
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#sync-status */
async function waitForKhlPublication(page: Page, contestId: string) {
 // The hourly importer legitimately publishes revisions throughout its cycle.
 // Wait for that reported cycle to end instead of spending every retry on it.
 await expect.poll(async()=>{
  const result=await page.request.get(`/api/machete/khl/sync-status?contestId=${encodeURIComponent(contestId)}`);
  expect(result.status()).toBe(200);
  const status=(await result.json()).data;
  expect(status.interrupted,'An interrupted import must not be hidden by retries').toBe(false);
  return status.runningSince;
 },{timeout:120000,intervals:[1000,2000,5000],message:'KHL publication must finish before retrying the complete catalog'}).toBeNull();
}
