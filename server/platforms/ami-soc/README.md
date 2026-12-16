# Модуль платформы: ami-soc (Fujitsu iRMC S4, AMI/SOC)

Статус: **реализован** (контракты probe/login/createConsole/createMedia).
Код перенесён из ядра; ядро использует модуль через реестр.

## Файлы модуля

| Файл | Роль |
|------|------|
| `manifest.js` | supported/access/capabilities/probes |
| `probe.js` | проба `web-signature` (Server: iRMC S4) |
| `login.js` | схема входа S4 (переиспользует `s4Session` из ядра) |
| `console-ivtp.js` | консоль IVTP (ConsoleClient) |
| `s4cmdir.js` | VirtualMedia CDMEDIA/IUSB (MediaRedirector) |
| `index.js` | сборка контрактов для ядра |

## Проверено на живом железе

| Модель | Прошивка | Что проверено | Дата |
|--------|----------|---------------|------|
| iRMC S4 (S4-TEST) | 7.69F | консоль, ввод, цвета, ISO (CDMEDIA) | 2026-09-11 |
| PRIMERGY RX300 S8 | 8.05F | консоль HTML5/WS, текстовый режим (boot-меню), мышь (клик в Anaconda) | 2026-12-16 |

## Грабли / quirks

- [11] GET_FULL_SCREEN = выгрузка кэша тайлов BMC, не захват: после старта
  сессии статика приходит чёрным, любой [11] затирает прорисованное
  (мигание). Полное обновление — `refreshCapture()` ([4] PAUSE + [6] RESUME,
  порт JViewer OnVideoRefreshRedirection; БЕЗ [11] в конце); на [23]
  GET_ACTIVE_CLIENTS в WS-режиме НЕ отвечать (эталон молчит; ответ
  провоцирует cold-dump); оверлей аппаратного курсора SOC — только в
  OTHER(3), в ABS рисует чёрный квадрат 64×64 в (0,0); смена разрешения
  дебаунсится двумя кадрами (`_resConfirm`) и вызывает refresh;
- мышь: слать ТОЛЬКО ABS-отчёты (кроме mode=1). Гаджет 046b:ff10 объявляет
  ABS+REL → гостевой evdev классифицирует его как TOUCHSCREEN и игнорирует
  REL-дельты (OTHER-3 от BMC — ловушка, JViewer-схема с дельтами там не
  работает); [28] SET_MOUSE_MODE проигнорируется; подробности —
  `wiki/knowledge/irmc-s4-ivtp.md`;
- текстовый режим SP-X: кадры ASCII/ASCII_ATTR/ASCII_ATTR_FONT — `resX` в
  КОЛОНКАХ (×8 = пиксели), не отбрасывать охранкой `resX<300`; рендер в
  `console-ivtp.js` (`_onTextFrame`), палитра — пакет 0x1001;

- вход: Digest за формой POST /login APPLY=99 → 302 sid; kvmtoken/webcookie из avr.jnlp;
- KVM и CDMEDIA — HTTP-Connect туннель `CONNECT host:443` + cookie;
- media auth: SendAuth_SessionToken, токен с offset 63 (иначе status=3);
- ответный IUSB-кадр зеркалит заголовок запроса;
- IVTP [24] MediaRedirectionState — подключение/отключение устройств;
- BMC объявляет фиксированные слоты (cdnum=2, hdnum=1) — это норма;
- канон пикселей 0x00RRGGBB.
