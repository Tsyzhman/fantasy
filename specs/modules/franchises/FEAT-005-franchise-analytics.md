---
status: active
---

# FEAT-005: Аналитика франшиз {#root}

## Простыми словами {#plain-language}
«Франшизы» — самостоятельный раздел Fantasy: пользователь выбирает чемпионаты и календарные даты, видит стиль выбора игроков, капитанов и покупок, заморозки и xФО. Все расчёты выполняет код. Модели ИИ не нужны.

## Цель и границы {#scope}
Сезон решений — 2026/27; история футболистов для формы — вся доступная до каждого тура. Начальный список H2H: 503,19,65,5,18,433,223,40,401,27,25,23. Повтор ID исключён. Стартовые составы не считаются трансферами. ALT/ФО/FFO не изменяются. Источник формулы xФО — пользовательский `резы2.xlsx`, лист «Лист1», G/N/P.

## Результат функции {#goal}
Пользователь самостоятельно сравнивает решения франшиз на выбранной дистанции. Смена фильтра не запускает сбор H2H или обращение к ИИ. Показатели объясняют стиль выбора и качество моментов, не объявляют менеджеров сильнее по одному индексу.

## Участники {#actors}
- Авторизованный пользователь любой франшизы: чтение, фильтрация, переход к профилю, локальный CSV.
- Оператор: запуск коллектора, миграция и включение расписания обновлений.
- Анонимный посетитель: вход через общую авторизацию, данные API недоступны.

## Сценарии {#scenarios}
1. Открыть «Франшизы», выбрать чемпионаты и включительный диапазон дат, получить пересчитанные рейтинги и знаменатели.
2. Выбрать название франшизы на графике, в таблице или списке; посмотреть менеджеров, прогнозы, форму и гипотезы.
3. Открыть xФО: сравнить полные XI и их фактические очки, проверить покрытие лиг и замены отсутствующих компонентов нулями по Excel.
4. Открыть заморозки: увидеть частоту, завершённые эффекты, замороженных/выпущенных и исходную доску.
5. Выбрать пустую дистанцию: явное отсутствие составов, без возврата к данным всего сезона.

## Контракты {#contracts}
Рейтинги и все знаменатели применяют одни фильтры лиг/дат. Франшиза в UI выбирает профиль внутри общей сопоставимой выборки. Состояние фильтров сохраняется в URL. Для старых решений запрещено использовать будущие матчи и текущий пересчёт прогнозов. Служебный сбор недоступен через публичный GET. Готовый снимок публикуется целиком после сохранения исходных H2H-записей; сбой не заменяет рабочий снимок неполным результатом.

Диапазон дат включает тур, если дата его первого матча в Europe/Moscow находится между обеими границами включительно. Тур учитывается целиком, без дробления XI и решений на отдельные матчи. Номер тура остаётся подписью внутри лиги. Тур без известной даты не входит в календарный диапазон; число таких туров раскрывается. Неполное покрытие xФО не исключает лигу или её составы из остальных расчётов.

Личные рейтинги стиля, формы и xФО используют всю доступную историю личных команд менеджера, включая резерв, заморозку и лиги вне турнирной заявки франшизы. Коллектор получает личные команды из профилей текущих участников и по Sports ID всех участников турнирных таблиц, включая вышедших из состава и игроков без H2H-профиля. Служебный суффикс заголовка страницы не входит в имя менеджера. Дополнительные личные наблюдения не меняют турнирную выборку обычной франшизы. «шизы» агрегирует личные наблюдения всех своих участников. Один состав команды/лиги/тура загружается и хранится один раз; принадлежность нескольким группам задаётся явно. Внутри одной группы наблюдение не дублируется. Отсутствующий XI не считается нулевым результатом.

Если одному футбольному туру соответствуют несколько H2H-дуэлей, XI сохраняет один вес в рейтинге франшизы. Он входит в турнирную выборку, если по исходным данным был в основе хотя бы одной из этих дуэлей (`active` — логическое «или» по дуэлям). Резерв в другой дуэли не исключает этот XI и не создаёт второго наблюдения. Личные рейтинги по-прежнему учитывают уникальную личную историю независимо от участия в основе.

Реестр `scripts/franchise-analytics/franchises.json` содержит 74 уникальные франшизы из пользовательского `шизы.xlsx` и 24 личных профиля второго листа. Личные профили образуют группу «шизы» с внутренним ID −1. У группы нет основы, резерва, досок и заморозок. Список групп остаётся доступен и при пустом календарном диапазоне.

## Управляющие документы {#governing-specs}
Существующий продуктовый канон: `specs/common/main.md`; архитектура и доступ: `specs/common/structure.md`, session auth. Доступ к аналитике одинаков для пользователей разных франшиз.

## Сценарии и UI {#ui}
`/franchises` доступен из общей навигации рядом с другими модулями. Фильтры: чемпионаты, включительный диапазон календарных дат, франшиза. Общий обзор, профиль франшизы, менеджеры, xФО, заморозки. The ownership/captain comparison is split into two vertically stacked plots: starting-lineup ownership (horizontal axis) at least 35% first, then below 35%. Each plot auto-scales its axes within the group and states this explicitly; horizontal ownership and vertical captain-popularity metrics are unchanged. Missing starting-lineup ownership is listed separately with profile links, never assigned to a numeric group. The purchase/form comparison is also split into two vertically stacked plots by horizontal `buy_delta`: at least 12 percentage points first, below 12 second. Both retain `buy_delta` on X and `buy_form_gap` on Y, with independent automatic ranges; missing `buy_delta` is listed separately with profile links. Charts show small (10 CSS px) abbreviated names beside every available point, without label connector lines. Label placement uses measured 10px Arial text bounds, nearby candidate positions, deterministic joint optimization with a fixed iteration budget, and unambiguous shorter name variants where necessary. Labels attach by their left or right edge, with horizontal gaps of 6–14 CSS pixels and bounded vertical offsets; the visible gap remains about 20px or less. Ambiguous proximity to another point is penalized. Shorter variants preserve the first word plus initials of subsequent words, never a generic first word alone; data points never move. Plots with over 40 rows retain a minimum width of 960px and a bounded height of 490px (390px for smaller groups), with horizontal scrolling to avoid squeezing dense labels. Unresolvable coincident clusters retain hover/selection and the full directory for disambiguation. Each point and label share a theme-aware color; a bounded eight-color palette is assigned using the combined point-and-label footprints, prioritizing nearby groups with the most occupied neighbor colors. Color is a local matching aid, not a metric or a permanent franchise identity. English articles and conjunctions may be omitted, and long names shortened without changing canonical names or silently merging distinct labels. Full names remain in tooltips, selected details and an expandable searchable directory with both exact metric values. The directory supports alphabetical and descending metric order, including explicit missing values. Selecting a point or directory row highlights the franchise and exposes its values and profile link. Search highlights matching points without changing the population or axis scale. Plot height uses only the two bounded sizes above; mobile retains a horizontally scrollable plot above the directory so labels keep their text size. Coincident points remain individually selectable through the directory. Mouse, keyboard and touch selection are supported. Числовые ID остаются только внутренними ключами. Таблицы сортируются, единицы и знаменатели раскрыты. Светлая/тёмная темы и мобильный вид. Пустой диапазон не подменяется всем сезоном. Ссылка сохраняет выбранный диапазон.

Под фильтрами поясняется общая календарная отсечка по дате начала тура в Москве. Список «Какие чемпионаты вошли в расчёт» показывает число составов каждой выбранной лиги для текущей франшизы или всех франшиз; пустые лиги сохраняются с явным нулевым покрытием. Таблица xФО по чемпионатам объясняет отсутствие полного XI, не скрывая лигу.

League choices remain visible in the filter form alongside the date controls. Users can choose one league quickly, combine several leagues with checkboxes, or restore all leagues. At least one league remains selected. Valid date, league and completion changes apply automatically after a short pause; the existing submit button applies immediately and retries the current request. Invalid or incomplete dates display an explanation and do not request a misleading report. Pending changes hide the previous report until the matching response arrives. Superseded requests and pending timers are cancelled; their results cannot replace the current selection. Applied filters remain in the URL together with the selected franchise and are restored on reload.

## Математика стиля {#style}
Владение XI — среднее H2H-владения 11 игроков. Ориентир общего поля взвешен владением и позициями, относится к ростеру 15 игроков. Капитанский ориентир: sum(cap²)/sum(cap). Ориентир покупок — положительный прирост H2H-владения, не полный журнал трансферов. Форма — средние серверные очки последних 5 выходов (минимум 3), рост формы — последние 3 против предыдущих 3–7 с порогом +2. Усреднение: сначала состав/тур, затем лига, затем равный вес выбранных лиг. Рейтинг редкости: 40% ранг владения относительно сравниваемых франшиз +30% редкость капитана +30% низкий прирост владения покупок. Он не оценивает мастерство. Отсутствующие значения не равны нулю.

## Прогнозы и время {#time}
Для решения используются только матчи до начала тура (консервативно kickoff+3h) и снимки, сохранённые до kickoff. Текущий пересчёт сервера подписан отдельно и не объясняет прошлые решения. Гипотезы причин расхождений не используют бюджет и не выдаются за причинные доказательства.

Исторический снимок планирования связывается с туром по лиге и точному времени первого матча в UTC: номера тура у провайдеров могут различаться и иметь алиасы. Из подходящих снимков выбирается последний сохранённый до дедлайна. Совпадающие алиасы дедуплицируются; разные данные с одинаковым временем сбора останавливают расчёт. Отсутствие снимка для точного дедлайна остаётся отсутствием прогноза, без подстановки соседнего тура.

## xФО {#xfo}
Это ретроспективная оценка сыгранного матча: xG×стоимость гола +3×xA +очки времени +карточки +возвраты/сейвы +ожидаемые очки обороны +явная поправка за спарку. Стоимость гола GK/DEF=6, MID=5,FWD=4. Очки времени: выход +1, >=60 минут +1, >=90 минут MID/FWD +1. Карточки: −YC−3×RC; GK saves//3, остальные recoveries//3. Поправка за спарку по умолчанию 0, для двойного тура считаются отдельные матчи, не повторный бонус.

При >=60 минут оборонный компонент строго по формуле Excel: GK/DEF =4P(0;λ)−P(2;λ)−P(3;λ)−2P(4;λ), MID=P(0;λ), FWD=0. λ — xG соперника за матч; хвост 5+ в исходной формуле не включён и не исправляется молча. Как в IFERROR исходного Excel: пустой xG/xA/сейвы/возвраты допускается заполнить нулём только при известных минутах и xG соперника (есть подробная статистика матча). Число оценок с такой подстановкой показано отдельно. xGA не подменять нулём; матч без подробной статистики исключать. При достоверном невыходе — xФО=0; неизвестный статус — нет оценки. Сохранённые результаты Excel не являются каноном при расхождении с формулой.

Рейтинг: средний полный xФО XI за завершённый тур без капитанского удвоения. Включать только полностью покрытый состав с известным фактическим результатом H2H для честного сравнения на тех же наблюдениях, показывать количество/долю покрытых составов и недоступные лиги. Частичный xФО можно показать только явно как частичный. Реальные ФО берутся из H2H для тех же 11 игроков без капитанского множителя: H2H отдаёт очки капитана уже удвоенными, поэтому перед суммированием их нужно разделить на 2. xФО каждого игрока также учитывается ровно один раз. Во всех рейтингах франшиз, менеджеров и лиг рядом показываются xФО, реальные ФО и ФО−xФО. Сравнивается выбранный XI, а не официальный итог после автозамен. ФО−xФО — реализация выше/ниже оценки по моментам, не доказательство везения. Старый снимок с капитанским удвоением не должен показываться под новыми подписями до пересчёта. Результаты после тура не используются в оценке формы до покупки.

## Заморозки {#freezes}
Явный exchange в таблице франшизы, замена последними k действующими игроками на доске. Проверка по отдельной доске обязательна. Тур определяется явным H2H ID, а при его отсутствии — фактическими Sports-матчами или однозначной датой доски; номер тура внутри этапа не является глобальным номером. Противоречивые источники останавливают публикацию. Успех: сумма очков выпущенных больше суммы замороженных. Текущие/непроверенные эпизоды не входят в итоговую успешность. Диапазон фильтрует и числитель, и знаменатель частоты.

Если один Sports match ID присутствует в нескольких календарных турах, сохраняются все его привязки. Пересечение кандидатов известных матчей и доступной календарной даты должно оставить ровно один тур; несовместимые или неоднозначные данные останавливают публикацию. Неизвестный match ID не создаёт кандидата; при отсутствии известных матчей сохраняется однозначное определение по дате. Проверка фактической доски может менять только состояния с тем же source, франшизой, лигой и футбольным туром; другая дуэль того же тура сохраняет свои состояния и историю.

Разные роли одного менеджера в разных H2H-дуэлях одного футбольного тура допустимы. Заморозки, замены, результаты и исходные роли сохраняются отдельно для каждой source-доски; их нельзя сворачивать в выдуманную общую дуэль. Сводный флаг `frozen` у единственного XI означает заморозку хотя бы в одной дуэли; одновременно `active=true` и `frozen=true` допустимы, когда относятся к разным дуэлям. Этот сводный флаг не подменяет историю эпизодов и не исключает XI, сыгравший в другой дуэли. Противоречивые записи одной и той же source-доски по-прежнему останавливают публикацию; произвольный выбор последней записи запрещён.

## Данные и обновление {#data}

Снимок v3 хранит названия полей составов и покупок один раз для каждой таблицы. В строке сохраняется каждое значение, включая ноль, отсутствие данных и личные составы. Читатель поддерживает v1 и v2, восстанавливает объекты v3 и отклоняет неоднозначные столбцы, неполные строки и повторные составы. Лимиты составляют 64 МиБ для gzip и 192 МиБ после распаковки.

При восстановлении после сбоя экспорта оператор может передать готовый файл через `ops/franchises-sync.sh --publish-only /absolute/path/snapshot.json.gz`. Импорт проверяет контрольную сумму, возраст, счётчики качества и совпадение исходных файлов с рабочим томом. Дата сбора данных сохраняется. Публикация происходит только после сохранения всех исходных записей. До первой публикации v3 необходима рабочая версия сайта с поддержкой v3. Для возврата к более раннему читателю сначала возвращают совместимый снимок.
Повторно используемый Python-сборщик читает публичный H2H и БД, не использует LLM. Подготовка тяжёлых признаков выполняется пакетно, браузер получает агрегаты. Составы, пулы владения и доски сохраняются в `franchise_h2h_squads`, `franchise_h2h_rounds`, `franchise_h2h_states`. Готовый снимок хранится в PostgreSQL в `franchise_analytics_snapshots`; файловый источник допускается только через явную настройку для локального анализа. Версионированный компактный снимок содержит показатели составов по турам, покрытие, события замен и ссылки на источники. Публикация снимка атомарна; ошибка сохраняет предыдущий валидный снимок. Завершённые составы и пулы восстанавливаются из БД при отсутствии локального кэша. CLI `franchises:sync` выполняет весь цикл; готовый systemd-таймер обновляет данные раз в 3 часа после отдельного включения оператором. Дата сбора видна. Ключи составов/игроков/туров уникальны. HTTP-кэш ограничен сроком, текущие туры обновляются. Память ограничена одним актуальным снимком и одним процессом сбора; запрос посетителя не запускает полный парсинг сайта.

В production сбор проходит через общую блокировку тяжёлых заданий `spec://common/INFRA-006-continuous-deployment#heavy-jobs`: полный пересчёт пула, модель и сбор франшиз выполняются последовательно. Таймер сохраняет период три часа и запускается в :10 MSK. Восстановление запрашивает JSON только для отсутствующих файлов и ограничивает размер пакетов; уже сохранённые источники не загружаются целиком в память.

Календарный индекс H2H берётся из явных списков составов/популярности; числовые ID могут иметь пропуски. Для ушедшего из этих списков тура используется сохранённый индекс только при совпадении лиги, номера тура и H2H ID. Вычитание индексов запрещено. Отсутствующий, противоречивый или повторяющийся индекс останавливает сбор и сохраняет предыдущий опубликованный снимок.

Production CLI выполняется в отдельном одноразовом контейнере с памятью до 3,5 GiB, без swap, web-сервера и планировщиков. Он использует неизменяемый образ worker, общую БД и source volume; основному worker сохраняется собственный лимит 4 GiB. Перед стартом на хосте требуется 4,5 GiB доступной памяти, включая запас 1 GiB. Агрегация по колонкам и потоковая запись подробного JSON сохраняют все наблюдения, вычисления и историю без одновременного удержания нескольких полных копий. Изменение бюджета проверяется полным контролируемым Linux-циклом, а не только синтетическим профилем. Общая блокировка тяжёлых вычислений сохраняется между контейнерами.

## API и ошибки {#api}

One worker thread owns snapshot decompression, JSON parsing, validation, aggregation and serialization. Sorted metric ranks preserve existing ties/nulls/weights exactly, including the final epsilon comparison. HTTP authentication is checked on every request. The async report cache retains the existing 24 MiB/four-entry/60-second limits, shares concurrent loads of one revision/filter key, and never publishes an old pending result after invalidation. The worker has a 768 MiB old-heap limit, at most eight pending jobs and a two-minute timeout; idle termination after one minute releases its parsed snapshot. Queue/worker/revision failures return 503 without weakening filters or serving another revision as current.
GET `/api/franchises` валидирует сезон, лиги и диапазон, возвращает агрегаты выбранной дистанции. Нет снимка: явное состояние «данные ещё не собраны». Некорректный диапазон: 400. Доступ к служебному обновлению ограничен оператором/cron. Внешние адреса формируются только из проверенных H2H путей; секреты и сырые серверные payload не передаются браузеру.

## Проверки и трассировка {#acceptance}
Проверяются формула Excel и её крайние случаи, временная отсечка, усреднение, отсутствие будущей формы, повторов, фильтры и заморозки; xФО без полных данных не ранжируется. `@spec` на collector, xФО, агрегаторе, API и UI. Интеграционная проверка на реальных данных и визуальная проверка тем/размеров.

## Ошибки и восстановление {#errors}
Неавторизованный API-запрос получает 401; неверные календарные даты/лига/сезон — 400; отсутствующий или повреждённый снимок — 503 с понятным сообщением. Неизвестные компоненты не скрываются искусственным нулём за пределами явного правила Excel. Сбой парсинга или нарушение уникальности/временной отсечки прерывает обновление. Оператор проверяет завершение процесса перед снятием оставшегося после аварии lock.

## Точки ответственности {#traceability}
- `src/app/franchises/`, `src/app/api/franchises/`: защищённый экран и API.
- `src/franchises/compact-labels.ts`: bounded placement and unambiguous display abbreviations; tests in `src/franchises/compact-labels.test.ts`.
- `src/franchises/analytics.ts`: фильтры, агрегация, рейтинги и гипотезы; контрактные проверки в `src/franchises/analytics.test.ts`.
- `src/server/franchises/snapshot.ts`: валидация и единственный кэш снимка.
- `scripts/franchise-analytics/`: сбор H2H, признаки до тура, xФО; `scripts/franchise-analytics/test_xfo.py` и workbook-fixture.
- `scripts/import-franchise-data.ts`, Prisma migration и `ops/franchises-sync.sh`: сохранение/восстановление, атомарная публикация и служебное обновление.

## Связи {#relationships}
Локальные отчёты WI-025/WI-027 — предшествующие артефакты. Используются существующие normalized core_data, архивные planning snapshots и исходные токены дизайна Fantasy.

## История {#changelog}

- 2026-11-04: WI-088 — ограничить одновременно удерживаемые копии при расчёте; согласовать бюджет 3,5/4,5 GiB с INFRA-006 при сохранении запаса хоста 1 GiB.

- 2026-10-21: WI-079 — serialize memory-heavy worker jobs and restore only missing franchise payloads; retain collection cadence.
- 2026-10-08: WI-054 — visible combined league selection and automatic calendar/completion filtering, retaining immediate submit/retry and URL restoration.
- 2026-10-04: PR #37 review — split the ownership/captain plot at 35% starting-lineup ownership (horizontal axis), with the higher group above the lower group.
- 2026-10-04: WI-048 — small abbreviated names restored beside points following user review.
- 2026-10-04: WI-047 — compact charts with searchable names, exact values and selection on desktop and mobile; remove dense label leaders.
- 2026-10-04: читаемые и выбираемые подписи графиков для расширенного набора 75 групп.
- 2026-10-03: календарные интервалы, полная личная история менеджеров, 74 франшизы и виртуальная группа «шизы» без досок и заморозок.
- 2026-09-21: отдельный модуль, диапазон туров, 12 франшиз, формула xФО и границы покрытия.

- 2026-10-04: Corrected the review split to use horizontal ownership, as requested; captain popularity remains the vertical coordinate.

- 2026-10-04: Split purchase/form plots at horizontal H2h purchase delta 12 percentage points, higher group first.

- 2026-10-04: Replace label connectors with matching point/text colors, separating nearby points with a theme-aware palette.

- 2026-10-04: Bound label placement to the immediate point neighborhood after color-preview review.

- 2026-10-04: Replace one-pass placement with measured, jointly optimized nearby labels and bounded deterministic search; dense plots retain a 960px minimum width.

- 2026-10-04: Visual review — side-attached meaningful names, stronger point exclusion, footprint-aware neighbor colors, and 100px extra height for dense groups.
