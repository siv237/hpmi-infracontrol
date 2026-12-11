# API-токены: машинный доступ к /api/* с правами

> **Железобетонное правило:** весь API работает через ЕДИНСТВЕНную сессию
> InfraControl к каждому BMC (`sessionsByHost`) — то, что делает токен, видно
> в той же «универсальной консоли», что и у браузеров. Прямые подключения
> к BMC в обход ядра (веб/WS 9666/JViewer/отладочные скрипты) запрещены
> насовсем — см. AGENTS.md.

Долгоживущие Bearer-токены (`ic_...`) для агентов/скриптов: вход без
логина/пароля, уровень прав, привязка к конкретным машинам, срок, отзыв.
Управление — страница «Пользователи → API» (только администратор).
Реализация: `server/tokens-store.js` (хранение), `server/acl.js` (зоны
маршрутов), интеграция — `server/index.js`.

## Модель

- **Секрет**: `ic_` + 48 hex (`crypto.randomBytes(24)`). В
  `data/apitokens.json` (mode 0600) лежит **только sha256-хэш**; plaintext
  выдаётся один раз при создании/ротации. Сравнение — timing-safe.
- **Уровень (level)**:
  - `ro` — только чтение;
  - `rw` — чтение + управление (консоль/ввод, ISO/монтирования, питание);
  - `all` — всё, включая админские операции (серверы, пользователи, токены).
- **Машины (servers)**: список id серверов; пустой = весь парк. Вне списка —
  403 «сервер вне прав токена»; списки (`/api/servers`, `/api/overview`,
  `/api/mounts`, агрегаты IPMI) фильтруются, а не скрываются целиком.
- **Срок**: `expiresAt` (при создании — `expiresInDays`), `enabled` — рубильник.
- **Аудит**: `lastUsedAt`/`lastUsedIp` (обновка не чаще раза в минуту); создание/
  ротация/удаление пишутся в общий журнал событий (`db.addEvent`).

## Зоны маршрутов (server/acl.js)

Единая таблица `routeArea(method, pathname)` → `read | manage | admin | null`;
ролевые проверки людей (`admin`/`user`) к токенам не применяются — только
уровень. `admin`-зоны: CRUD серверов/пользователей/токенов, `PUT /api/ui`.
`manage`: `connect/disconnect/keys`, ISO-upload/rename/delete, `mounts`
PUT/DELETE/recover, `ipmi/power`. `read`: инвентарь/обзор/аппарат, метрики и
SEL (кроме mark-read — тоже read), `snapshot/*`, `session/*`, списки ISO.
`/api/me`, `/api/login` — вне зон (самообслуживание).

## Аутентификация

`authUser`: сначала память сессий браузера (`authSessions`), затем
`verifyToken(Bearer)`. Принципал токена: `{type:'token', id, name,
login:'api:<name>', role:'token', level, servers}`. Заголовок тот же:
`Authorization: Bearer ic_...` — фронт и браузерные сессии не затронуты.

```bash
curl -H "Authorization: Bearer $TOKEN" $B/api/servers          # список (фильтр по машинам)
curl -X POST -H "Authorization: Bearer $TOKEN" -d '{"serverId":"<id>"}' $B/api/connect
curl -X POST -H "Authorization: Bearer $TOKEN" -d '{"token":"<ct>","steps":[...]}' $B/api/keys
```

## Ввод: /api/keys и /api/text

- `POST /api/keys {token, steps:[{c,d}], delay?, wait?}` — сырые HID-шаги;
  `wait:true` — ответ после исполнения очереди (агенту не надо угадывать лаг).
- `POST /api/text {token, text, wait?, delay?, layout?, switch?}` — серверный
  конвертер текст→HID (`server/hid.js`): US + кириллица ЙЦУКЕН (Alt+Shift),
  `.`/`,`/`/` следуют раскладке; раскладка хранится на сессии (`hidLayout`).
  `switch` — сочетание переключения раскладки (`"alt+shift"`, `"ctrl+shift"`,
  `"win+space"`, разбор `parseCombo`), 400 на мусоре.
- Потеря первого HID-пакета после паузы (S4): `typeSteps` прогревает канал
  пустым отчётом при простое >2 с (иначе «abc» набиралось как «bc»).
- UI: панель «Вставка текста в консоль» на вкладке «Консоль»
  (`web/js/console-paste.js`) — поток чанками по 24 симв. через /api/text
  (wait), прогресс, пауза, стоп, поле сочетания раскладки.

## Наблюдаемость

- `GET /api/sessions` (admin) — все консольные сессии ядра (правило одной
  консоли): состояние, экран, kvm-sharing holder. Жизненный цикл и грабли —
  [console-session-lifecycle.md](console-session-lifecycle.md).

## KVM-сессии от токенов: авто-освобождение узла

Одна консоль на BMC; упавший агент без `/api/disconnect` «забивал» узел
навсегда. Сессия, поднятая токеном, помечается `apiToken`; при отсутствии
браузерных WS-клиентов и тишине в `keys/snapshot/session` дольше
`IRMC_API_KVM_TTL_MIN` (по умолчанию 15 мин) она закрывается наблюдателем
с записью в журнал. Браузерные сессии не трогаются.

## Эндпоинты управления (admin)

- `GET /api/tokens` — список (маски: префикс `ic_ab12cd3…`, без хэшей) + `levels`;
- `POST /api/tokens` `{name, level, servers, expiresInDays?}` → `{token, secret}` (секрет единожды);
- `PUT /api/tokens/:id` `{name?, level?, servers?, enabled?, expiresAt?, rotate?}` → при `rotate` — новый `secret` (старый мертв сразу);
- `DELETE /api/tokens/:id` — мгновенный отзыв.

## Границы и замечания

- Инлайн-пробы (`/api/check`, `/api/platforms/probe` с сырым host/cred)
  адресуют произвольный хост — привязка к машинам их не ограничивает (нужны
  креды проверяемой машины в теле запроса).
- Токен уровня `all` = по правам администратор, но это отдельный принципал:
  удаление токена не влияет на учётки людей.
- Хранение — JSON-файл рядом с users/servers (паттерн сторя); для масштаба
  парка токенов этого достаточно, инвалидация мгновенна (чтение на запрос).

Связано: [project-status.md](project-status.md), [db-schema.md](db-schema.md)
(журнал событий), [testing.md](testing.md) (`test/tokens-acl.test.js`).
