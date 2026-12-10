// IBM IMM KVM-консоль: протокол Avocent ProtocolAPCP (cleartext, порт 3900),
// вход по одноразовому токену из JNLP, видео-кодек DVC15 (RLE, 15-бит палитра),
// HID: клавиатура (тип 512) и мышь (тип 513). Альфа/канон: pix = 0x00RRGGBB.
// Самодостаточный клиент модуля (ядро не трогаем).
import net from 'node:net';
import fs from 'node:fs';

const APCP_VERSION = 68;          // int32 в setup (проверено вживую)
const CAPS = 1541;                // 0x605
const VER_MAJOR = 2, VER_MINOR = 40;
const SETUP_TYPE = 3;
// Priming-последовательность клиента после логина (снята с реального вьювера;
// без неё BMC не начинает слать видео). Содержит фиксированный APCP-контроль —
// воспроизводим байт-в-байт.
const PRIME = Buffer.from(
  '415043500000000c04000000' +
  '42454546030e00100101000000000000' +
  '42454546030200100400030000000000' +
  '42454546030400100000000000000000' +
  '4150435000000044010001029f022500000000042045e4fb0170b387a19ede64ac1a1388c49e432c90a6be9dc8128b424229388c0900000000b4001e0000000000000000' +
  '42454546020200100000000000000000' +
  '42454546020100100000019a01360000' +
  '42454546020800100100000000000000' +
  '42454546020400100000000000000000' +
  '42454546030100100000000000000000' +
  '42454546040300100100000000000000', 'hex');
const TYPE0 = Buffer.from('42454546000000100100000000000000', 'hex');
// APCP-контроль (keepalive) — вьювер шлёт его периодически; без него BMC
// роняет сессию в простое (клавиши перестают доходить).
const APCP_PING = Buffer.from('415043500000000c04000000', 'hex');
const PORT = 3900;
const QUIET_MS = 320;             // затишье перед отдачей кадра
const MAX_MS = 500;               // жёсткий дедлайн от первого чанка
// Точный setup реального вьювера (случайность подставляется в _setup).
const SETUP_TEMPLATE = '41504350000000440100010203022800000006052096435579564c3ed2332f2fd3a39f64c5525ecf762ae6e83c015eb63f8c2efac100000000b4001e0000000000000000';

// LUT DVC15: 15-бит RGB555 -> 0x00RRGGBB
const LUT = new Int32Array(32768);
for (let i = 0; i < 32768; i++) {
  const r = ((i & 0x7c00) >>> 7) & 0xff, g = ((i & 0x3e0) >>> 2) & 0xff, b = ((i & 0x1f) << 3) & 0xff;
  LUT[i] = (r << 16) | (g << 8) | b;
}

export class ApcpConsole {
  constructor(opts, events) {
    this.opts = opts || {};
    this.events = events || {};
    // Контракт ядра: у клиента есть this.fb { width, height, pix } в каноне 0x00RRGGBB
    this.fb = { width: 0, height: 0, pix: new Uint32Array(0) };
    this.cursor = 0;
    this._sock = null; this._inbuf = Buffer.alloc(0); this._phase = 0;
    this._t0 = null; this._timer = null; this._closed = false;
    this._buttons = 0; this._mx = 0; this._my = 0;
    this._pressed = new Set();
    this._prevPix = null;
    this._dbg = process.env.IRMC_DEBUG === '1';
    this._dump = opts && opts.dumpPath ? fs.createWriteStream(opts.dumpPath) : null;
  }

  _log(...a) { if (this._dbg) console.log('[ibm-imm]', ...a); }

  // ---- APCP/сообщения ----
  _setup() {
    // Байт-в-байт как у реального вьювера (иначе BMC отдаёт НЕ 15-битный поток):
    // "APCP" int32 68, short 256, short 258, type=3, ver 2.40, caps(int32)=6,
    // байт 0x05, len=32, random[32], хвост.
    const b = Buffer.from(SETUP_TEMPLATE, 'hex');
    for (let i = 22; i < 54; i++) b[i] = (Math.random() * 256) | 0;
    return b;
  }
  _msg(type, payload) {
    const p = payload || Buffer.alloc(0);
    const total = 8 + p.length;
    const h = Buffer.from([0x42, 0x45, 0x45, 0x46, (type >> 8) & 0xff, type & 0xff, (total >> 8) & 0xff, total & 0xff]);
    return Buffer.concat([h, p]);
  }
  _login(token) {
    const p = Buffer.alloc(209); let o = 0;
    const user = Buffer.alloc(96); Buffer.from(String(token || ''), 'latin1').copy(user, 0, 0, Math.min(96, Buffer.byteLength(String(token || ''))));
    p.writeUInt8(Math.min(String(token || '').length, 96), o); o++; user.copy(p, o); o += 96;
    p.writeUInt8(0, o); o++; o += 96;                       // пустой пароль
    o += 8;                                                  // random/0
    p.writeUInt8(0, o); o++;                                 // o
    p.writeUInt8(0, o); o++;                                 // p
    p.writeInt32BE(0, o); o += 4;                            // r
    p.writeUInt8(0, o); o++;                                 // q
    return this._msg(258, p);
  }

  async start() {
    const host = this.opts.host, token = this.opts.token;
    if (!host || !token) throw new Error('ibm-imm: нет host/токена для APCP-консоли');
    this._t0 = Date.now();
    await new Promise((resolve, reject) => {
      const sock = net.connect({ host, port: this.opts.kvmPort || PORT });
      this._sock = sock;
      sock.setNoDelay(true);
      sock.setTimeout(15000);
      sock.on('connect', () => { this._log('connect'); sock.write(this._setup()); });
      sock.on('data', (d) => this._onData(d));
      sock.on('error', (e) => { this.events.onError?.(e); if (this._phase === 0) reject(e); });
      sock.on('close', () => { this._closed = true; if (this._timer) clearInterval(this._timer); this.events.onExit?.(); });
      sock.on('timeout', () => { this._log('timeout'); });
      setTimeout(() => resolve(), 300);   // старт асинхронный, как у S4
    });
  }

  _onData(d) {
    if (this._dump) this._dump.write(d);
    this._inbuf = Buffer.concat([this._inbuf, d]);
    for (;;) {
      if (this._inbuf.length < 8) return;
      const magic = this._inbuf.slice(0, 4).toString('latin1');
      let total, type;
      if (magic === 'APCP') { if (this._inbuf.length < 8) return; total = this._inbuf.readInt32BE(4); type = 'APCP'; }
      else { type = (this._inbuf[4] << 8) | this._inbuf[5]; total = (this._inbuf[6] << 8) | this._inbuf[7]; }
      if (total < 8 || this._inbuf.length < total) return;
      const msg = this._inbuf.slice(0, total); this._inbuf = this._inbuf.slice(total);
      this._onMessage(magic, type, msg);
    }
  }

  _onMessage(magic, type, msg) {
    if (this._phase === 0 && magic === 'APCP') {
      // setup response -> логин -> priming
      this._phase = 1;
      this._log('APCP setup ok', msg.slice(8, 20).toString('hex'));
      this._sock.write(this._login(this.opts.token));
      return;
    }
    if (this._phase === 1 && magic !== 'APCP' && type === 33541) {   // Login Response
      this._phase = 2;
      this._log('login response -> priming');
      this._sock.write(PRIME);
      // type 0 шлём НЕ по таймеру, а как ACK после каждого видео-кадра (как
      // реальный вьювер) — иначе BMC режет апдейт на мелкие куски и рвёт ряд.
      return;
    }
    if (type === 34305 || type === 34306 || type === 34307 || type === 34314 || (magic === 'VID\u0000')) {
      this._onVideo(msg, type);
      return;
    }
    // Разрешение/режим от BMC (0x8201/0x8206: два u16 — W,H) — фиксируем смену
    // режима даже до первого видео-кадра (актуально при ребуте хоста).
    if ((type === 0x8201 || type === 0x8206) && msg.length >= 12) {
      const w = msg.readUInt16BE(8), h = msg.readUInt16BE(10);
      if (w > 0 && h > 0 && (w !== this._resW || h !== this._resH)) {
        this._resW = w; this._resH = h;
        this._log(`[vesa] bmc-resolution ${w}x${h}`);
        this.events.onStatus?.(`vesa:${w}x${h}`);
      }
    }
    // Debug (как S2): логируем все не-видео сообщения — по ним видно смену
    // режима/цвета (DvcColorMode/разрешение) при перезагрузке хоста.
    if (this._dbg) {
      this._msgN = (this._msgN || 0) + 1;
      if (this._msgN <= 200) {
        const head = msg.slice(8, 8 + Math.min(24, msg.length - 8)).toString('hex');
        this._log(`[msg] type=0x${(type >>> 0).toString(16)} len=${msg.length} ${head}`);
      }
    }
  }

  _onVideo(msg, type) {
    if (msg.length < 20) return;
    // Мелкие кадры (30–33 б, флаги 0x03 с битом keyframe) — обновления курсора,
    // а не новый кадр. Если их трактовать как keyframe, они обнуляют весь экран.
    if (msg.length < 64) return;
    const body = msg.slice(8);
    const h = body.readUInt16BE(4), w = body.readUInt16BE(6);
    if (w > 0 && h > 0 && (w !== this.fb.width || h !== this.fb.height)) {
      const prev = this.fb.width ? `${this.fb.width}x${this.fb.height}` : '-';
      this.fb.width = w; this.fb.height = h; this.fb.pix = new Uint32Array(w * h); this.cursor = 0;
      this._log(`[vesa] mode=${w}x${h} (transition ${prev} -> ${w}x${h})`);
      this.events.onStatus?.(`vesa:${w}x${h}`);
    }
    const flags = body[8];
    const keyframe = (flags & 1) !== 0;
    const data = body.slice(12);
    if (this._dbg) {
      this._vf = (this._vf || 0) + 1;
      if (this._vf <= 40) this._log(`[vid] #${this._vf} type=0x${(type >>> 0).toString(16)} len=${msg.length} flags=0x${flags.toString(16)} kf=${keyframe} ${this.fb.width}x${this.fb.height}`);
    }
    this._decode(data, keyframe);
    try { this._sock.write(TYPE0); } catch {}   // ACK кадра (как вьювер)
    // BMC шлёт апдейт 2-4 кадрами подряд (keyframe + дельты), причём проход
    // заканчивается НЕ на NPIX (часть пикселей не менялась). Поэтому отдаём кадр
    // по «затишью»: через 180 мс после последнего чанка (без «полукадров»).
    if (this.fb.width && this.fb.height && this._phase === 2) {
      // Коалесцинг с ЖЁСТКИМ дедлайном: ждём 320мс затишья, но не дольше
      // 500мс от первого чанка. Иначе при непрерывном потоке чанков таймер
      // сбрасывается бесконечно и в браузер НЕ уходит ни одного обновления
      // (ввод «не работает» — экран заморожен на первом кадре).
      const now = Date.now();
      if (!this._emitTimer) {
        this._emitFirst = now;
        this._emitTimer = setTimeout(() => this._emit(), QUIET_MS);
      } else if (now - this._emitFirst < MAX_MS) {
        clearTimeout(this._emitTimer);
        this._emitTimer = setTimeout(() => this._emit(), QUIET_MS);
      }
    }
  }

  _emit() {
    this._emitTimer = null; this._emitFirst = 0;
    if (!this.fb.width || this._closed) return;
    // Даём BMC время прислать все чанки апдейта (keyframe + дельты), иначе
    // отдаём «полукафр» с чёрными областями (мелькание при вводе).
    // Курсор НЕ сбрасываем (как ява): сброс только на keyframe. Иначе
    // следующий delta-кадр рисуется с 0 и ломает строки («слипание»).
    // Отдаём только dirty-регион (bbox) — иначе на каждый кадр уходит
    // полный экран RGBA (~1.2 МБ при 738x414), браузер не успевает и
    // показывает устаревшие кадры (симптом — «мусор» при вводе; S2-оптимизация).
    const rects = this._diffRects();
    this._prevPix = this.fb.pix.slice();
    if (rects === null || rects.length > 0) this.events.onFrame?.(this.fb, rects);
    if (!this._live) {
      this._live = true;
      this.events.onStatus?.(`vesa:${this.fb.width}x${this.fb.height}`);
      this.events.onStatus?.('live');
      // Периодический APCP-контроль: BMC роняет сессию в простое (клавиши
      // перестают доходить) — вьювер шлёт этот пинг постоянно.
      if (!this._timer) this._timer = setInterval(() => { try { this._sock?.write(APCP_PING); } catch {} }, 3000);
    }
  }

  // Bbox изменённых пикселей относительно последнего отданного кадра.
  // null → нужен полный кадр (первый/смена размера), [] → изменений нет.
  _diffRects() {
    const { width: w, height: h, pix } = this.fb;
    const prev = this._prevPix;
    if (!w || !h) return [];
    if (!prev || prev.length !== pix.length) return null;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        if (pix[o + x] !== prev[o + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return [];
    const rw = maxX - minX + 1, rh = maxY - minY + 1;
    // Большая перерисовка (скролл/полный кадр) — отдаём целиком: дробить
    // её на мелкие регионы смысла нет, а лишние rect'ы нагружают клиент.
    if (rw * rh > (w * h) >> 1) return null;
    return [{ x: minX, y: minY, w: rw, h: rh }];
  }

  _decode(data, keyframe) {
    const pix = this.fb.pix;
    if (!this.fb.width || !pix.length) return;
    // ВАЖНО: НЕ очищаем буфер на keyframe! BMC в таком проходе перерисовывает
    // только изменённые участки; очистка затирала середину → «слипание» текста.
    // Keyframe = только сброс курсора в начало координатной записи.
    if (keyframe || !pix.length) this.cursor = 0;
    let n = 0, j = this.cursor;
    const W = this.fb.width, NPIX = W * this.fb.height;
    const g = (by) => {
      let v = by & 0x1f, i = 1; const op = by & 0xe0;
      while (i < 5 && n < data.length && (data[n] & 0xe0) === op) { v |= (data[n] & 0x1f) << (i * 5); n++; i++; }
      return v;
    };
    while (n < data.length && j < NPIX) {
      const by = data[n++]; const op = by & 0xe0;
      if (op === 0x00) j += g(by);
      else if (op === 0x40) { const c = g(by), s = j - W; for (let i = 0; i < c; i++) { if (s + i >= 0) pix[j + i] = pix[s + i]; } j += c; }
      else if (op === 0x20) { const c = g(by), v = j > 0 ? pix[j - 1] : 0; for (let i = 0; i < c; i++) pix[j + i] = v; j += c; }
      else if (op === 0x60) {
        const c5 = j > 0 ? pix[j - 1] : 0; let c4 = c5;
        for (let k = j - 1; k >= 0; k--) { if (pix[k] !== c5) { c4 = pix[k]; break; } }
        for (let k = 0; k < 4; k++) pix[j++] = (by & (8 >> k)) ? c4 : c5;
        if (by & 0x10) { let b2; do { if (n >= data.length) break; b2 = data[n++]; for (let k = 0; k < 7; k++) pix[j++] = (b2 & (0x40 >> k)) ? c4 : c5; } while (b2 & 0x80); }
      } else if (by & 0x80) { if (n >= data.length) break; const hi = by & 0x7f, lo = data[n++]; pix[j++] = LUT[(hi << 8) | lo]; }
      else break;
    }
    this.cursor = j;
  }

  // ---- HID ----
  // Ядро/мост шлют USB HID usage-коды (vnc.js KEYSYM_TO_HID). Вьювер IBM
  // шлёт их в сообщении 512 БЕЗ пересчёта: ком.avocent.b.d.a.d мапит VK-код
  // прямо в HID (VK_A→4, VK_ENTER→40, VK_SPACE→44, VK_DELETE→76,
  // модификаторы 224..231). Ранее мы ошибочно переводили HID→PS/2 scancode.
  key(hid, down) {
    if (!this._sock || this._closed) return;
    if (down) this._pressed.add(hid); else this._pressed.delete(hid);
    this._sendKey(hid, down);
  }
  _sendKey(hid, down) {
    const code = hid & 0xffff;
    const p = Buffer.alloc(8);
    // Вьювер (com.avocent.c.c.e.m()): byte1 = down ? 0 : 1 (нажатие — 0,
    // отпускание — 1). Вызовы: com.avocent.app.c.d.a: press -> a(code,true),
    // release -> a(code,false). У нас было инвертировано — клавиатура не работала.
    p[0] = 0; p[1] = down ? 0 : 1; p[2] = (code >> 8) & 0xff; p[3] = code & 0xff;
    this._sock.write(this._msg(512, p));
  }
  // Отпустить все зажатые клавиши (аналог «clear the pending keys» вьювера
  // при потере фокуса) — иначе модификаторы «залипают» и ввод искажается.
  releaseAllKeys() {
    if (!this._sock || this._closed) return;
    for (const hid of this._pressed) this._sendKey(hid, false);
    this._pressed.clear();
  }
  _mouse(buttons) {
    if (!this._sock || this._closed) return;
    const p = Buffer.alloc(8);
    p[1] = buttons & 0xff; p[2] = (this._mx >> 8) & 0xff; p[3] = this._mx & 0xff; p[4] = (this._my >> 8) & 0xff; p[5] = this._my & 0xff;
    this._sock.write(this._msg(513, p));
  }
  mouseAbs(x, y) { this._mx = x | 0; this._my = y | 0; this._mouse(this._buttons); }
  mouseButtons(x, y, mask) { this._mx = x | 0; this._my = y | 0; this._buttons = mask | 0; this._mouse(this._buttons); }
  mouseMove(x, y) { this.mouseAbs(x, y); }
  invalidateFull() { this._prevPix = null; }
  stop() { try { this.releaseAllKeys(); } catch {} this._closed = true; if (this._timer) clearInterval(this._timer); try { this._sock?.destroy(); } catch {} try { this._dump?.end(); } catch {} }
  disconnect() { this.stop(); }
}
