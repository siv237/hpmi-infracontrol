# Модуль платформы: xcc (Lenovo XClarity Controller / IMM3)

Статус: **код готов — ждёт живого прогона через InfraControl и подтверждения
владельца** (ROADMAP п.17). Контракты: probe/login/createConsole. Кадр видео
получен и декодирован харнесом на живом BMC (2026-12-11), но сквозной путь
через ядро ещё не проверялся.

Железо: System x M5 / NeXtScale с XCC (IMM3). НЕ путать со старым
IMM/IMM2 (`ibm-imm`) — там другой веб и другой ритуал.

## Файлы модуля

| Файл | Роль |
|------|------|
| `manifest.js` | supported/access/capabilities/probes (priority 93) |
| `probe.js` | чистый матч `matchXcc` + проба веб-оболочки HTTPS:443 |
| `login.js` | `POST /api/login` (JSON) → Bearer + XSRF → `rp_cred` (одноразовые KVM-креды) |
| `console-xcc.js` | консоль: primary+video WS (порт 3900), APCP-ритуал, HID, коалесинг кадров |
| `rvas-decoder.js` | обёртка PILOT4/RVAS-декодера над vendor-скриптами в vm-sandbox |
| `vendor/` | Avocent SDK_Pilot4 (`decompressdvc.js`, `rledecoder.js`, ©2020 Avocent, обфусцированы) |
| `index.js` | сборка контрактов для ядра |

## Протокол (кратко, детали — `wiki/knowledge/xcc-imm3.md`)

1. `POST /api/login` `{username,password}` → `access_token` (Bearer) + cookie
   XSRF (`X-XSRF-TOKEN` на все REST-запросы).
2. `POST /api/providers/rp_cred` `{Preempt,PreemptTimeout}` → одноразовые
   временные KVM-креды (`username`/`password`). Без тела — `return:650`.
3. Primary WS: `wss://bmc:3900` (subprotocol `lws-dvc-protocol`) → APCP setup
   → login msg type 258 (payload 209B: user96+pass96+clientRandom) → сессия.
4. Video WS: второй сокет с теми же кредами → `VideoChannelAuthRequest`
   (0x01) → `VideoEnable` payload `[01][01]` → поток PILOT4/RVAS
   (deadbeef-фрейминг, типы 0x84xx/0x8Bxx). Без ack (BEEF `0x0000`) BMC
   троттлит — полный кадр не присылает.
5. HID: 0x200 (клавиатура) / 0x201 (мышь).

Канон пикселей: RGB555 → `0x00RRGGBB` (цветность подтверждена на живом BMC).

## Грабли / quirks

- Машина под XClarity Administrator (managed auth): локальная учётка
  переопределена LXCA — нужна рабочая учётка XCC/LXCA.
- Второй WS с ТЕМИ ЖЕ кредами до активации — отказ (`0x8305 res=03`);
  креды одноразовые, при реконнекте брать новые через `rp_cred`.
- Пустые `0x8400/0x8401/0x8402/0x8205/0x8413/0x8415` игнорируются BMC —
  видео стартует только auth 0x01 + enable `[01][01]`.
- `videodata` в сообщении модели — живой буфер: копировать сразу, до
  `clearData`.
- IPMI по сети на таких машинах может быть недоступен — модуль его не
  требует (caps.ipmi все false).

## Тесты

`node --test server/platforms/xcc/test.js` — без сети: матч-функция проб на
фикстурах + загрузка RVAS-декодера (vm) + RGB555→канон.
