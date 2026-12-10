# IBM IMM: KVM-консоль (Avocent AVSP/APCP) — разбор вьювера

Цель: **видео + клавиатура + мышь** для IBM IMM (BMC-IMM). Виртуальные
носители — не в этой задаче. Источник: `raw/avctIBMViewer__V030321.jar`
(IBM Custom Avocent viewer, 803 класса), декомпиляция CFR в `/tmp/kilo/ibm_viewer`.

## Что известно (проверено)

- Консоль — **IBM Custom Avocent KVM**, НЕ VNC. JNLP:
  `viewer(<host>@443@…@jnlp@<user>@…).jnlp`, приложение `com.avocent.ibmc.kvm.Main`.
- **Порт KVM 3900** (`kmport`/`vport`), причём соединение — **поверх TLS**
  (`SSLSocket`, legacy-шифры: `SSL_RSA_WITH_RC4_128_SHA`,
  `SSL_RSA_WITH_3DES_EDE_CBC_SHA`, `SSL_RSA_WITH_DES_CBC_SHA`,
  `SSL_DHE_DSS_WITH_DES_CBC_SHA`).
- Протокол-контейнер назван **ProtocolAPCP** (`com.avocent.d.a.a`), сессия —
  **AVSP** (`com.avocent.a.a.*`). Стартовое сообщение пишется байтами:
  `writeBytes(magic); writeInt(53); writeShort(256); …`.
- Маркеры/константы (рефлексия статики, `/tmp/kilo/ibm_strings.txt`):
  - `com.avocent.c.c.a = "BEEF"` (магия/заголовок);
  - сообщения: `Login Request` (`c.c.bb`), `FocusControl` (`c.c.d`),
    `CustomServerMacroMessage` (`c.c.c`), `UserDisconnectPendingTimeoutMessage` (`c.c.ec`);
  - кодеки видео: `RVAS, ASPEED, DVC7, DVC7_GRAY, DVC15, DVC23`;
  - мышь: `MOUSE_POSITION`, `mouse_accel`;
  - статусы логина `LOGIN_INVALID_USER/PASSWORD/SUCCESS/FULL/INUSE/TIMEOUT/DENIED/…`;
  - видео-состояния `VIDEO_SIGNAL/CALIBRATING/STOPPED/RANGE_NOT_SUPPORTED/…`;
  - свойства: `KMPORT`, `VPORT`, `HOST`, `USERNAME`, `PASSWORD`, `USE_APCP`,
    `SSLV3`, `KVM_PrimaryConnectionType`, `KVM_SecondaryConnectionType`,
    `DEFAULT_SINGLE_CURSOR_TERMINATION_KEY`.
- **Нативные библиотеки** (`avctKVMIO*`, `avctVMAPI*`) — только локальный
  перехват клавиатуры (passthrough, LED-статусы) и VirtualMedia. **Сетевой
  протокол — в Java**, значит обратим (как S2/S4), нативные .so для видео/HID
  не нужны.

## Ключевые классы (в декомпиляции)

- `com.avocent.ibmc/kvm/Main`, `IBMViewerMainController`, `IBMConfigManager`
  (разбор аргументов JNLP, обфусцированы).
- `com.avocent.d.a.a` (3713 строк) — сокет/handshake ProtocolAPCP, вычит шифров.
- `com.avocent.c.c.*` — сообщения (кадрирование: `readByte/readInt/readShort`).
- `com.avocent.a.a.*` — AVSP-сессия (логин/видео/события).
- Кодеки/пакеты: `com.avocent.b.c.a.a`, `com.avocent.c.c.*`, `com.avocent.d.f.a.a`.

## План

1. Достать точные строки/константы классов сокета и сообщений (уже делаем
   рефлексией); восстановить формат APCP-заголовка и Login Request.
2. Понять выбор кодека (DVC7/DVC15/DVC23) и кадрирование видео; HID
   (клавиатура — скан-коды, мышь — `MOUSE_POSITION`).
3. Реализовать **внутри модуля** `server/platforms/ibm-imm/`: `login()`
   (получить JNLP/токен) + `createConsole()` (TLS:3900, APCP, видео+мышь+клавиатура),
   канон пикселей `0x00RRGGBB`. Изолированно; не трогать S2/S4/HP.
4. Проверка на живом BMC-IMM (снимок кадра + ввод).

## Статус

Модуль `ibm-imm` — **probe-only** (`capabilities.kvm=false`). KVM-мост —
в работе (этап разбора). Виртуальные носители (`vm=1`) — вне текущей задачи.

## Связанные

- `platforms/ibm-imm/README.md`, `wiki/knowledge/ibm-imm.md`.
- irmc-protocol.md, irmc-s4-ivtp.md — как делались другие консольные мосты.

## Реконструкция ProtocolAPCP (com.avocent.d.a.a)

Соединение на порт 3900: сначала **plaintext** APCP-обмен, затем **апгрейд в TLS**
(`SSLSocket.createSocket(existingSocket, host, port, autoClose)`), только потом
Login Request. Шифры — legacy: `SSL_DHE_DSS_WITH_DES_CBC_SHA`,
`SSL_DHE_DSS_WITH_3DES_EDE_CBC_SHA`, `SSL_DHE_DSS_EXPORT_WITH_DES40_CBC_SHA`,
`SSL_RSA_WITH_RC4_128_MD5`, `SSL_RSA_WITH_RC4_128_SHA`,
`SSL_RSA_WITH_DES_CBC_SHA`, `SSL_RSA_WITH_3DES_EDE_CBC_SHA`,
`SSL_RSA_EXPORT_WITH_RC4_40_MD5`. TLS: `TLSv1.2 → 1.1 → 1.0 → SSL`.

**Запрос setup (метод `a(byte by, byte[] byArray)`):**
```
"APCP"            // 4 байта, ASCII
int32  53         // версия APCP
uint16 256        // канал/тип (0x0100)
uint16 n3         // 258 если (caps & 0x200), иначе 0
uint8  by         // тип запроса
uint8  g          // major версия (логируется как g.m)
uint8  m          // minor версия
uint8  0
int32  p          // capabilities (this.p)
uint8  len        // длина random (<=32)
bytes  random     // len байт
bytes  0…        // добивка нулями до 32
```

**Ответ setup:**
```
"APCP"            // magic, иначе ошибка «Header incorrect»
int32  ???        // (читается, в логике не используется явно)
int16  status     // -32511 (0x8101) или -32512 (0x8100), иначе «Incorrect message type»
int16  connType   // 0 | 256 | 257 | 258; >100 = реконнект
uint8  g          // major
uint8  m          // minor
int32  caps       // флаги: (caps&0x200)=512 → RECONNECT_SUPPORT; (caps&1)→тип 1; (caps&4)→тип 4
int16  redirectPort  // !=0 → переподключиться на этот порт
uint8  len; bytes random; добивка до 32
```
Тип 4 = **secure**: после обмена — TLS-апгрейд. Тип 1 = cleartext.

**Далее:** Login Request (`com.avocent.c.c.bb`), обмен сообщениями APCP
(кадрирование: `readByte/readShort/readInt`), затем видео (кодеки
DVC7/DVC7_GRAY/DVC15/DVC23/RVAS/ASPEED) и HID (клавиатура — скан-коды;
мышь — `MOUSE_POSITION`).

Замечание по реализации в Node: TLS-апгрейд поверх существующего сокета —
`tls.connect({ socket })`; legacy-шифры (RC4/DES) в OpenSSL 3 могут требовать
`@SECLEVEL=0`/legacy-provider — проверить на Node 24.

## Фрейминг сообщений APCP (com.avocent.c.c.a / h)

Все сообщения канала (после TLS) имеют 8-байтный заголовок:
```
"BEEF"          // 0x42 0x45 0x45 0x46
uint16 type     // id сообщения
uint16 length   // длина payload (без заголовка)
<length байт payload>
```
Разбор заголовка: `type=(h[4]<<8)|h[5]`, `len=(h[6]<<8)|h[7]` (`a.a(int,String)`
строит его как `{66,69,69,70, type>>8,type, len>>8,len}`).

### Login Request (com.avocent.c.c.bb, type 256 / 258=share)
Payload (216 байт, длина в заголовке = 202+8+1+1+4 [+1]):
```
uint8  ulen
bytes  user[96]        // дополнено нулями
uint8  plen
bytes  pass[96]
bytes  random[8]
uint8  shareMode       // o (0/1/2/5/6/7)
uint8  p
int32  r
uint8  q               // только если share (тип 258)
```

Далее — ответ логина, затем видеоканалы и HID; заголовок тот же BEEF.

## Живая валидация handshake (BMC-IMM:3900) ✅

Отправлен setup (type=3, g=2, m=40, caps=5, random 32) — сервер ответил:
```
APCP 00000035 8100 0000 02 28 00000001 0000 00 …
magic="APCP"  v=53  status=0x8100  connType=0  ver=2.40  caps=0x1  redirect=0
```
Итог: handshake верен; `caps & 4` не выставлен → **primary-сессия CLEARTEXT**
(TLS-апгрейд только если сервер даст caps-бит secure). Проверено скриптом
`/tmp/kilo/apcp-probe.mjs`.

## Каталог типов сообщений (d/f/a/a.java — фабрика по типу)

Из заголовка BEEF: `256`=Login Request (bb), `257`=cb, `128`=gb, `129..131,138`
(видео/сессия), `132`=vb, `133`=w, `1`=yb, `513`=fc, `516`=f, `770`=y,
`782`=eb, `1024`=r, `1536`=db, `33024`=lb, `33283`=tb, `33537`=ab, `33538`=qb,
`33540`=s, `33810`=mb, `33811`=rb, `33824`=c, `34305..34314` (j-подсемейство).
Видеокодек-имена: RVAS/ASPEED/DVC7/DVC7_GRAY/DVC15/DVC23.

## Login Request (проверено по коду)

`d/c/b.java`: `bb.a(user, pass); bb.e(0); bb.d(n2); bb.a(n3); bb.f(this.w); bb.e(bl?1:0)`
→ payload 216 байт (см. раздел выше). Креды `G`/`H` задаются `a(String,String)`.

## Следующие шаги

1. Получить свежий KVM-токен: залогиниться в веб IMM и забрать `remote-control.php`
   → JNLP с актуальным `user=0x…`.
2. Выяснить, что именно кладётся в user/pass логина (веб-креды или токен).
3. Отправить Login Request по cleartext-APCP, разобрать ответ (LOGIN_SUCCESS),
   затем видео (`256`-канал + кодеки) и HID (клавиатура/`MOUSE_POSITION`).
4. Реализовать `login()`+`createConsole()` в модуле `ibm-imm`.

## Логин KVM: попытка и выводы

JNLP-аргументы (авторитетно, из `raw/viewer(...).jnlp`):
`ip`, `kmport=3900`, `vport=3900`, **`user=0x8D9AF8F0`** (токен), `passwd=`
(пусто), `immversion=2`, `apcp=1`, `color=2`, `webuser=USERID`, `vm=1`.
Имя файла JNLP строит `serverRemoteControl.js::_23()`:
`ip@webPort@0@timestamp@enc@mode@os@jnlp@<UserName-cookie>@knock@preempt@0@0@1`;
токен `user=0x…` генерирует уже сервер при выдаче самого JNLP.

Отправка Login Request (BEEF type 256, payload 208: user 96 / pass 96 /
random 8 / o / p / r) на cleartext-APCP дала **ECONNRESET** — вероятнее всего,
токен уже неактуален (JNLP снят ранее) либо неверны поля o/p/r.

Веб-сессия IMM (для получения свежего JNLP):
- логин — `POST /data/login`, тело `login_UserName:…,login_Password:…,login_Domain:`
  (`Content-Type: application/x-www-form-urlencoded`), ответ
  `{"status":"ok","authResult":"1"}`;
- **Set-Cookie сервер не отдаёт**; `/designs/imm/dataproviders/imm_remote_control.php`
  → 401 при любых куках (`UserName=`, `sessionId=`). Механика веб-сессии
  (как получать свежий JNLP) требует отдельного разбора.
- CSP страницы намекает и на HTML5-консоль: `connect-src ws://<bmc>:3900`.

Вывод: для продолжения нужен **свежий JNLP** (сгенерировать в веб-ИММ →
Remote Control → Start), либо дожать механику веб-сессии.

## ✅ АВТОНОМНОЕ получение свежего KVM-токена (без человека)

Рецепт (проверено вживую, `BMC-IMM`):
1. `POST https://<bmc>/data/login`, тело (urlencoded):
   `user=<логин>&password=<пароль>&SessionTimeout=3600`
   (`Content-Type: application/x-www-form-urlencoded`).
   Ответ: `{"status":"ok","authResult":"0","forwardUrl":"index-console.php",…}`
   + **`Set-Cookie: _appwebSessionId_=<hex>; path=/; httponly; secure`**.
   ⚠ Формат с `login_UserName:…` НЕ даёт сессии; нужен именно `user=&password=`.
2. С кукой — `GET /designs/imm/dataproviders/imm_remote_control.php` → JSON RC-статус.
3. С кукой — `GET /designs/imm/viewer(<ip>@443@0@<ts>@0@0@1@jnlp@<user>@0@0@0@0@1).jnlp`
   → `application/x-java-jnlp-file`, внутри **свежий одноразовый токен
   `user=0x…`** (напр. 0x0A6139AA). Готово к APCP-логину.

## Статус KVM-логина

APCP setup (type=3, caps=5) на 3900 — ОК (`APCP 2.40, 0x8100, cleartext`).
Login Request шлём сразу после setup → сервер **рвёт соединение (ECONNRESET)**:
- пробовали type 256/len208 и type 258/len209 — оба reset;
- вывод: дело не в длине (токен теперь свежий), а в **последовательности/полях**
  (вероятно, нужны предшествующие сообщения или иные `o/p/r`; в коде ответ
  `s5=0x8100` ведёт в ветку `r.e(256)` — ожидаемый тип логина 256).
Копать: точный порядок отправки в клиенте и значения `o/p/r/q`.

## ✅✅ ЖИВАЯ KVM-СЕССИЯ ИЗ NODE (login OK) — точный протокол

Проверено: Node-клиент поднимает сессию и получает видеокадры. Снята полная
cleartext-трасса (локальный прокси 127.0.0.1:3900 → BMC, реальный вьювер).

### APCP setup (client → BMC), байты
```
"APCP" (4)
int32  68                 // НЕ 53
uint16 256                // 0x0100
uint16 258                // 0x0102
uint8  3                  // тип (connect)
uint8  2                  // g (major)
uint8  40                 // m (minor)  -> версия 2.40
uint8  0
int32  1541               // caps = 0x605
uint8  32                 // длина random
bytes  random[32]
uint16 0; uint8 0; uint16 180; uint16 30; int32 0; int32 0   // хвост (15 байт)
```
Ответ BMC: `APCP int32 68, status 0x8100, type 0x0102(258), g2 m40, caps 6, …`
Затем BMC периодически шлёт keepalive `"APCP" 0000000c 84000000` (12 байт).

### BEEF-сообщения
Заголовок: `"BEEF" + uint16 type + uint16 LEN`, где **LEN = 8 + payload**
(включает сам заголовок!). Наш прежний баг: слали LEN=payload → BMC рвал связь.

### Login Request (client → BMC)
`BEEF + type 258 + LEN=217` (payload 209):
```
uint8 ulen; bytes user[96]   // user = одноразовый токен из JNLP (строка "0x…")
uint8 plen; bytes pass[96]   // pass пустой (len 0)
bytes random[8]
uint8 o=0; uint8 p=0; int32 r=0; uint8 q=0
```

### Ответы BMC после логина (наблюдено)
- `BEEF type 0x8305 (Login Response), payload 107`
- `BEEF type 0x8302` (payload 8)
- `BEEF type 0x8430` — `AvailableServerNames` (в payload ASCII «vkvm»)
- `BEEF type 0x8431`, `BEEF type 0x8102` (payload 8)
- далее — **видеокадры**: `56 49 44 00` ("VID\0") + параметры + `deadbeef` + payload
  (сжатый кадр; декодер — следующий этап), и `BEEF type 0x8100/0x8104/…` (HID/служебные).
Лог вьювера: `APCP Version = 258`, `HB timeout = 30`, `resolution 738x414`,
`SESSION_RUNNING`.

### Рецепт токена (автономно)
`POST /data/login` (`user=&password=&SessionTimeout=`) → cookie `_appwebSessionId_`
→ `GET /designs/imm/viewer(<ip>@443@…@jnlp@<user>@…).jnlp` → свежий `user=0x…`.

## Формат видеокадров (тип 34305/34306/34307/34314)

Чтение сообщений (`com.avocent.d.f.a.a`): 8-байтный заголовок; если первые
4 байта **«APCP»** — контроль APCP; иначе создаётся пакет по типу; магия
**«AVPT»** (65,86,80,84) — AVPT-пакеты. Видео-пакеты — тип `34305..34314`
(`0x8601..`), с магic «VID\0» в первых 4 байтах заголовка.

Парсер `com.avocent.kvm.a.b.a.a` (VID-пакет):
- заголовок 20 байт: `"VID\0" | type | len | int g(8-11) | short h(12-13, x) |
  short i(14-15, y) | byte j(16, флаги) | byte k(17, кодек) | byte l(18)`,
  далее payload сжатого кадра;
- флаги `j`: бит0 (n), бит1 (o), бит2 (p) — keyframe/тип дельты;
- кодек `k`: 0..3 ← типы 34305/34306/34307/34314 (и 129/130/131/138).
Кодеки-семейство (строки): `RVAS, ASPEED, DVC7, DVC7_GRAY, DVC15, DVC23`.
Декодер кадра — `com.avocent.kvm.a.d.a` (framebuffer, `deadbeef`-маркер в кадре),
кодек-логика — `com.avocent.kvm.a.b.a.*`, `com.avocent.a.a.c`.

Наш кадр: `"VID\0" 8601 0ff4 deadbeef 019e 02e2 01000000 80…`
(414×738). Дальше — перенос декодера кодека в JS (следующий этап).

## Алгоритм декодера видео (com.avocent.kvm.a.a.c) — начало порта

Байтовый RLE (кодек DVC). Поток байтов; на каждый байт `by`:
- `op = by & 0xE0`; если `op` = 0x00/0x20/0x40/0x60 → соответствующий обработчик
  (`c`/`d`/`e`/`f`); иначе если `(by & 0x80)` → `b(by)` (abstract, читает цвет);
- переменная длина `g(n)` = младшие 5 бит + продолжение: пока следующий байт
  имеет те же старшие 3 бита (0xE0), `val |= (b & 0x1F) << (5*i)`, i=1..4;
- операции пишут в растровый буфер `m` (`com.avocent.b.d.b.b`): `m.a(pos)`,
  `m.c(pos,count)` (повтор цвета), `m.b(pos,count)` (копия из предыдущей строки),
  `m.a(int[])` (группы), `m.j()` текущая позиция;
- `f(n)` — 4-пиксельная группа по битовым флагам + группы по 7 (bitmask run),
  цвет = левый или верхний пиксель (флаги `&0x10,&0x8,&0x4,&0x2,&0x1`, продолжение `&0x80`).
Размеры кадра из видео-пакета (`j.b()/a()`), цвета — палитра/индирекция буфера.

Дальше: дореализовать `b(int)` (чтение цвета) и палитровый буфер `b.d.b.b`,
затем сверить с эталоном (скриншот окна Java-вьювера под xvfb).

## Статус порта декодера (в работе)

- Наш Node-клиент принимает видео (56 кадров `VID\0`/34305 + cлужебные).
- Кадр: `VID\0 | deadbeef | body[4]=414, body[6]=738 | flags[8] | data[12..]`.
- RLE-порт (`com.avocent.kvm.a.a.c` + подкласс `d`=DVC15): opcodes подтверждены
  строками: 0x00=No Change, 0x40=Copy Above, 0x20=Copy Left, 0x60=MS(mask),
  0x80|…=литерал (2 байта → 15-бит индекс → LUT RGB555).
- Кадры декодируются по смыслу (виден «текст»), но пиксельные значения неточны:
  доминируют idx 0x0000, 0x79fe, 0x7fff… Ни смена порядка каналов, ни W=414/738
  не исправляют → нужна эталонная сверка.
- Артефакты: `screenshots/ibm_ref_01..03.png` (эталон), `ibm_frame1.png`,
  `ibm_node_01.png`, `ibm_W414.png`, `ibm_v_*.png` (варианты) — для сверки.
- План: Java-оракул — вызвать `com.avocent.kvm.a.a.d` через рефлексию на
  захваченном кадре, выгрузить int[] буфер, сравнить с портом.

## Урок S2/S4 → IBM DVC15

Сверился с историей: у S4 кадры тайловые (TileXY row/col) и ошибка порядка
байт давала «пазл-рандом»; у S2 сырые пиксели — BGR, палитра 8bpp.
Применил к IBM: **обратный порядок байт индекса литерала** (`idx=(lo<<8)|hi`
вместо `(hi<<8)|lo`) — изображение стало осмысленным: чёрный фон + текст
(`screenshots/ibm_idxswap.png`), т.е. структура кадра верна.
Остаток: маппинг каналов/цвета текста и мелкий рассинхрон (~+227 px на кадр).
Кадры: все 414x738, flags 1/0/2/5/4/6/3; keyframe(bit0) + дельта вместе дают
полный экран. Дальше — Java-оракул (буфер из JAR) для точной сверки.

## ✅✅ РЕАЛИЗОВАНО: KVM-консоль в модуле ibm-imm (видео+HID)

Порядок стадий (закреплено в коде `platforms/ibm-imm/`):
1. `login.js` — веб-логин → `_appwebSessionId_` → JNLP → токен `user=0x…`.
2. `console-apcp.js` — TCP:3900 cleartext APCP: setup (int32 68, caps 0x605,
   2.40) → Login Request (тип 258, len=8+209) → priming (782/770/772/APCP/
   514/513/520/516/769/1027) + периодический тип 0 → видео.
3. Видео: `VID\0`+`deadbeef`+414×738+flags; **DVC15** RLE (opcodes 0x00 No Change,
   0x40 Copy Above, 0x20 Copy Left, 0x60 MS-mask + бит 0x10 = есть группы,
   0x80|… литерал 15-бит RGB555). Полный проход = keyframe + 1–2 дельты;
   кадр отдаётся по завершении прохода.
4. HID: клавиатура тип 512 `[0,down?1:0,code>>8,code&0xFF,0,0,0,0]`;
   мышь тип 513 `[0,btn,x>>8,x&0xFF,y>>8,y&0xFF,0,0]`.

**ВАЖНО (грабли):** mask-бит 0x10 = «читать группы» (перепутал — рассинхрон);
`c4` в mask ищется назад по ВСЕМУ буферу (`j-1`), не в пределах строки; LEN у
BEEF = 8+payload; магия setup int32=68/caps=0x605.

Проверено вживую: экран декодирован 1:1 и совпал с эталоном окна Java-вьювера
(`screenshots/20_node_full.png`, `30_node_mod_*.png`); Enter менял экран (~26.8k
пикселей). Модуль: `manifest.capabilities.kvm=true`.

## ✅ Финальная сверка: наш декод совпадает с реальным вьювером 1:1

Проверка на текущем состоянии хоста: запустили реальный Java-вьювер (через прокси
под xvfb) и одновременно наш модуль. **Реальный вьювер показал ТОТ ЖЕ «пёстрый»
экран**, что и наш декодер (`screenshots/50_ref_viewer_current.png` vs
`51_node_decode_current.png`) — совпадение 1:1. То есть это реальное содержимое
удалённого хоста в его текущем видеорежиме, а НЕ ошибка декодера.

Ранее (при нормальном экране PVE) наш декод совпал с эталоном: `20_node_full.png`.

### Итоговые грабли (все учтены в коде)
- `cli.fb` — контракт ядра (framebuffer-объект), иначе краш на снимке.
- Обязательный `onStatus('live')` — иначе ядро считает сессию мёртвой (чёрный экран).
- Мелкие кадры (30–33 б, flags with keyframe bit) — обновления **курсора**, не
  сбрасывать/не очищать экран по ним.
- Полный проход заканчивается НЕ на NPIX → кадр отдаём по «затишью» (debounce 180мс).
- Setup — дословно как у реального вьювера (int32 68, caps-байты 06/05, len 0x20).
- Клавиатура: HID usage → PS/2 scancode (тип 512); мышь — тип 513.

## Debug (как у S2): отлов смены режимов

`IRMC_DEBUG=1` (или `./start.sh --debug`). В логе сервера:
- `[ibm-imm] [msg] type=0x… len=… <hex>` — все не-видео сообщения (каталог виден);
- `[ibm-imm] [vesa] bmc-resolution WxH` — разрешение из сообщений BMC
  (`0x8201`/`0x8206`: два u16 W,H) — смена режима видна даже до первого кадра;
- `[ibm-imm] [vesa] mode=WxH (transition …)` — смена размера фреймбуфера;
- `[ibm-imm] [vid] #n type=0x8601 len=… flags=0x… kf=… WxH` — видео-кадры.

Замеченные типы BMC: `0x8100/0x8102` (статус), `0x8201/0x8206` (разрешение
738x414), `0x8204` (глубина `0x0f`=15 → DVC15), `0x8302/0x8430/0x8431`
(сессия/имена), `0x8601` (видео DVC15). При ребуте хоста разрешение меняется —
эти строки это покажут.

## Смена режима после ребута: ТЕКСТОВЫЙ режим (не DVC15-графика)

Поймали смену режима (как и просили). После перезагрузки хоста BMC отдаёт
**текстовый/BIOS-экран**: реальный вьювер показывает **белые «/» на чёрном**
(`screenshots/60_mode_text_ref.png`), а наш DVC15-декод этого же потока даёт
**зелёные полосы с теми же «/»** (`61_mode_text_node.png`).

Проверено: наш порт совпадает с Java-классом `com.avocent.kvm.a.a.d` **0 отличий**
и на этом потоке (cursor 60176). Значит вьювер в этом режиме рендерит ДРУГИМ
путём (текстовые атрибуты/шрифт/палитра), а не кодеком `d`.

Типы сообщений при этом те же: `0x8201/0x8206` → 738x414, `0x8204` → depth 15,
видео `0x8601`. То есть глубина в заголовке та же, но содержимое трактуется иначе
(вероятно, 8/4-битный текст + палитра, как в S2 text-mode).

**ВЫВОД**: графический режим (нормальная ОС/PVE) — работает (20_node_full);
текстовый/BIOS-режим — нужен отдельный рендер (атрибуты/шрифт/палитра). Это
следующий этап; пока ловится debug-логом `[vesa]`/`[vid]`.

> ⚠ уточнение (2026-09-15): разница «белые vs зелёные полосы» — вероятно,
> артефакт съёмки, а не рендера. `60_mode_text_ref.png` снят **в grayscale**
> (`import -window root` потерял цвет: файл `8-bit Gray`), а `61` — RGB. Сетка «/»
> у 60 и 61 **геометрически совпадает** (позиции символов те же), отличаются только
> цвета, которых у 60 в файле нет. Так что отдельный текстовый рендер, возможно,
> не требуется — проверять сверкой в цвете.

## Мониторинг ребута (23:34–23:37) — декод корректен

Запустили монитор (`/tmp/kilo/reboot-monitor.mjs`): держит KVM-сессию, лог
смен режима + авто-скрин при каждом изменении. Результат:
- **разрешение/режим не менялись** — всё время `738x414`, `depth=15` (DVC15);
- наш декод **корректен на всём ребуте**: виден Proxmox-бут (`[ OK ]`,
  «A start job is running for Network Connectivity») — белым/зелёным, цвета верные
  (`screenshots/80_boot_pve_ok.png`, `81_boot_pve_network.png`);
- кадры ребута: `screenshots/reboot/` (нумерованные), лог
  `/tmp/kilo/reboot_monitor.log`.

Вывод: «зелёные полосы» ранее — транзиентное состояние самого хоста (POST/зависший
экран), а не ошибка моста. Кодек/режим при ребуте не переключается.
Полигон для перезапусков: `root@ALT-POLY` (ALT-POLY, ALT Linux, тот же IMM).

## ✅ 1:1 с Java-декодером (объективная сверка) + найденные баги

Собрал оракул `Oracle3` (прогон ВСЕЙ последовательности кадров через Java-декодер
класс `d` + реальный буфер `com.avocent.b.d.b.b`, keyframe=`f()`), и сверял пиксели.

Найденные и исправленные расхождения (теперь **0 отличий** на всей последовательности):
1. **Чтение за концом кадра** в mask-группе (`do { b2=data[n++] } while`) и во втором
   байте литерала — Java останавливается при `n >= len` (`c.java:187,220`; `d.java:36`).
   Читали лишний байт → +7 пикселей на кадр и **сдвиг строк** («слипание» текста).
2. **Очистка буфера на keyframe** — Java делает `m.a()`+`m.c(0)` (не очистка), только
   сброс курсора; очистка затирала неизменённые участки.
3. **Сброс курсора после отдачи кадра в live** — Java сбрасывает только на keyframe.
4. Фон `type 0` таймером ломал нарезку кадров BMC → шлём **ACK после каждого кадра**
   (нарезка стала как у вьювера: 4084,4084,1511,…).

Сверка: JS vs Java на последовательности = **0/305532**; модуль live vs Java на той же
сессии = 18 px (только правый-нижний угол, эффект момента снимка).

## 🔴 ПЕРЕДАЧА СМЕНЫ (handover) — 2026-09-15, контекст пересыщен

### Что работает (проверено)
- **Автотокен**: `POST /data/login` (`user=&password=&SessionTimeout=`) → cookie
  `_appwebSessionId_` → `GET /designs/imm/viewer(<host>@443@…@jnlp@<user>@…).jnlp`
  → свежий `user=0x…`. Реализовано в `platforms/ibm-imm/login.js` (модуль).
- **Транспорт**: TCP:3900 cleartext APCP (setup = дословные байты вьювера:
  int32 68, caps-байты `06 05`, len 0x20, tail `…b4 00 1e 00`), Login Request
  (BEEF type 258, LEN=8+209), priming-байты (verbatim), затем `type 0` **как ACK
  после каждого кадра** (НЕ таймером — иначе BMC режет кадры и рвёт строки).
- **Нарезка кадров как у вьювера**: `4084,4084,1511,…`, курсоры
  `104211→236388→305526`. Наш live-поток теперь идентичен потоку вьювера.
- **Модуль** `platforms/ibm-imm/console-apcp.js`: fb-контракт ядра (`this.fb`),
  `onStatus('live')`, HID: клавиатура type 512 (HID→PS/2 scancode), мышь type 513.
  `manifest.capabilities.kvm=true`.
- Правки декодера: границы как в яве (нет чтения за концом кадра), нет очистки на
  keyframe (только сброс курсора), курсор не сбрасывается после отдачи кадра.

### «Слипание» — это БЫЛ баг нашего декодера (исправлен 10:19)
> ⚠ Исправление ошибочного вывода предыдущей правки вики (была ссылка на
> устаревшие артефакты и `vardec.py` со старой логикой):
> - **Вьювер чистый.** Наш декод давал «наезд строк» из-за лишнего прочитанного
>   байта на кадр (**+7 пикселей и сдвиг строк**) — см. «Что исправлено» выше.
>   Правка внесена в `console-apcp.js` в 10:19 и уже в рабочей копии.
> - Проверка на **живом** потоке (2026-09-15, синхронный захват: `proxy2.mjs` +
>   окно Java-вьювера под Xvfb, поток `p2c_2.bin`): наш декод == окно Java
>   **1:1**, `vnc_key_*`/`our_p2c2.png` без «наезда». Кодеки e/f/g (`113/114/115`)
>   на этом потоке дают мусор — не тот путь.
> - `110_viewer.png`/`80_boot_pve_ok.png` — захваты **до** правки 10:19, поэтому
>   содержат старый дефект (их и не нужно было брать эталоном).

### ✅ КЛАВИАТУРА исправлена (2026-09-15, проверено вживую)
`console-apcp.js`, сообщение 512 (`com.avocent.c.c.e`). Было **две** ошибки:
1. **Полярность**: вьювер шлёт `byte1 = down ? 0 : 1` (нажатие — 0,
   отпускание — 1); у нас было инвертировано. Вызовы:
   `com/avocent/app/c/d/a.java:48` press→`a(code,true)`, `:94` release→`a(code,false)`.
2. **Код клавиши**: вьювер шлёт **USB HID usage** без пересчёта
   (`com/avocent/b/d/a/d.java`: VK_A→4, VK_Z→29, VK_1→30, VK_0→39, VK_ENTER→40,
   VK_SPACE→44, VK_DELETE→76, модификаторы 224..231); у нас был лишний перевод
   HID→PS/2 scancode (`HID_TO_SCAN`, удалён).
Проверка вживую (BMC-IMM): `echo hidtest`+Enter → экран изменился, консоль
дошла до логин-скрина ALT PVE; то же через браузерный путь RFB (`/vnc`).
Формат на проводе: `BEEF 0200 0010 00 <down?00:01> <code hi> <code lo> 00 00 00 00`.
Мышь (513) проверена ранее и совпадает (`BEEF 0201 0010 00 <buttons> <x hi lo> <y hi lo> 00`).

### Выбор кодека (подтверждено по коду)
- `com/avocent/d/c/g.java` (обработчик видео): для `com.avocent.kvm.a.b.a.a`
  (VID-пакет) switch по `r()`=codec `k` (0..3): `0→u()=d` (DVC15), `1→s()=g`
  (DVC7), `2→t()=f` (DVC7_GRAY), `3→v()=e` (DVC23); для `j`-пакета — switch по
  типу: `34305/129→d`, `34306/130→g`, `34307/131→f`, `34314/138→e`
  (`com/avocent/d/d/a/c.java` — то же самое, методы `x()=d, y()=g, z()=f, A()=e`).
- Наш поток — тип `0x8601`=34305 → codec 0 → **класс `d` (DVC15)**; BMC шлёт
  `0x8204 depth=0x0f` (15) и разрешение `0x8201/0x8206 = 738x414` — согласовано.
- `com/avocent/kvm/a/c/b.java` (палитра/режимы W/X/Y/Z, tb/ub) и оракулы e/f/g
  для этой задачи **не нужны** — геометрия и цвета совпадают с вьювером.

### Артефакты/инструменты (в /tmp/kilo, вне git)
- `ref4.bin` — поток реального вьювера; `orc3_ref4.rgb` — дамп Java-класса `d`;
  `orc4_{e,f,g}.rgb` — дампы других классов.
- Оракулы: `Oracle3.java` (последовательность, класс `d`), `Oracle4.java`
  (`… <class>` параметром). Компилятор: `~/.cache/icedtea-web/jvm-cache/
  adoptium_21.0.11_x64-2/bin/{javac,java}`; GUI-JRE для запуска вьювера:
  `/opt/OpenWebStart/jre/bin/java`; CFR: `/tmp/kilo/cfr.jar`; декомпиляция:
  `/tmp/kilo/ibm_viewer/`.
- Захват/эталон вьювера: `proxy2.mjs` (127.0.0.1:3900→BMC, пишет `c2p_*.bin`/
  `p2c_*.bin`), `get-token.mjs`, запуск под `xvfb-run` + `import -window root`.
- Наш прямой декод: `direct.mjs` (PNG 112), сравнение: `cmp3.mjs` (0/305532).

### Коммиты
Изменения IBM-модуля и правки **НЕ закоммичены** (только по явной команде).
