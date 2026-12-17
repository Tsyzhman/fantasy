# Футбольная статистика Fantasy Scout

Базовый адрес — `https://fantasy.tsyzhman.ru`. Все пять запросов используют HTTPS, метод GET и возвращают JSON. Для первой загрузки достаточно узнать ID лиги, получить календарь и запросить статистику нужного матча или тура.

## Получить ключ

1. Откройте [Профиль → Персональные ключи агентов](https://fantasy.tsyzhman.ru/profile#agent-key-heading).
2. Создайте ключ с названием интеграции и сроком действия. Для статистики оставьте только разрешение **Читать календарь и статистику футболистов** (`stats:read`). Снимите предварительно выбранное чтение составов, если оно не требуется.
3. Сохраните ключ в менеджере секретов. Профиль показывает его один раз. Передавайте ключ в заголовке `Authorization: Bearer <ключ>`. Ключ в адресе, браузерный сеанс и ключ без `stats:read` не дают доступа. Старые ключи сохраняют прежние разрешения.

В примерах ключ уже сохранён в переменной окружения `FANTASY_STATS_KEY`. Чтобы сменить ключ, создайте новый, обновите его на стороне интеграции и отзовите предыдущий в профиле.

## Быстрый старт

Пример для PowerShell загружает календарь английской Премьер-лиги и проверяет статистику Мартина Эдегора.

```powershell
$base = 'https://fantasy.tsyzhman.ru'
$headers = @{ Authorization = "Bearer $env:FANTASY_STATS_KEY" }
$calendar = Invoke-RestMethod "$base/api/leagues/47/matches?season=2026%2F2027" -Headers $headers
$calendar.matches | Where-Object { $_.roundNumber -eq 1 } |
  Select-Object matchId, roundNumber, kickoffUtc, status, finished
$game = Invoke-RestMethod "$base/api/matches/5795363/stats" -Headers $headers
$player = $game.players | Where-Object playerId -EQ 534670
$player | Select-Object playerId, optaId, name, team
$player.stats | Select-Object minutes_played, goals, assists, xg, xa, xgot, accurate_passes, passes_total
```

Пример для curl получает весь 15-й тур одним запросом, если в нём до 20 матчей со статистикой.

```bash
curl --fail-with-body -sS -H "Authorization: Bearer $FANTASY_STATS_KEY" \
  'https://fantasy.tsyzhman.ru/api/leagues/47/stats?season=2026%2F2027&round=15'
```

## Ресурсы

| Путь | Результат |
| --- | --- |
| `/api/leagues` | `leagues[]` с `leagueId`, названием, страной и `seasons[]`. У каждого сезона есть строка `season` и признак `isCurrent`. |
| `/api/leagues/{leagueId}/matches` | Календарь сезона в `matches[]`, включая будущие и перенесённые матчи. Можно указать `season` и `round`. |
| `/api/matches/{matchId}/stats` | Один объект с `match`, `coverage`, `teamStats[]` и `players[]` обеих команд. Параметры запроса не требуются. |
| `/api/leagues/{leagueId}/stats` | Матчи со статистикой. Опциональные параметры `season`, `round`, `limit`, `cursor`. Каждый элемент `matches[]` имеет структуру ответа одного матча. |
| `/api/players/{playerId}/stats?leagueId=47` | Такая же страница с одним выбранным игроком в каждом матче. Обязателен `leagueId`. Доступны те же фильтры, что у выборки по лиге. |

Используйте идентификаторы FotMob в десятичной записи. Пример для АПЛ — `47`, для РПЛ — `63`. Сезон берите из `/api/leagues`. Без параметра `season` выбирается текущий сезон лиги. Сезон через два года записывается как `2026/2027`, в URL — `2026%2F2027`. Для чемпионата в одном календарном году подойдёт, например, `2026`.

Для выгрузки по лиге или игроку `limit` задаёт от 1 до 20 матчей, по умолчанию 20. Матчи идут по возрастанию ID. Пока `nextCursor` не равен `null`, передавайте его в `cursor` со всеми исходными фильтрами. Для хронологии сортируйте результат по `match.kickoffUtc`. Календарь выдаётся целиком до 2 000 матчей. При превышении укажите тур.

## Идентификаторы и календарь

**Для связи с листом `fotmob` используйте `playerId`, даже если колонка в таблице подписана `optaId`.** Например, в матче `5795363` у Мартина Эдегора `playerId` равен `534670`, а фактический `optaId` равен `"184029"`. Это разные системы нумерации. Если отдельного ID Opta в протоколе нет, возвращается `null`.

| Столбец листа | Поле JSON |
| --- | --- |
| `matchID` | `match.matchId` или `players[].matchId`, числовой FotMob ID матча |
| `optaId` на листе | `players[].playerId`, числовой FotMob ID игрока |
| `name`, `team` | `players[].name`, `players[].team`. Клуб матча идентифицирует `teamId`. |
| `tour` | `match.roundNumber` для числового тура. Исходная строка этапа или тура хранится в `match.round`. |
| `games_names[k]` | `match.homeTeam.name` и `match.awayTeam.name` в порядке хозяева — гости |
| Статус | `match.status`, `match.started`, `match.finished`, `match.cancelled` |

У календаря поля матча находятся непосредственно в `matches[]`. `kickoffUtc` — время начала в UTC, `homeTeam.score` и `awayTeam.score` — счёт. Возможные статусы включают `SCHEDULED`, `LIVE`, `FINISHED`, `POSTPONED` и `CANCELLED`. Для отбора сыгранных матчей используйте `finished` вместе с `cancelled`. При отсутствии номера тура вернётся `null`. Время обновления календарной записи и детализации указано отдельно в `updatedAt` и `detailFetchedAt`.

Для повторного импорта обновляйте запись по паре **(`matchId`, `playerId`)**. Футболист может сменить клуб, а матч — дату или тур. В `players[]` включены и заявленные запасные, если источник передал их в протоколе. Для отбора сыгравших используйте `stats.minutes_played > 0` с учётом того, что короткий выход может иметь нулевые минуты.

## Показатели одного игрока

Фрагмент ответа на `GET /api/matches/5795363/stats` с частью полей одного футболиста.

```json
{
  "match": { "matchId": 5795363, "leagueId": 47, "season": "2026/2027", "round": "1", "roundNumber": 1, "finished": true },
  "coverage": "detailed",
  "players": [{
    "matchId": 5795363, "playerId": 534670, "optaId": "184029", "name": "Martin Ødegaard", "teamId": 9825, "team": "Arsenal",
    "stats": { "minutes_played": 76, "goals": 1, "assists": 0, "xg": 0.21, "xa": 0.1, "xgot": 0.16, "accurate_passes": 52, "passes_total": 56 },
    "rawStats": { "accurate_passes": { "value": 52, "total": 56, "type": "fractionWithPercentage" } }
  }]
}
```

Каждая строка относится к одному матчу. `stats` содержит стабильные имена показателей, `rawStats` — исходные ключи индивидуального протокола с `value`, а при наличии с `total`, `type` и `bonus`. Дополнительные поля источника, например скорость, дистанция и спринты, доступны в `rawStats`. Повтор одного показателя в нескольких разделах протокола не удваивает значение. Ноль — известное значение, `null` — нет данных. Доли вычислены как число успешных действий, делённое на число попыток, без округления до процентов. При отсутствии знаменателя или при нуле доля равна `null`.

| Группа | Ключи в `players[].stats` |
| --- | --- |
| Участие и результат | `rating_title`, `minutes_played`, `goals`, `assists`, `xg`, `xgot`, `xa`, `xa_xg`, `expected_goals_non_penalty` |
| Удары и создание моментов | `total_shots`, `shots_on_target`, `shots_off_target`, `blocked_shots`, `big_chance_missed`, `chances_created`, `key_passes` |
| Владение | `touches_opp_box`, `touches`, `recoveries`, `passes_into_final_third`, `corners`, `dispossessed` |
| Передачи | `passes_total`, `accurate_passes`, `accurate_passes_ratio`, `long_balls_total`, `long_balls_accurate`, `long_balls_accurate_ratio`, `crosses_total`, `accurate_crosses`, `accurate_crosses_ratio` |
| Защита | `tackles_succeeded`, `tackles_total`, `tackles_succeeded_ratio`, `tackles_won`, `clearances`, `headed_clearance`, `interceptions`, `defensive_actions`, `dribbled_past`, `shot_blocks` |
| Единоборства | `duel_won`, `duel_lost`, `ground_duels_won`, `ground_duels_total`, `ground_duels_won_ratio`, `aerial_duels_won`, `aerial_duels_total`, `aerial_duels_won_ratio` |
| Обводки, фолы и карточки | `dribbles_succeeded`, `dribbles_total`, `dribbles_succeeded_ratio`, `was_fouled`, `fouls`, `penalties_won`, `yellow_card`, `red_card` |
| Вратарь | `saves`, `goals_conceded`, `xgot_faced`, `goals_prevented`, `keeper_diving_save`, `saves_inside_box`, `keeper_sweeper`, `punches`, `player_throws`, `keeper_high_claim`, `clean_sheet` |
| Командные значения для таблицы | `team_xg`, `team_xa` |

`team_xg` и `team_xa` повторяют логику листа и складывают опубликованные индивидуальные значения клуба за этот матч. Если значений нет, возвращается `null`. Отдельные командные показатели источника находятся в `teamStats[]`. Они могут отличаться из-за округления. Например, у «Ковентри» в матче `5795363` сумма индивидуальных xG равна 0,21, а командный xG равен 0,20.

Состав описывают `started`, `substitutedIn`, `substitutedOut`, `position`, `shirtNumber`, `isGoalkeeper` и `isHome` у игрока. В `shots[]` перечислены отдельные удары с минутой, координатами, типом, результатом, xG и xGOT. Поля `normalizedX` и `normalizedY` выражены в процентах поля от 0 до 100.

При переносе формул листа учитывайте три различия.

1. `stats.total_shots` берётся из индивидуальной статистики. Число событий на карте можно получить как `player.shots.length`. Источник иногда отдельно учитывает автоголы и корректирует протокол. Если в протоколе нет общего числа ударов, поле может быть пустым даже при наличии событий.
2. Лист может показывать ноль для долей без попыток. Для сохранения такого отображения подставляйте ноль в интерфейсе. В базе интеграции сохраняйте `null`, чтобы отличать отсутствие данных от нулевой точности.
3. При отсутствии счётчика карточек в статистике API берёт подтверждённые карточки из событий. Вторая жёлтая с удалением учитывается в числе жёлтых и красных. Протоколы FotMob могут обновляться после выгрузки в таблицу.

## Полнота данных и повторы

- В календаре `hasPlayerStats` означает наличие строк футболистов, `hasDetailedStats` — наличие сохранённой детализации. Завершение матча и поступление статистики могут происходить в разное время.
- В старом календаре часть туров и результатов может отсутствовать. Для завершённой игры без счёта в календаре API проверяет голы команд по событиям матча с учётом автоголов. Необъяснимое расхождение оставляет счёт пустым. При отсутствии тура в календаре используется тур подтверждённого матча, если детализация уже загружена.
- `coverage: "detailed"` означает, что протокол сопоставлен со всеми возвращёнными игроками. У запасного без выхода возможен пустой `rawStats`. Отдельные метрики зависят от турнира и позиции.
- `partial` означает, что детальный протокол сопоставлен с частью строк. `basic` означает, что доступны сохранённые базовые данные. При `none` список игроков пуст, в том числе у будущего матча.
- Запросы по лиге и игроку читают сохранённые данные. Для старого завершённого матча без детализации вызов `/api/matches/{matchId}/stats` попытается восстановить её по известному ID, если доступен исходный протокол. Делайте такие запросы последовательно. При занятости или недоступности источника используйте базовые поля и повторите запрос позднее. Успешная загрузка сохраняется и для последующих выборок по туру и игроку. Общий HTTP-кэш отключён.

## Ошибки

Ответ содержит `error.code` и `error.message`. При `400` проверьте параметры, формат ID и сезон. При `401` проверьте ключ, срок действия и активность аккаунта. При `403` проверьте право `stats:read` и отправляйте запрос со своего сервера. При `404` проверьте ID матча или наличие сезона. Лимит — 120 запросов статистики в минуту на ключ. При `429` подождите 60 секунд по заголовку `Retry-After`. При `5xx` повторите запрос с увеличивающимся интервалом.
