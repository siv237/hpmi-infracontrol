# ibm-imm — IBM System x Integrated Management Module (IMM/IMM2)

Распознавание + **полноценная KVM-консоль** (видео + клавиатура + мышь).
Живой BMC: BMC-IMM, прошивка 8.41, IPMI 2.0.

## Консоль (ProtocolAPCP, порт 3900)
- **Вход**: веб-логин `POST /data/login` (`user=&password=&SessionTimeout=`) →
  кука `_appwebSessionId_` → `GET /designs/imm/viewer(...).jnlp` → одноразовый
  токен `user=0x…`.
- **Транспорт**: TCP:3900 (cleartext), setup `"APCP"` (int32 68, caps 0x605,
  версия 2.40), затем сообщения `"BEEF" + type(u16) + len(u16)`, где
  `len = 8 + payload`. Login Request — тип 258, payload 209.
- **После логина** шлётся priming-последовательность (типы 782/770/772,
  APCP-контроль, 514/513/520/516/769/1027) и периодический тип 0 — без них
  BMC не начинает видео.
- **Видео**: кадры тип 34305 (`"VID\0"` + `deadbeef` + `414×738` + flags);
  кодек **DVC15** (RLE: No Change / Copy Above / Copy Left / MS-mask / литерал
  15-бит RGB555 → `0x00RRGGBB`). Полный проход = keyframe + 1-2 дельты.
- **HID**: клавиатура — тип 512 (`[0, down?1:0, code>>8, code&0xFF, 0,0,0,0]`),
  мышь — тип 513 (`[0, buttons, x>>8, x&0xFF, y>>8, y&0xFF, 0,0]`).

Проверено вживую: экран PVE/`login:` декодирован 1:1 (совпал с эталонным
скриншотом окна Java-вьювера); нажатие Enter меняло экран (≈26.8k пикселей).

# Файлы
- `manifest.js` — метаданные (priority 92, capabilities.kvm=true, signatures.ipmi)
- `probe.js` — проба веб-сигнатуры
- `login.js` — веб-вход → KVM-токен
- `console-apcp.js` — APCP-клиент: setup/login/priming, декодер DVC15, HID
- `index.js` — фасад для реестра
- `test.js` — самотест (пробы/реестр)

# Ограничения
- Виртуальный носитель (`vm=1` в JNLP) не реализован.
- Разрешение фиксируется по видео-кадру (414×738 у этого BMC).
