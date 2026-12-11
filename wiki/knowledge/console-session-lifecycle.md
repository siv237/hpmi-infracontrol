# Жизненный цикл консольной сессии (одна консоль на BMC)

Сессия ядра (`sessions`/`sessionsByHost` в `server/index.js`) — единственная
на сервер парка; браузеры и API-токены пользуются ею вместе (правило в
AGENTS.md). Страница фиксирует, как сессия рождается, переживает рестарты и
обязана умирать — и какие грабли уже наступили.

## Рождение и переиспользование

- `POST /api/connect {serverId}`: живая сессия по хосту **переиспользуется**
  (тот же токен), `starting` ждёт `waitLive`, зависшая — освобождается и
  поднимается заново; рванувшая (`error/closed` с cred) восстанавливается на
  месте. Никакого «второго connect» к BMC — только через `sessionsByHost`.
- Сессия от API-токена помечается `apiToken`; при тишине
  `keys/snapshot/session` дольше `IRMC_API_KVM_TTL_MIN` (15 мин) закрывается
  наблюдателем — упавший агент не «забивает» консоль.

## Штатная смерть (обязательна)

- `closeSession` → `cli.close()`; для S4/IVTP это STOP_IMMEDIATE +
  **KVM_DISCONNECT (тип 54)** — без него SP-X держит слот «для реконнекта»,
  следующая сессия — слайв с blank (детали: [irmc-s4-ivtp.md](irmc-s4-ivtp.md)).
- `SIGTERM/SIGINT` → `bye()`: всем сессиям `manualClose=true` (не плодить
  реконнектов), закрытие, grace 1.5 с на отправку пакетов. Юнит:
  `KillMode=control-group`, `TimeoutStopSec=20`; `start.sh` форвардит TERM
  в node.
- Ручной `./start.sh` при занятом порту: **сначала TERM по pid слушателя и
  ожидание до 15 с**, `fuser -k` (SIGKILL) — только если не отреагировал.
  Порядок принципиален: SIGKILL = нет KVM_DISCONNECT = призрак в слоте.

## Смерть нештатная и восстановление

- Рестарт/крах ядра убивает все токены (сессии в памяти). Браузерный noVNC
  с `reconnect=1` долбится на мёртвый `/vnc?token=` (404) и показывает
  «Ошибка подключения к серверу» сам. Лечит `reviveConsole()`
  (`web/js/console.js`): снапшот-цикл ловит 404/`no session` → сброс iframe
  → `connectConsole` (тот же serverId, правило одной сессии не нарушается).
- Реконнект ami-soc (`scheduleReconnect → restartSession`) делает новый
  веб-логин → новая портал-сессия BMC (sid), старые висят до таймаута —
  дыра в [backlog.md](backlog.md).

## Диагностика

- `GET /api/sessions` (admin) — все сессии ядра: состояние, размеры,
  `kvm-sharing` (статусы/holder из IVTP 51).
- `fbNonZero` в `GET /api/session/<token>` считает **весь** фреймбуфер
  (раньше — первые 400k пикселей: консоль с текстом внизу давала ложное
  «нет видео»). Настоящий индикатор кадра — `GET /api/snapshot/<token>`.
- Журнал: `journalctl -u infracontrol` — «[s4] HTML5/WS-сессия ok, sid» на
  каждый логин портала; аномальный рост sid = шторм реконнектов.

Связано: [api-tokens.md](api-tokens.md), [irmc-s4-ivtp.md](irmc-s4-ivtp.md),
[console-performance.md](console-performance.md), [backlog.md](backlog.md).
