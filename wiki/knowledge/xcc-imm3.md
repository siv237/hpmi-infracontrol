# XCC / IMM3 (Lenovo xM5) — доступ и KVM

Узел: узлы кластера с BMC «XCC Web Server» (AngularJS UI `IMM3-Main`), напр.
7X21 (x3550 M5). Отличие от iRMC S4 (`ami-soc`): не IVTP/SP-X, а **APCP поверх
WebSocket** (SDK Avocent «Pilot4 RP») + REST-обвязка XClarity. IPMI по сети
может быть недоступен — не нужен.

## Аутентификация REST

- `POST /api/login` JSON `{username,password}` → `{access_token}` (+ cookie
  `_csrf_token`). Дальше **все** вызовы API: заголовок `Authorization: Bearer
  <access_token>` + `X-XSRF-TOKEN: <значение cookie _csrf_token>` + cookie.
  (Не `X-Auth-Token` — он не принимается, 401 «does not contain an access token».)
- Учётка: локальная, но если машина под управлением XClarity Administrator
  (LXCA) с managed authentication — локальный пароль переопределён LXCA;
  прямой доступ работает только при local authentication в LXCA. Проверено:
  парк-пароль не принимался, учётка от LXCA — принимается.

## Питание/статусы (без KVM-слота)

- `GET /api/dataset/imm_status_power` → `{items:[{power_state:1,...}]}`.
- `POST /api/providers/poweraction` — действия питания.
- `GET /api/providers/rp_kvm_num` → `{session, exc_session}` — занято ли KVM.

## KVM (Remote Presence)

Порядок (как в их `www/scripts/controllers/remote-console.js`):
1. `GET /api/providers/rp_session` → `{timeout, enabled}` (политика preempt).
2. `POST /api/providers/rp_cred` `{Preempt:<bool>, PreemptTimeout:<timeout+10>}`
   → `{return:0, username:<число>, password:<9>, pamsession, privilege, index}` —
   **одноразовые временные креды KVM** (живут коротко, резервируют слот index).
3. Порт KVM: `GET /api/dataset/imm_ports` → `items[0].port_remote_control`
   (по умолчанию **3900**; 5900 тоже слушает, но не HTTP/TLS — сырой сокет).
4. `wss://<bmc>:3900` — сообщения **APCP** (семейство `com.avocent`, тот же
   фрейминг, что `ibm-imm/console-apcp.js`, только транспорт WebSocket/TLS).
   Вьювер: `SDK_Pilot4/rpviewer.js` (RPViewer), первичное+видео соединения,
   логин временными кредами (`setRPCredential`), есть `getAPCPSessionId`.

## Заметки

- LXCA открывает консоль URL `https://bmc/#/remote?token=user=U,password=P...`
  (SSO-билет с временными кредами) — наш путь: получать их напрямую через
  `rp_cred` своим Bearer-токеном.
- `rp_cred` без тела `{}` → `{"return":650}`; обязательны Preempt/PreemptTimeout.
- Порты: 443 (web/REST), 3900 (KVM wss), 5900 (сырой, назначение не ясно).

## Статус InfraControl

- Модуль платформы `xcc` ещё не написан; probe честно даёт nomatch.
- План модуля: login→rp_cred→wss:3900 APCP (периспользовать фрейминг
  `ibm-imm/console-apcp.js`), HID как в IMM1/2 (USB usage, down?0:1);
  питание/статусы — REST.

## Протокол исследования KVM (реплики на живом BMC, 2026-12-11)

- **Проба 1 (успех): WS-транспорт.** `wss://bmc:3900/`, субпротокол
  **`lws-dvc-protocol`** (найден в `SDK_Pilot4/rpviewer.js`). TCP 3900 открыт,
  TLS self-signed; HTTP/TLS-handshake без WS-апгрейда сбрасывается.
- **Проба 2 (успех): APCP-setup+login.** SETUP-шаблон ibm-imm (APCP v68,
  68 байт, random[32] в 22..54) принимается (ответ `"APCP"` len=68). Логин
  сообщением **type 258** (payload 209b: user96+pass96+поля) с **временными
  кредами rp_cred** — принимается: `0x8305` result=0x00, затем BMC сам шлёт
  сессионные: `0x8302`(2.40), `0x8414`(codec offer `01000000...`), `0x8420`,
  `0x8430` (имя сессии "vkvm"), `0x8431`, `0x8102`, `0x8410` (лист юзеров:
  Administrator+IP), `0x8100` (heartbeat). **Сессия установлена, но видео нет.**
- **Проба 3 (неуспех): кандидаты старта видео.** Отправлены пустые (8 zero
  bytes) `0x8400/0x8401/0x8402/0x8205/0x8413/0x8415` — BMC игнорирует, кадров
  0. Нужны правильные payload (выбор кодека в ответ на 0x8414?).
- **Проба 4 (неуспех): второй WS (видео-канал).** Тот же endpoint+креды:
  `0x8305` result=**0x03** (отказ), close 1006. Вывод: креды одноразовые/
  привязаны; secondary должен.attach'иться к сессии primary (в SDK есть
  `getAPCPSessionId`/`setSessionId`, "primary connection"+"video connection").
- **Инструменты:** SDK на BMC: `/SDK_Pilot4/{rpviewer,rpplayer,rpimage,rprecorder,
  websockethandler,rphandlers,utility}.js`. `rphandlers.js` — таблица типов
  0x8100..0x8433 (0x8201-0x8206 — видео/разрешение как в IMM1/2), но код
  **обфусцирован** (пул строк `$_218e[]`, ротация не детектирована) — статический
  разбор дорог.
- **Гипотезы дальше:** (a) ответить на `0x8414` выбором кодека (payload!) и
  затем start; (b) secondary-сокет с session id из primary (поле в login 258);
  (c) живой захват кадров браузера (DevTools WS) как оракул.
- Реплики: `/tmp/xcc-replica*.mjs` на сервере деплоя (node+ws, креды через
  crypto-box из servers.json).

### Таблица типов Pilot4 (из obfuscated rphandlers.js, пул `$_218e[]` резолвится eval-ом)

Клиент→сервер: 0x100/0x102 login (V1/V2), 0x102 REQUEST_SESSION_ID, 0x1FF
CLOSE_CONNECTION, 0x200 kbd, 0x201 mouse, 0x204 led, 0x300 REQUEST_VIDEO_SETUP,
0x301 VIDEO_REFRESH, 0x30E **VIDEO_ENABLE**, 0x320 SET_CODEC_PARAMETERS, 0x400
KEEP_ALIVE, 0x403 DVC_COLOR_MODE, 0x411 SHARED_USER_REQUEST, 0x427
REQUEST_TEMP_CREDENTIALS, 0x01 VIDEO_CHANNEL_AUTH_REQUEST.
Сервер→клиент: 0x8305 login-resp, 0x8302 proto-ver, 0x8414 VM-available,
0x8420 privileges, 0x8430 servers("vkvm"), 0x8434 TEMP_CREDENTIALS (user/pass
32+32 NUL), 0x8100 heartbeat, 0x8204 color-mode-resp, видео: 0x8600 ANDERSON,
**0x8601 PRIMARY_DVC15**, 0x8602 DVC7, 0x8605 VIDEO_STOPPED, 0x8608 palette,
0x8609 font; secondary-видео — малые типы 0x80-0x89 (AVSP-нумерация).

### Пробы 5–9 (2026-12-11, вечер)

- **Проба 5 (неуспех):** полный PRIME IMM1/2 (10 сообщений, включая 0x30E
  enable+0x403 colormode+0x301 refresh) после логина — видео нет.
- **Проба 6 (частичный успех):** свип 0x300/0x30E/0x403/0x301/0x320 — BMC
  отвечает `0x8204` на 0x403 (colormode принят!), но кадров нет.
- **Проба 7 (неуспех):** 0x427 request-temp-cred → `0x8434` (user/pass 32+32)
  получены, но login ВТОРОГО WS с ними = отказ (res=03). 0x8434 — для
  реконнекта, не для video-канала.
- **Проба 8/9 (неуспех):** порт 5900 — не TLS, не cleartext APCP (закрывает
  соединение). Видимо, резерв под video-канал после special auth.
- **Статус:** primary-сессия стабильна (login/privileges/keepalive/colormode),
  НЕ ХВАТАЕТ ОДНОГО шага запуска видеопотока. Следующая атака — динамическая
  инструментация rphandlers.js в node (stub WebSocket — писать все исходящие
  кадры), либо захват реальных WS-кадров браузера (оракул).

### Пробы 10+ (2026-12-11, вечер II) — ПРОРЫВ: видеопоток получен

Обфускация `rphandlers.js` вскрыта eval-ом пула `$_218e` (ротации нет):
`/tmp/kilo/rph.resolved.js` (аналогично `rpv.resolved.js`, `rle.resolved.js`).

**Расшифровка 0x8305 (V2 login response), payload от байта 8:**
- `[0]` status (0=OK); `[1]` флаги доступности (share/stealth/preempt);
  `[2]` timeout; `[4..8]` applianceRandom (long BE); `[8..10]` flags short:
  **bit0 = videoOnPrimary**, bit1 = videoOverSSL; `[10]` len+имя юзера.
- XCC 573: status=0, applianceRandom=0, flags=0x802 → **videoOnPrimary=false**
  (видео идёт по ВТОРОМУ сокету).
- В login-запросе (BEEF 0x102, 209B) на смещении после pass96+8+2 лежит
  **clientRandom (int32 BE)** = `Util.getRandomNumber(1,10000)` — BMC запоминает.

**Точная последовательность запуска видео (video-on-secondary, случай XCC):**
1. Primary: SETUP → login (clientRandom=R) → 0x8305 → RequestSessionID
   (`APCP`+long16+short 0x0102, 16B).
2. Второй WS на **тот же** `wss://bmc:3900/` (lws-dvc-protocol), SETUP с
   **protocol byte (смещение 12) = 4** (AVSP_SECONDARY).
3. Ответ APCP на video-сокете → **VideoChannelAuthRequest**: BEEF type **0x01**,
   len 16, payload = long(R) + long(applianceRandom) — слать на VIDEO-сокете.
4. На PRIMARY-сокете: **0x30E** payload `[01][01]+6×0` (byte0=serverId,
   byte1=1 live/2 preview — пробы 5–9 падали из-за нулевого payload и
   отсутствия auth-запроса 0x01!), `0x304` 8×0, `0x301` 8×0, `0x202` 8×0.
5. Вариант video-on-primary (bit0=1): auth(R,0)+enable+scale+refresh+origin —
   всё на primary, кадры приходят BEEF 0x86xx.

**Формат кадров на video-сокете:** magic `0xDEADBEEF` (big-endian!) + type(2) +
len(2) + payload; типы малые: `0x84` VIDEO_CONNECT_STATUS, **`0x8B` =
SECONDARY_PILOT4_VIDEO (кодировка RVAS)**; полный список вторичных типов:
0x80 ANDERSON, 0x81 DVC15, 0x82 DVC7, 0x83 DVC7_GRAY, 0x85 VIDEO_STOPPED,
0x87 TEXT, 0x88 PALETTE, 0x89 FONT, 0x8B PILOT4, 0x8D PREVIEW.

**Результат пробы 10:** видеопоток пошёл — 214 пакетов / 11 КБ за 45 с (с ack);
декодер SDK (`SDK_Pilot4/rledecoder.js`, RLEVideoDecoder, RVAS) в Node со
стабами canvas распознал поток и объявил **разрешение 1024×768**. Кадр не
дособран — BMC троттлит в ожидании **video ack** (клиент шлёт
`TYPE_VIDEO_ACK_PRIMARY 0x0600`/счётчик декодированных пакетов).

**Декодеры SDK (скачаны с BMC, лежат в /tmp/kilo/):** `decoderworker.js` —
диспетчер; RVAS → `rlesubworker.js` → `rledecoder.js` (79 КБ, работает в Node);
BLOCKDVC → `decompressdvc.js`. Харнес: `/tmp/kilo/decode-rvas.mjs`,
реплика: `/tmp/kilo/xcc-replica10.mjs` (+ на сервере /tmp/).

### Проба 11 (2026-12-11, вечер III) — ПОЛУЧЕН РЕАЛЬНЫЙ КАД 573

- **Video ack:** BEEF type **0x0000** (`TYPE_VIDEO_ACK_SECONDARY`), len 16,
  payload `[packCount&0xff][7×0]`, слать на VIDEO-сокете по мере приёма
  кадров — BMC перестаёт троттлить (214 пакетов/45 с).
- Декодер в Node требует: загрузить `decompressdvc.js` **до** `rledecoder.js`
  (глобальный `VideoModel` там); после сообщения `resolution` вызывать
  `m_videoModel.setResolutionHasUpdated(true)`; `m_uiUpdateFrameInterval=0`.
- Готовый кадр приходит в сообщении **`rvasvideo`**: `videodata` =
  **Uint32Array W×H**, в каждом слоте — **15-битный RGB555** (colorDepth=15;
  распаковка как в `ibm-imm/console-apcp.js:40`: `r=(v&0x7c00)>>>7`,
  `g=(v&0x3e0)>>>2`, `b=(v&0x1f)<<3`; читать как XRGB нельзя — серый
  превращается в оранжевое месиво), альфа=0 — при записи PNG принудительно
  255. Путь `rvasIMAGEDATA*` — только при наличии OffscreenCanvas (в браузере).
- **Проверено живьём:** декодированный кадр 573 — текстовая консоль Proxmox
  (оранжевый текст на чёрном, приглашение login) — картинка настоящая, не мусор.
- Протокол KVM XCC считается **полностью разобранным**; следующий шаг —
  модуль `platforms/xcc/` (probe-сигнатура IMM3-Main, login→rp_cred→
  primary+video WS, HID 0x200/0x201, питание REST, декод RVAS по образцу
  decode-rvas.mjs).
