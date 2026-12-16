# iRMC S4: веб-вход и KVM-консоль (IVTP/AMI)

S4 = Fujitsu-обвязка над AMI-стеком. Всё проверено на живом
S4-TEST (iRMC S4, Fw 7.69F).

## Веб-вход (discover.js)

- GET `/` → 302 → `/login` → 200 «Login required» (форма `APPLY=99`,
  action="#login").
- POST `/login` (тело `APPLY=99&P99=Login`) → **401 Digest**. НОНCE
  одноразовый: повторный POST с тем же nonce отвергается — поэтому
  curl `--digest` НЕ работает (повторяет POST).
- Работает: **один** Digest-POST с nc=00000001 (s4Login) → **302** на
  `/systeminfo?...&sid=<sid>`. sid и есть веб-сессия; все страницы/JNLP
  ходят с sid в query.
- Токены JNLP (`-kvmtoken`, `-webcookie`) одноразовые — берутся свежие
  при каждом подключении (аналог httpdata у S2).

## KVM-консоль (console-ivtp.js, IVTP-протокол AMI)

Транспорт — HTTP CONNECT-туннель (singleportenabled=1):
- TCP к web-порту (80); ЦЕЛЬ CONNECT — `host:443` (**websecureport** из
  JNLP, НЕ 80 — с целью :80 BMC отвечает 200, но поток молчит!);
- `CONNECT host:443 HTTP/1.1\n cookie <webcookie>\r\n\r\n`
  + `JVIEWER VIDEO cookie <webcookie>\r\n\r\n` → `HTTP/1.1 200 OK\r\n`
  сразу бинарный поток (двойного CRLF нет — парсить по первой строке).

Рукопожатие:
1. `[21 GET_WEB_TOKEN]` hdr(21,len) + webcookie-байты
2. `[18 VALIDATE_VIDEO_SESSION]` hdr(18,373) + body 373б (по
   JViewerApp.OnsendWebsessionToken): `\x00` + kvmtoken@1..129 (129б) +
   **ownIP@130..194 (65б) + username@195..323 (129б) + MAC@324..372
   (49б, формат aa-bb-cc-…)**. ownIP — реальный адрес интерфейса
   (socket.getLocalAddress()): **127.0.0.1 нельзя** — BMC считает
   loopback-клиента внутренним web-preview и видео не шлёт.
3. `[6 RESUME_REDIRECTION]`
4. ← `[19 VALIDATE_VIDEO_SESSION_RESPONSE]` status 0 = ok → слать как
   JViewer (OnValidVideoSession): `[51] lockscreen=2`, `[34] power`,
   `[40] user-macro`, `[11 GET_FULL_SCREEN]`.
   **НЕ СЛАТЬ [28]/[55] с payload 0** — BMC рвёт TCP через ~1.5с
   (проверено бисектом; JViewer их при старте не шлёт).
5. ← `[25 VIDEO_FRAGMENT]*` — кадр фрагментами; ← `[9 BLANK_SCREEN]`,
   `[37] ConfPkt`, `[4096/4097]` палитра/атрибуты (текстовый режим),
   `[4098]` аппаратный курсор.

Кадр [25]: body = fragNum(2 LE) + payload. Первый фрагмент
`fragNum&0x7fff==0`, финальный `&0x8000`. Пропущено начало — дроп до
следующего полного. Кадр = SOCFrameHdr 34 б LE:
`flags(4) comp(1) frameSize(4) resX(2) resY(2) width(2) height(2)
syncLoss(1) modeChange(1) tileCol(1) tileRow(1) textOff(1)
bytesPP(1)[offset 22] videoFlags(1) charH(1) l/r/t/b(4) textFlags(1)
act_bpp(1) tileCap(2) bw(1)` + пиксели.

Кодеки (compressionType): 0/10 = raw; **8** = drle_PIII (байтовый
RLE: `0x55 cnt val` → cnt+1 повторов; cnt 0 → литерал 0x55; cnt 1 →
0xAA; `0xAA val` → 3×val); 6 = пары u16/u32 (16/24bpp); 4/7 = QLZW
(не реализовано). Мусор (resX<300||>1920) — отбрасывать (как JViewer).

## Формат кадра comp=8/10 (drle_PIII) — ПЛАНАРНЫЙ, не последовательный!

После 34-б заголовка (SOCFrameHdr):
1. `tileCnt` (u16 LE), затем `tileCnt` записей по 2 б:
   **TileXY_PIII(row, col)** — первый байт ROW, второй COL (не наоборот!
   перепутал — тайлы встают пазлом-рандомом); сетка тайлов 32×32.
2. padding до 4 от `(2 + tileCnt*2)`.
3. RLE-поток (DrleBuffer) до `34 + frameSize`.

Развёрнутые пиксели — **планарные** (VESA32FrameHndlr.handleTileData_PIII):
кадр = 4 плана по `tileCnt*1024` байт (план0=B, план1=G, план2=R,
план3=A). Пиксель тайла t, строки j, колонки k (32×32 внутри тайла):
`idx = t*1024 + j*32 + k` в каждом плане; итог `0x00RRGGBB`.
Порядок пикселей по планам идёт в порядке тайлов из заголовка.
Для 16bpp (comp 8) планарность другая (2 плана u16 + бит-своп,
VESA16FrameHndlr.get_set_byte) — не реализовано, на S4-TEST не встречалось.

Ввод IUSB-HID (USBKeyboardRep/USBMouseRep, put-последовательность):
- общий буфер: `[0..7] IVTP-hdr; [8..15] «IUSB    »; [16]=1; [17]=0;
  [18]=32; [19] checksum(-сумма [8..39]); [20..23] dataLen; [24]=0;
  [25] devType (клава 0x30 / мышь 0x31); [26] proto (0x10/0x20);
  [27]=0x80; [28]=2 devNum; [29] ifNum (0/1); [30..31]=0; [32..35] seq;
  [36..39]=0; [40] tailLen; [41..] USB-отчёт`.
- клава: буфер 49б / pktSize 41; dataLen 9; tailLen 8; отчёт 8б
  (USBKeyboardRepPkt): **[0]=mods, [1]=autoKeyBreak (по умолч. 0 —
  НЕ pressFlag!), [2..7]=до 6 кодов**; нажатие = код в слote [2],
  отпускание = код убран (слот обнуляется);
- мышь ABS: буфер 47б / pktSize 39; dataLen 7; tailLen 6; отчёт
  `btn(1) x-i16 y-i16 wheel(1)` (×32767/screenW). btn: bit0 L, bit1 R,
  bit2 M (m_mouseListener). Режим мыши BMC сообщает в [10] (1=REL, 2=ABS,
  3=OTHER); [28] для ВЫБОРА режима шлётся как hdr(28, size=0, status=mode) —
  **не payload!** (SendMouseMode). На RX300 S8 (fw 8.05F) [28] проигнорирован
  (ни реанонса [10], ни смены поведения).
- **Мышь: всегда слать ABS (кроме mode=1).** Живая диагностика RX300 S8
  (ALT VPE installer): HID-дескриптор гаджета (Vendor 046b:Product ff10,
  «American Megatrends Inc. Virtual Keyboard and Mouse») объявляет И ABS,
  И REL оси → evdev/libinput в госте классифицирует интерфейс input1
  (event3/mouse0) как TOUCHSCREEN — «touchpads, tablets and touchscreens
  ignore relative axes» (/tmp/x11.log) — и ДЕЛЬТЫ (REL, в т.ч. в режиме
  OTHER-3, как шлёт JViewer) игнорируются. ABS-координаты работают.
  JViewer в OTHER-3 двигает локальный курсор через java.awt.Robot и шлёт
  REL-чанки ≤126 — на этом госте тоже бы не работало.
- Диагностика мыши в госте без глаз: `/proc/bus/input/devices` (есть ли
  input1 Handlers=mouse0 eventN, биты REL/ABS), `cat /dev/input/eventN >
  /tmp/ev.bin &` + API-движения + размер файла (24 байта = 1 input_event на
  x86_64), лог X у Anaconda — `/tmp/x11.log` (строки eudev «Configuring as
  ...»). На инсталляционном rootfs многие бинарники не исполняются (EIO при
  чтении страниц) — работают только кэшированные (cat/ls/grep); для захвата
  годятся `cat ... &` + `ls -l` + встроенный `kill %1`.
- Проверка ввода без глазами: ASCII-рендер fb до/после (в тесте «kilo»
  строки консоли изменились — ввод подтверждён). Диф-метрика по пикселям
  обманчива на текстовых консолях (курсор не мигает — диф 0 даже при
  живом вводе).

ГРАБЛИ (все уже наступлены):
- **Одна KVM-сессия на BMC**: новое подключение (в т.ч. чужой JViewer
  или второй наш клиент-тест) вытесняет прежнее → onExit → reconnect
  (как у S2).
- Цель CONNECT именно websecureport (443 у S4-TEST), сокет при этом на 80.
- Без [11] после [19] — тишина; мышиные движения генерируют кадры.
- **После ресета BMC видеозахват может не подняться** — BMC валидирует
  сессию, но не шлёт кадры и рвёт TCP. Лечится ресетом BMC
  (SCCI 0x0203 ResetFirmware или руками) — проверено на S4-TEST.
- [28]/[55] c payload 0 после [19] = BMC рвёт TCP (~1.5с).
- ownIP=127.0.0.1 в [18] = BMC считает клиента внутренним — видео нет.
- ServerInit в RFB-мосте берёт fb на момент подключения: если сессия
  переподнята (reconnect), первый ws-клиент может увидеть 0×0 —
  keyframe-интервал (10 с, [11]+forceFull) выравнивает.

- **Кэш тайлов BMC и «съеденная» статика (RX300 S8, 8.05F).** [11]
  GET_FULL_SCREEN — это ВЫГРУЗКА КЭША тайлов, а не реальный захват. После
  старта KVM-сессии кэш холоден: в «полном» кадре (768/768 тайлов) статичные
  области, не перерисовывавшиеся с момента подключения (заголовки Anaconda,
  меню BIOS), приходят ЧЁРНЫМИ; любой [11] затирает ими уже прорисованное
  (мигание с периодом запроса). Настоящий полный кадр даёт только
  ПЕРЕЗАПУСК захвата: `refreshCapture()` = [4] PAUSE + [6] RESUME (порт
  JViewer OnVideoRefreshRedirection) — БЕЗ [11] в конце (иначе собственный
  [11] racing-выгрузкой затирает свежий захват). Вызовы: старт сессии
  (_kickVideo), смена разрешения (_resConfirm), дроп битого кадра,
  /api/mouse action=refresh. Периодический keyframe [11] для ami-soc
  отключён (engine-гейт в index.js).
- **[23] GET_ACTIVE_CLIENTS: в WS-режиме НЕ отвечать.** Эталонный HTML5
  вьювер (videosocket.js) на [23] только парсит список клиентов, ответа не
  шлёт (сессию держит KEEP_ALIVE [?] каждые 3 с). Наши прежние ответы
  ([11], позже RESUME) каждый раз провоцировали BMC выгрузить холодный
  кэш — мигание шапки. В туннельном пути (S4-TEST) оставлен [11]-отклик.
- **Аппаратный курсор SOC (0x1002/0x1003) композитится ТОЛЬКО в OTHER(3).**
  В ABS-режиме BMC шлёт форму+позицию (в abs позиция стоит (0,0)), а XGA
  (mode=2) маска «00→pal[0]» рисует непрозрачный чёрный квадрат 64×64 в
  левом верхнем углу — симптом «чёрный угол, буквы съедены» (текст за
  оверлеем, а не за мёртвыми тайлами!). Гостевой софтовый курсор в ABS
  и так рисуется в кадре. Гейт: `_applyCursor` при `_mouseMode !== 3`.
- Дебаунс разрешения (`_resConfirm`): одиночный кадр с другим resX/resY не
  сбрасывает fb; новое разрешение применяется двумя кадрами подряд, при этом
  сразу шлётся refreshCapture. `fb.resize()` копирует перекрывающуюся
  область (не гасит статику). Кадр после resize уходит в браузер полным
  rect, не тайлами.

## Интеграция

- `getSession()` (discover.js): S2-путь → если «Login required» →
  s4Login → JNLP → возвращает `{s4Sid, kvmPort, kvmSecure, webSecurePort,
  kvmtoken, webcookie}`.
- `startSession()` (index.js): `cfg.s4Sid` → IvtpClient; `sess.engine
  ='ivtp'`; fb()/key/mouseMove/buttonState разветвлены по engine.
- vnc.js (RFB → noVNC) — общий, без изменений.

## HTML5-вьюер (fw 8.05F): IVTP поверх WebSocket :9666

Проверено на живом **S4-A / S4-B** (iRMC S4, **Fw 8.05F**,
RX300 S8, креды `admin`/`<пароль — test-accounts.md>`). На 8.05F ссылка `avr.jnlp`
исчезла — AVR заменён Java-free вьюером «PILOT 3 KVM» (`/kvm/index.html`).
Тот же IVTP, но транспорт — WebSocket на TCP **9666** (не CONNECT-туннель).

**Детект HTML5-ветки** (`s4Session`, discover.js): после s4Login на
`/systeminfo?...&sid=` нет `avr.jnlp`, но есть ссылка `kvm/index.html?...&sid=`
→ уходим на WS, а не ошибка «avr.jnlp не найден».

**Авторизация (KVM_TOKEN).** WS-handshake **анонимный** (ни sid, ни cookie в
URL/заголовках не нужны — порт 9666 пускает). Секрет — `KVM_TOKEN` внутри
IVTP-пакета. Добывается так: `GET /kvm_session_token?sid=<sid>` → HTML, JSON
внутри `<div id="contentArea">`: `{"KVM_TOKEN":"<16симв>","RECONNECT":1,
"CLIENT_IP":"<ip который видит BMC>"}`. **Токен привязан к IP пира** — HTTP-
запрос токена и WS-соединение должны идти с одного хоста (в проде — оба с
сервера деплоя). `uname`/`mac` в вьюере захардкожены (`Megatrends.com/administrator`,
`AA-FF-77-DD-99-66`) — BMC их не проверяет, секрет только токен.

**WS:** `new WebSocket(ws_proto+ip+":9666/", ["binary","base64"])`,
`binaryType="arraybuffer"` (ws_proto = wss:// если страница https, иначе ws://).
BMC выбирает субпротокол `binary`. Источник: `/kvm/libs/p3/videosocket.js`.

**Рукопожатие (порядок критичен):**
1. WS открыт → клиент **ничего не шлёт**.
2. ← `[0x17 CONNECTION_ALLOWED]` (size 0) — BMC первым.
3. → если `RECONNECT=1`: `[0x00]` (size 0) — заявка зарезервированной сессии.
   **Без него BMC валидирует канал, но не привязывает видео — кадров нет.**
4. → `[0x15 GET_WEB_TOKEN]` hdr(21, **0x23=35**) + web_cookie (FTS-путь: пусто
   → 35 нулей). Размер жёстко 35.
5. → `[0x12 VALIDATE_VIDEO_SESSION]` hdr(18,373) + 373б: `\x00` + KVM_TOKEN
   CString→129 + CLIENT_IP CString→65 + uname CString→129 + mac CString→49.
   (Раскладка тела = Java-путь, только значения из токена.)
6. ← `[0x13 VALIDATED_VIDEO_SESSION]` → старт keepalive `[0x39]` каждые 3с.
7. ← `[0x14 KBD_LED_RECVD]` → клиент отвечает **`[0x06 RESUME]`** — после этого
   BMC начинает слать видео `[0x19]`. **Без RESUME кадров нет** (в Java-пути
   RESUME не нужен — там [51]/[34]/[40]/[11]).

**Кадрирование видео в WS-режиме ОТЛИЧАЕТСЯ от Java.** BMC **НЕ** выставляет
бит `0x8000` на последнем фрагменте — сборка по размеру (как в videosocket.js):
первый пакет кадра = `fragNum(2)+SOCFrameHdr(34)+часть пикселей`, следующие =
`fragNum(2)+пиксели`; кадр готов, когда сумма пикселей == `SOCFrameHdr.frameSize`.
(Java-модель по `fragNum&0x8000` здесь зависает → width=0.) Реализовано в
`_onFragmentWs` (ветка `if (this._ws)`), Java-ветка не тронута.

**Реализация** (`console-ivtp.js`): транспорт — тонкий shim `this.sock =
{write→ws.send(binary/base64 по выбранному субпротоколу), destroy→ws.close}`,
поэтому весь протокол (парсер, кодеки, HID) переиспользуется без изменений.
`start()` ветвится по `cfg.transport==='ws'`; Java-путь байт-в-байт прежний
(весь новый код под `if (this._ws)`). `s4Html5Session` (discover.js) возвращает
`{transport:'ws', wsPort:9666, wsSecure, kvmToken, clientIp, reconnect, s4Sid}`.
`manifest.js`: `supported += {8.05F, experimental}`, `access.kvmWs`, quirks.

**Проверено (прод: сервер деплоя → S4-сервер, /api/connect):** `state:live`, `vesa:1024x768@32`,
`/api/snapshot` → PNG 3.2 КБ; RFB-ввод «root»+Enter → экран изменился
(+3 fb-update, checksum изменился) — **клавиатура доходит**.

**Кворки 8.05F:** HTTPS на 443 может не отвечать → держать карточку на
80/HTTP; `ipmitool mc info` врёт «1.00» (реальная fw в `web.title`); SCCI
`ConfigSpace OE=1633` (переключатель Java/HTML5) на этих BMC **нет** (SET →
Error 31) — «заставить отдать JNLP» нельзя; веб-вход S4-сервера **нестабильный**
(иногда таймаут/пустая страница → s4Login null → reconnect).

**Виртуальный носитель на 8.05F (РЕАЛИЗОВАНО и проверено живьём 2026-12-10, S4-сервер):**

- **Транспорт медиа в HTML5-вьювере — ОТДЕЛЬНЫЙ WebSocket `ws://<bmc>:9999/`**
  (субпротоколы `["binary","base64"]`, handshake не нужен — сразу auth-кадр).
  Порты на S4-сервере: 9666=видео, 9667=закрыт (дефолт MediaSocket в JS),
  **9999=медиа** — порт задаёт `media/script.js` (`var port = 9999`).
- **Расшифровка F1 status (из `/kvm/media/cdrom.js` на BMC):**
  `1=CONNECTION_ACCEPTED, 3=CONNECTION_LOGIN_FAILED, 5=CONNECTION_PERM_DENIED,
  8=CONNECTION_MAX_USER`. Статус **6 нигде не определён и есть ОТКАЗ** (BMC
  закрывает WS close 1006). («другой хост» при status 3 — ложная трактовка
  старой `s4cmdir.js`: Java-вьювер для !=1 печатал m_otherIP.)
- **Корень статуса 6 (найден побайтным дампом кадров через ретранслятор на
  plaintext-стороне туннеля):** BMC медиа принимает только **БИНАРНЫЕ
  WS-фреймы (op=0x2) с сырыми IUSB-байтами**. Base64-TEXT фрейм (op=0x1,
  260 б) с идентичным содержимым → `F1 status=6` + close. Заблуждение
  «браузер всегда шлёт base64» возникло из-за чтения `media-socket.js` без
  учёта субпротокола: при negotiated `binary` браузер шлёт/ждёт бинарь.
  Отличия исключены экспериментами: токен (свежий/переиспользованный), IP
  пира, байты auth-кадра, WS-заголовки браузера, HTTP-контекст страницы,
  наличие видео-сессии (медиа работает и с заблокированным видео).
- **Ответы SCSI обязаны ЭХОДАТЬ весь запрос** (CDImage.executeSCSICmd,
  `m_cdimage.js`): response = полная копия request-кадра (61 б, SCSI-слой с
  opcode/LBA сохраняется), затем direction`[19]=0x80`, status`@53..56`,
  resultLen`@57` (**uint8** для TUR/CAPACITY/TOC, **uint32** для READ),
  данные`@61`, длина = 61+dataLen, header.dataPacketLen = len−32, чекаст
  по кадру. Копия только 32-б заголовка → BMC не узнаёт ответ и вечно
  реопрашивает TUR.
- **Auth-кадр** (cdrom.js `authenticate`): 193 б = IUSBHeader(32, dataLen=161)
  + opcode `0xF2`@41 + флаг`@62`=0 + KVM_TOKEN CString`@63`; Instance@23 =
  CDDeviceNo. **Чекаст ДВУХПРОХОДНЫЙ**: 1) header.write(dataLen=192) →
  c1=−(сумма); 2) после правок header.write(dataLen=161) пишет c1 в `[11]`
  и пересчитывает c2=−(сумма, включая c1). Однопроходный → status 6.
- **Токен:** браузер переиспользует один `window.KVM_TOKEN` для видео+медиа
  — переиспользование ВАЛИДНО (проверено: браузер с мастер-видео 0x13 +
  медиа тем же токеном → F1=1). Медиа НЕ зависит от состояния видео-сессии.
  Прод (`index.js` /api/cd/mount) берёт токен живой KVM-сессии (новый GET
  /kvm_session_token перевыпускает токен и выбивает видео).
- **Один слот медиа-перенаправления на BMC** (как KVM): конкурирующий
  клиент (прод-InfraControl) даёт отказы и грязные опыты; BMC освобождает
  слоты с лагом ~2–4 мин после закрытия WS.
- TOC (0x43) опрашивается BMC многократно (~14 запросов) — норма, не баг.
- **Проверено (2026-12-10, прод-путь через сервер деплоя):** `F1=1`, полный SCSI
  (TUR→READ CAPACITY 0x25→TOC 0x43→READ(10) 0x28), **57 КБ ISO реально
  отдано BMC** по READ(10). Не верифицировано глазами: `/dev/sr*` на ОС S4-сервера
  (нет кредов Proxmox; BMC читает блоки только по запросу хостовой ОС —
  READ(10) косвенно подтверждает чтение).

## Освобождение KVM-слота: пакет KVM_DISCONNECT (тип 54)

- При закрытии консоли **обязательно** слать `IVTP.KVM_DISCONNECT` (тип 54,
  size 0) перед разрывом сокета. Без него SP-X держит слот «зарезервированным
  для реконнекта» (семантика RECONNECT=1): следующая сессия становится слайвом
  и получает `blank`/`kvm-sharing` без видео, пока слот не освободят (таймаут
  или раздел силами активного клиента — так «оживало» через родной вьювер).
- Реализовано в `IvtpClient.close()`: STOP_IMMEDIATE → KVM_DISCONNECT →
  destroy сокета с задержкой 150 мс (пакет должен уйти; ws.close штатно
  дозаписывает очередь, TLS-шим — нет). Проверено 2026-12-11 на живом S4:
  после рестарта сервиса и после disconnect→connect кадр приходит за ~3 с
  (до фикса — blank неограниченно).
- Осталось: портал-сессии (sid веб-логина) не закрываются вовсе —
  `/logout` и `/rpc/WEBSES/logout.asp` sid не инвалидируют; копать в backlog.

## Текстовый режим: ASCII/ASCII_ATTR/ASCII_ATTR_FONT (реализован 2026-12-15)

- SP-X отдаёт **текстовые** кадры, когда у хоста текстовый режим (BIOS/BOOT
  меню, DOS, single): `videoFlags&2`, `textFlags&4|8(|16)` → типы 0/1/2
  (`SOCFrameHdr.getFrameType()`). До фикса такие кадры **дропались**
  охранкой `resX<300` (resX в них — КОЛОНКИ: 80/132) и браузер видел
  «серый экран» при живом «Подключено».
- Разбор (`console-ivtp.js`: `_frameType`/`_onTextFrame`/`_renderText`,
  точный порт `AsciiAttr(Font)FrameHndlr` + `FontTable` из JViewer-SOC_S4.jar):
  - пиксельная ширина = `resX*8`; `textHeight = resY/charHeight` (charH=8/16);
  - ASCII_ATTR_FONT (2): cells `[ascii,attr]`×tw·th с офсета 34, затем
    шрифт 65536б (2048 глифов×32б) — шрифт приходит в каждом кадре;
  - ASCII_ATTR (1): только cells, шрифт — из прошлого кадра;
  - глиф: `idx = ascii&0x7F (+128 если ascii&0x80)`, при `attr&8`
    `+= (textOffset-1)*256`; байт на строку, MSB = левый пиксел;
  - цвета: `fg=pal[attr&15]`, `bg=pal[attr>>4]`; палитра — пакет
    `0x1001 TEXT_PALETTE` (256×4, R,G,B,X), до него — стандартная VGA16
    (как в S2 `irmc-decode.js`); `0x1000 TEXT_ATTR` (16б) — состав
    неизвестен, логируется в DEBUG.
- Живая проверка 2026-12-15: RX300 S8 (fw 8.05F, HTML5/WS :9666) — меню
  загрузчика ALT Virtualization рендерится корректно (текст+инверсия).
- Курсор в тексте (CursorPos 4099 + мигание) не оверлеится — косметика.

## Ограничения / TODO

- QLZW-кадры (comp 4/7) не декодируются (на S4-TEST не встречались).
- Виртуальные носители S4: SCCI/Redfish VirtualMedia (NFS/CIFS, без
  клиента) — см. raw/InfraControl_iRMC_S4_JViewer_Research.md §7.
  Для 8.05F (HTML5) путь — **WS :9999, реализован** (`s4cmdir.js`,
  transport:'ws'; раздел выше). Java-путь CDMEDIA на 8.05F не работает
  (auth status 3) — на 8.05F только WS. Не хватает финальной приёмки
  `/dev/sr*` на ОС S4-сервера (нет кредов).
- HTML5-вьюер (Java-free) на S4 — с прошивки 8.05F; **реализован** (WS :9666,
  см. раздел выше). SCCI OE=1633 переключает Java/HTML5, но на RX300 S8 8.05F
  его нет (Error 31) — там HTML5 единственный путь.
- KVM/VirtualMedia — лицензия iRMC Advanced Pack (bits: 1=KVM,
  2=media, 3=eLCM); пустые AllowableValues у Redfish VirtualMedia =
  нет лицензии.
