// iRMC S4 консоль (AMI JViewer / IVTP-протокол) — по декомпиляту
// raw/JViewer_S4.jar + JViewer-SOC_S4.jar (см. wiki/bmc-jar-download.md).
// Протокол НЕ Mahogany (S2): это AMI-стек.
//
// Транспорт: HTTP CONNECT-туннель на WEB-порт (singleportenabled=1):
//   CONNECT <host>:<webPort> HTTP/1.1\n cookie <webcookie>\r\n\r\n
//   JVIEWER VIDEO cookie <webcookie>\r\n\r\n
//   -> «HTTP/1.0 200» + байты туннеля дальше по сокету.
//
// Рукопожатие (JViewerApp.OnKVMClientStart, строки ~1752-1817):
//   [21 GET_WEB_TOKEN]   hdr(21,len,0) + webcookie-байты
//   [18 VALIDATE_VIDEO_SESSION] (size 381):
//        byte tokenType(0=WEB) + kvmtoken padded to 130
//        + clientIP padded to 65 + clientUser padded to 129 + MAC...
//   [6  RESUME_REDIRECTION] hdr(6,0,0)
//   <- [19 VALIDATE_VIDEO_SESSION_RESPONSE] (статус 1 = ok)
//   <- [25 VIDEO_FRAGMENT]* кадры: hdr + fragNum(2 LE) + payload;
//      финал фрагмента: fragNum&0x8000; первый: fragNum&0x7FFF==0.
//      Кадр: 34-б заголовок SOCFrameHdr (LE) + пиксели.
//
// Кодеки (SOCJVVideo.decompressframe): 0/10 raw, 6/8 RLE, 4/7 QLZW.
// Пока поддержаны raw и RLE (16/24bpp — как у реальных iRMC S4;
// QLZW добавим по необходимости).
//
// Ввод: IUSB-HID пакеты [1]:
//   клавиатура: hdr(1,41,0) + «IUSB    » + 1,0,32,0, len=9, 0, dev 48(0x30),
//     proto 16(0x10), 0x80, 2,0,0,0, seq(4), 0,0,0,0, 8, [6 байт USB-отчёт],
//     checksum на offset 19 = -(сумма байт 8..39).
//   мышь ABS: hdr(1,39,0) + те же поля (dev 49(0x31), proto 32(0x20),
//     ifnum 1, len 6) + btn(1) x(2) y(2) wheel(1).
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import os from 'node:os';

// Отладка IVTP: IRMC_DEBUG=1 (или IVTP_DEBUG) — дамп HID-пакетов в лог сервера.
const DEBUG = !!Number(process.env.IVTP_DEBUG || process.env.IRMC_DEBUG || 0);

const IVTP = {
  HID: 1, PAUSE: 4, RESUME: 6, STOP_IMMEDIATE: 8, BLANK_SCREEN: 9,
  GET_USB_MOUSE_MODE: 10, GET_FULL_SCREEN: 11,
  VALIDATE_VIDEO_SESSION: 18, VALIDATE_VIDEO_SESSION_RESPONSE: 19,
  GET_KEYBD_LED: 20, GET_WEB_TOKEN: 21, SESSION_ACCEPTED: 23,
  CONNECTION_ALLOWED: 23,   // = SESSION_ACCEPTED (0x17): HTML5/WS — BMC шлёт первым,
                            // после него клиент слаёт GET_WEB_TOKEN + VALIDATE
  MEDIA_REDIR_STATE: 24,
  VIDEO_FRAGMENT: 25, SET_MOUSE_MODE: 28, POWER_STATUS: 34,
  CONF_SERVICE_STATUS: 37, MOUSE_MEDIA_INFO: 38, GET_ACTIVE_CLIENTS: 39,
  GET_USER_MACRO: 40, KVM_SHARING: 51, MEDIA_LICENSE_STATUS: 53,
  KVM_DISCONNECT: 54, SET_KBD_LANG: 55, KEEP_ALIVE: 57, // 0x39 — HTML5 keepalive каждые 3с
  // SOC-расширения (SOCIVTPPktHdr): палитра/атрибуты/аппаратный курсор
  TEXT_ATTR: 4096,      // 0x1000 — атрибуты текстового режима (16б)
  TEXT_PALETTE: 4097,   // 0x1001 — палитра 256×4 (текст/8bpp)
  XCURSOR: 4098, CURSOR_POS: 4099,
};

// Типы кадров SOCFrameHdr.getFrameType(): 0=ASCII_ONLY, 1=ASCII_ATTR,
// 2=ASCII_ATTR_FONT — текстовый режим (resX в колонках, ×8 = пиксели).
const FT_TEXT = [0, 1, 2];

// Стандартная VGA-палитра (как в S2 irmc-decode.js до реальной SetPalette);
// индексы 16..255 — серый трафарет (тексту нужны только 0..15).
const VGA16 = [
  0x000000, 0x0000AA, 0x00AA00, 0x00AAAA, 0xAA0000, 0xAA00AA, 0xAA5500, 0xAAAAAA,
  0x555555, 0x5555FF, 0x55FF55, 0x55FFFF, 0xFF5555, 0xFF55FF, 0xFFFF55, 0xFFFFFF,
];
function defaultPalette() {
  const p = new Uint32Array(256);
  for (let i = 0; i < 16; i++) p[i] = VGA16[i];
  for (let i = 16; i < 256; i++) { const g = (i * 255) >> 8; p[i] = (g << 16) | (g << 8) | g; }
  return p;
}

function ivtpHdr(type, size, status = 0) {
  const b = Buffer.alloc(8);
  b.writeInt16LE(type, 0);
  b.writeInt32LE(size, 2);
  b.writeInt16LE(status, 6);
  return b;
}

function ivtpParse(buf) {
  return { type: buf.readInt16LE(0), size: buf.readInt32LE(2), status: buf.readInt16LE(6) };
}

// DrleBuffer (CompressionRLE.drle_PIII, путь 24bpp): байтовый RLE.
// RCODE=0x55: [55 cnt val] -> повтор val (cnt+1) раз; cnt 0 -> литерал 55;
// cnt 1 -> литерал AA; TCODE=0xAA: [AA val] -> 3x val; прочее -> литерал.
function drleBytes(src, start, end, dst, dstStart = 0) {
  let s = start, d = dstStart;
  while (s < end) {
    const b = src[s++];
    if (b === 0x55) {
      const cnt = src[s++];
      if (cnt === 0) { dst[d++] = 0x55; continue; }
      if (cnt === 1) { dst[d++] = 0xaa; continue; }
      const v = src[s++];
      for (let i = 0; i < cnt + 1; i++) dst[d++] = v;
    } else if (b === 0xaa) {
      const v = src[s++];
      dst[d++] = v; dst[d++] = v; dst[d++] = v;
    } else dst[d++] = b;
  }
  return d;
}
// Пары u16/u32 (fwd_drle_16/24bpp) — для 16bpp-кадров
function drle16(src, start, end, dst) {
  // пары: u16 счётчик (0x8000 = повтор следующего u16), иначе литералы
  let s = start, d = 0;
  while (s + 2 <= end) {
    let cnt = src.readUInt16LE(s); s += 2;
    if (cnt & 0x8000) {
      const v = s + 2 <= end ? src.readUInt16LE(s) : 0; s += 2;
      cnt &= 0x7fff;
      for (let i = 0; i < cnt; i++) { dst.writeUInt16LE(v, d); d += 2; }
    } else {
      for (let i = 0; i < cnt && s + 2 <= end; i++) {
        dst.writeUInt16LE(src.readUInt16LE(s), d); s += 2; d += 2;
      }
    }
  }
  return d;
}
function drle24(src, start, end, dst) {
  // пары: u32 счётчик (0x8000_0000 = повтор следующего u32), иначе литералы
  let s = start, d = 0;
  while (s + 4 <= end) {
    let cnt = src.readUInt32LE(s); s += 4;
    if (cnt & 0x80000000) {
      const v = s + 4 <= end ? src.readUInt32LE(s) : 0; s += 4;
      cnt &= 0x7fffffff; // count (переполнение u32 маловероятно на кадре)
      for (let i = 0; i < cnt; i++) { dst.writeUInt32LE(v, d); d += 4; }
    } else {
      for (let i = 0; i < cnt && s + 4 <= end; i++) {
        dst.writeUInt32LE(src.readUInt32LE(s), d); s += 4; d += 4;
      }
    }
  }
  return d;
}

// ---- Фреймбуфер RGBA (совместим с vnc.js/noVNC-слоем) ---------------------
class IvtpFramebuffer {
  constructor() {
    this.width = 0; this.height = 0; this.pix = new Uint32Array(0);
  }
  resize(w, h) {
    if (w !== this.width || h !== this.height) {
      const old = this.pix, ow = this.width, oh = this.height;
      this.width = w; this.height = h;
      this.pix = new Uint32Array(w * h);
      // Копируем перекрывающуюся область: при ложной/временной смене
      // разрешения статика не должна «гаснуть» до полного кадра
      // (симптом: чёрная верхняя половина, затухающая за 10с keyframe).
      if (old && old.length && ow && oh) {
        const cw = Math.min(ow, w), ch = Math.min(oh, h);
        for (let y = 0; y < ch; y++) this.pix.set(old.subarray(y * ow, y * ow + cw), y * w);
      }
      return true;
    }
    return false;
  }
}

// ---- Клиент ---------------------------------------------------------------
export class IvtpClient {
  // cfg: { host, username, password, port, secure, kvmtoken, webcookie,
  //        kvmPort, kvmSecure } — токены одноразовые, выдаёт getSession()
  constructor(cfg, events) {
    this.cfg = cfg;
    this.events = events; // { onStatus, onFrame, onError, onExit }
    this.fb = new IvtpFramebuffer();
    this.sock = null;
    this.rx = Buffer.alloc(0);       // накопитель туннеля (после 200 OK)
    this.state = 'tunnel';           // tunnel -> hello -> live
    this._frameBuf = Buffer.alloc(0);
    this._fragRemain = 0;
    this._pendRes = null;           // разрешение, ожидающее подтверждения (дебаунс)
    this._prevComplete = true;    // HTML5/WS: след. 0x19 — начало нового кадра
    this._hdrBuf = null;          // HTML5/WS: 34-б заголовок текущего кадра
    this._seq = 0;
    this._closed = false;
    this._iaTimer = null;
    this._mods = 0;
    this._keys = new Set();
    this._mx = 0; this._my = 0; this._mbtn = 0; this._mwheel = 0;
    // Режим мыши от BMC (пакет [10]): 1=RELATIVE, 2=ABSOLUTE, 3=OTHER.
    // Нативные вьюеры (Java USBMouseRep.report, HTML5 window.mousemode)
    // СЛЕДУЮТ ему; раньше [10] игнорировался и всегда слал ABS — без
    // планшет-драйвера в госте (early boot/инсталлятор) мышь «не работает».
    this._mouseMode = 0;
    this._relPos = null; // модель позиции курсора гостя для RELATIVE
    this._cursor = { mode: 0, pal: [], map: null, pos: null, dirty: false };
    // Текстовый режим (ASCII/ASCII_ATTR/ASCII_ATTR_FONT): таблица шрифтов
    // 2048 глифов × 32б (FontTable.FONT_TABLE_SIZE=65536), палитра 256,
    // последний экран — для перерисовки при приходе палитры.
    this._font = new Uint8Array(2048 * 32);
    this._fontH = 16;
    this._pal = defaultPalette();
    this._textState = null; // { raw, f, type } — последний текстовый кадр
    // WS-транспорт (HTML5-вьюер iRMC 8.05F): this.sock — shim над WebSocket,
    // совместимый с net/tls (write/destroy), поэтому весь протокол (парсер,
    // кодеки, HID) работает без изменений.
    this._ws = null;          // экземпляр WebSocket (ws)
    this._wsmode = 'binary';  // выбранный субпротокол: 'binary' | 'base64'
    this._kaTimer = null;     // keepalive-таймер (HTML5)
    // Заявка на мастер KVM (KVM_SHARING): после mc reset в SP-X живёт
    // призрак-holder; без заявки 0x32 слайв не получает видео (см. BUG-009).
    this._claimN = 0;
    this._claimAt = 0;
    this._promoted = false;
  }

  // Явная заявка «дать полный доступ» — пакет 0x32 SET_NEXT_MASTER size=0
  // status=0 (кнопка request_full у нативного вьюера). BMC опрашивает
  // holder-призрака; без ответа ~32 с таймаут → RESPONSE_TO_SLAVE+TIMEOUT →
  // нас делают мастером, видеозахват стартует. Троттлинг: не чаще 1/10с,
  // максимум 5 заявок на сессию.
  _claimMaster(reason) {
    if (!this._ws || this._promoted) return;
    const now = Date.now();
    if (this._claimN >= 5 || now - this._claimAt < 10000) return;
    this._claimN++; this._claimAt = now;
    if (DEBUG) console.log('[ivtp] TX 0x32 claim-master (' + reason + ') #' + this._claimN);
    this.sock?.write(ivtpHdr(50, 0, 0));
  }

  // Запуск видеопотока: JViewer-последовательность [51 lockscreen=2][34
  // power][40 macro][11 full]. Без неё SP-X после mc reset/призраков держит
  // blank, даже если сессия валидирована и мастер (BUG-009).
  _kickVideo() {
    this.sock?.write(Buffer.concat([ivtpHdr(51, 1, 0), Buffer.from([2])]));
    this.sock?.write(ivtpHdr(34, 0));
    this.sock?.write(ivtpHdr(40, 0));
    // Полный захват через pause/resume (не [11]): после старта сессии кэш
    // тайлов BMC холоден — [11] выгружает чёрные статичные области
    // («съеденные» заголовки/меню). pause/resume перезапускает захват.
    this.refreshCapture();
  }

  async start() {
    if (this.cfg.transport === 'ws') {
      await this._connectWs();
      // HTML5-вьюер после открытия ничего не шлёт: ждёт [23] CONNECTION_ALLOWED
      // от BMC, затем шлёт GET_WEB_TOKEN + VALIDATE (см. _onPkt).
    } else {
      await this._connectTunnel();
      this._hello();
    }
  }

  // ---- WS-транспорт (HTML5 KVM, iRMC S4 fw 8.05F) --------------------------
  // videosocket.js: new WebSocket(ws_proto+ip+":9666/",["binary","base64"]),
  // binaryType=arraybuffer. Порт 9666 пускает анонимно (handshake без sid/
  // cookie); авторизация — KVM_TOKEN внутри IVTP VALIDATE_VIDEO_SESSION.
  async _connectWs() {
    const { host, wsPort = 9666, wsSecure = false } = this.cfg;
    const { WebSocket } = await import('ws');
    const scheme = wsSecure ? 'wss' : 'ws';
    const url = `${scheme}://${host}:${Number(wsPort)}/`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, ['binary', 'base64'], {
        rejectUnauthorized: false, minVersion: 'TLSv1',
        handshakeTimeout: 12000,
        origin: `${wsSecure ? 'https' : 'http'}://${host}`,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      this._ws = ws;
      // shim: этот.sock.write/destroy → ws.send/close (протокол не меняется)
      this.sock = {
        write: (b) => { try { this._wsmode === 'base64' ? ws.send(b.toString('base64')) : ws.send(b); } catch {} },
        destroy: () => { try { ws.close(); } catch {} },
      };
      const fail = (e) => {
        if (settled) return; settled = true;
        this.events.onError?.(String(e && e.message || e));
        this.events.onExit?.(); reject(e);
      };
      ws.on('open', () => {
        this._wsmode = ws.protocol === 'base64' ? 'base64' : 'binary';
        if (DEBUG) console.log('[ivtp-ws] open', url, 'proto=' + (ws.protocol || 'base64'));
        if (!settled) { settled = true; resolve(); }
      });
      ws.on('message', (data, isBinary) => {
        let buf;
        try { buf = isBinary ? Buffer.from(data) : Buffer.from(String(data), 'base64'); }
        catch { return; }
        this._onData(buf);
      });
      ws.on('close', () => { if (!this._closed) this.events.onExit?.(); });
      ws.on('error', (e) => { fail(e); });
    });
  }

  // Рукопожатие HTML5 (videosocket.js startRead, case CMD_CONNECTION_ALLOWED):
  //   [21 GET_WEB_TOKEN] hdr(21,0x23=35) + web_cookie (FTS-путь: пусто → 35 нулей)
  //   [18 VALIDATE_VIDEO_SESSION] 373б: flag(1)=0 + token CString→129
  //        + clientIP CString→65 + uname CString→129 + mac CString→49
  _helloWs() {
    const kvmtoken = String(this.cfg.kvmToken || this.cfg.kvmtoken || '');
    const clientIp = String(this.cfg.clientIp || '');
    const uname = String(this.cfg.kvmUser || 'Megatrends.com/administrator');
    const mac = String(this.cfg.kvmMac || 'AA-FF-77-DD-99-66');
    const webcookie = this.cfg.webcookie ? Buffer.from(String(this.cfg.webcookie), 'latin1') : null;
    // RECONNECT=1 (из /kvm_session_token): вьюер шлёт пакет type=0 (0x00) перед
    // GET_WEB_TOKEN — им клиент заявляет зарезервированную KVM-сессию. Без него
    // BMC валидирует канал, но не привязывает к нему видеопоток (кадров нет).
    if (Number(this.cfg.reconnect || 0)) this.sock.write(ivtpHdr(0x00, 0));
    // [21] GET_WEB_TOKEN: размер заголовка жёстко 0x23=35 (как у вьюера)
    const wc = Buffer.alloc(35, 0);
    if (webcookie) webcookie.subarray(0, 35).copy(wc);
    this.sock.write(Buffer.concat([ivtpHdr(IVTP.GET_WEB_TOKEN, 35), wc]));
    // [18] VALIDATE_VIDEO_SESSION (373б)
    const body = Buffer.alloc(373, 0);
    body[0] = 0; // tokenType = WEB
    body.write(kvmtoken, 1, 128, 'latin1');
    body.write(clientIp, 130, 64, 'latin1');
    body.write(uname, 195, 128, 'latin1');
    body.write(mac, 324, 48, 'latin1');
    this.sock.write(Buffer.concat([ivtpHdr(IVTP.VALIDATE_VIDEO_SESSION, 373), body]));
    this.state = 'hello';
  }

  _startKeepAlive() {
    if (this._kaTimer) return;
    this._kaTimer = setInterval(() => {
      try { this.sock?.write(ivtpHdr(IVTP.KEEP_ALIVE, 0)); } catch {}
    }, 3000);
  }

  _connectTunnel() {
    const { host, kvmPort, kvmSecure } = this.cfg;
    const port = Number(kvmPort || 80);
    return new Promise((resolve, reject) => {
      const onError = (e) => { this.events.onError?.(String(e.message || e)); this.events.onExit?.(); reject(e); };
      const sock = kvmSecure
        ? tls.connect({ host, port, rejectUnauthorized: false, minVersion: 'TLSv1' }, () => this._tunnel(sock, resolve, reject))
        : net.connect({ host, port }, () => this._tunnel(sock, resolve, reject));
      sock.on('error', onError);
      sock.on('close', () => { if (!this._closed) { this.events.onExit?.(); } });
      this.sock = sock;
      sock._handlers = onError;
    });
  }

  _tunnel(sock, resolve, reject) {
    const { host, webcookie } = this.cfg;
    // Цель CONNECT — websecureport (у JViewer secWebPort из JNLP, у 042 = 443),
    // САМ сокет — на web-порт (80). Проверено на живом S4: цель :80 туннель
    // даёт, но поток молчит; цель :443 — полноценная сессия.
    const target = Number(this.cfg.webSecurePort || 443);
    const req = `CONNECT ${host}:${target} HTTP/1.1\n cookie ${webcookie}\r\n\r\n`;
    sock.write(req);
    sock.write(`JVIEWER VIDEO cookie ${webcookie}\r\n\r\n`);
    // ждём HTTP-ответ туннеля: BMC отвечает «HTTP/1.1 200 OK\r\n» и сразу
    // начинает бинарный поток (пакет 23 и т.д.) — двойного CRLF может не быть.
    let acc = Buffer.alloc(0);
    const onData = (c) => {
      acc = Buffer.concat([acc, c]);
      const s = acc.toString('latin1');
      const firstLine = s.split(/\r?\n/)[0] || '';
      if (/^HTTP\/1\.[01]\s+200/.test(firstLine)) {
        const idx = acc.indexOf('\n');
        const rest = idx >= 0 ? acc.slice(idx + 1) : Buffer.alloc(0);
        // отрезать возможный хвост CRLF перед бинарным потоком
        let skip = 0;
        while (rest[skip] === 13 || rest[skip] === 10) skip++;
        const bin = rest.subarray ? rest.subarray(skip) : rest.slice(skip);
        sock.removeListener('data', onData);
        if (bin.length) this._onData(bin);
        sock.on('data', (c2) => this._onData(c2));
        resolve();
      } else if (acc.length > 4096) {
        sock.removeListener('data', onData);
        reject(new Error('туннель: нет HTTP-ответа'));
      }
    };
    sock.on('data', onData);
  }

  // ---- рукопожатие ---------------------------------------------------------
  _hello() {
    const { webcookie, kvmtoken, username } = this.cfg;
    // [21] webcookie
    const wc = Buffer.from(String(webcookie || ''), 'latin1');
    this.sock.write(Buffer.concat([ivtpHdr(IVTP.GET_WEB_TOKEN, wc.length), wc]));
    // [18] validate: JViewer (OnsendWebsessionToken, JViewerApp.java:1739):
    // [0]=0 tokenType, token@1..129(129б), ownIP@130..194(65б), user@195..323(129б), MAC@324..372(49б, aa-bb-..-cc)
    // BMC по ownIP отличает реальных клиентов от внутренних (127.0.0.1 = web-preview, видео не шлёт).
    const body = Buffer.alloc(381 - 8, 0);
    let p = 0;
    body[p++] = 0; // WEB_SESSION_TOKEN
    p += body.write(String(kvmtoken || ''), p, 129, 'latin1');
    p = 130;
    // own IP: реальный адрес интерфейса (как socket.getLocalAddress() в JViewer;
    // 127.0.0.1 BMC считает внутренним preview-клиентом и видео не шлёт)
    let ownIp = '';
    let mac = '';
    for (const lists of Object.values(os.networkInterfaces())) {
      for (const it of lists) {
        if (it.family !== 'IPv4' || it.internal) continue;
        ownIp = it.address;
        mac = (it.mac || '').toLowerCase().replace(/:/g, '-');
        break;
      }
    }
    if (ownIp) p += body.write(ownIp, p, 64, 'latin1');
    p = 130 + 65;
    p += body.write(String(username || ''), p, 128, 'latin1');
    if (mac) body.write(mac, 324, 48, 'latin1');
    this.sock.write(Buffer.concat([ivtpHdr(IVTP.VALIDATE_VIDEO_SESSION, 381 - 8), body]));
    // [6] resume
    this.sock.write(ivtpHdr(IVTP.RESUME, 0));
    this.state = 'hello';
  }

  // ---- приём ----------------------------------------------------------------
  _onData(c) {
    this.rx = Buffer.concat([this.rx, c]);
    try { this._pump(); }
    catch (e) { this.events.onError?.(String(e.message || e)); }
  }

  _pump() {
    while (true) {
      if (this.rx.length < 8) return;
      const h = ivtpParse(this.rx.subarray(0, 8));
      if (h.size < 0 || h.size > 16 * 1024 * 1024) throw new Error('плохой IVTP-пакет type=' + h.type + ' size=' + h.size);
      if (this.rx.length < 8 + h.size) return;
      const body = this.rx.subarray(8, 8 + h.size);
      this.rx = this.rx.subarray(8 + h.size);
      this._onPkt(h, body);
    }
  }

  _onPkt(h, body) {
    if (DEBUG) console.log('[ivtp] rx type=0x' + h.type.toString(16) + ' size=' + h.size + ' status=' + h.status);
    switch (h.type) {
      case IVTP.VIDEO_FRAGMENT: this._onFragment(body); break;
      case IVTP.CONNECTION_ALLOWED:
        // HTML5/WS: BMC открыл канал (анонимный handshake принят) — теперь
        // можно авторизоваться токеном. В Java-пути (CONNECT-туннель) этот
        // пакет не встречается; шлём рукопожатие только в WS-режиме.
        if (this._ws && this.state === 'tunnel') this._helloWs();
        break;
      case IVTP.VALIDATE_VIDEO_SESSION_RESPONSE:
        if (h.status === 0 || h.status === 1) {
          this.state = 'live';
          this.events.onStatus?.('session:valid');
          if (this._ws) this._startKeepAlive();
          // JViewer-последовательность после валидации (OnValidVideoSession):
          // [51] lockscreen=2, [34] power, [40] macro, [11] полный экран.
          // ОБЯЗАТЕЛЬНА И В WS-РЕЖИМЕ: без [51]/[34]/[40] видеодвижок SP-X
          // после mc reset/призраков не стартует — вечный blank (BUG-009,
          // проверено репликой: кадры появляются через ~3 с после неё).
          // ВНИМАНИЕ: [28] SET_MOUSE_MODE и [55] SET_KBD_LANG с payload 0
          // BMC воспринимает как ошибку и рвёт TCP через ~1.5с — не слать!
          this._kickVideo();
        } else {
          this.events.onError?.('S4: валидация сессии отклонена (status=' + h.status + ')');
          this.close();
        }
        break;
      case IVTP.GET_ACTIVE_CLIENTS:
        // HTML5-вьюер на [23] НЕ отвечает (только парсит список клиентов;
        // сессию держит KEEP_ALIVE каждые 3с). Любой наш отклик-запрос
        // ([11] или RESUME) провоцирует BMC выгрузить холодный кэш тайлов
        // — мигание статики. В WS-режиме не отвечаем; в туннельном (S2-era
        // S4-TEST) оставляем прежний [11]-отклик.
        if (!this._ws) this.sock?.write(ivtpHdr(IVTP.GET_FULL_SCREEN, 0));
        // >1 клиента = на BMC есть держатель (призрак) — заявляемся на мастер.
        if (this._ws && body.length >= 260) this._claimMaster('active-clients=' + Math.round(body.length / 130));
        break;
      case IVTP.GET_USB_MOUSE_MODE: {
        // [10] режим мыши от BMC (payload[0]): 1=RELATIVE, 2=ABSOLUTE, 3=OTHER.
        const m = body.length ? body[0] : 0;
        if (m !== this._mouseMode) {
          this._mouseMode = m;
          this._relPos = null; this._otherLast = null; // синхронизируем позицию при первом же движении
          this.events.onStatus?.('mouse:' + (m === 1 ? 'rel' : m === 2 ? 'abs' : 'other-' + m));
        }
        break;
      }
      case IVTP.GET_KEYBD_LED:
        // [20] KBD_LED_RECVD: HTML5-вьюер отвечает RESUME [6] — BMC после этого
        // начинает слать видеопоток. В Java-пути не требуется (там [51]/[11]).
        if (this._ws) this.sock?.write(ivtpHdr(IVTP.RESUME, 0));
        break;
      case 32: { // 0x20 KVM_SHARING
        // status = priv | (req<<8): priv 1=REQ_MASTER(спрос у нас, мы мастер),
        // 2=WAIT_SLAVE(мы слайв, holder есть), 3=REQ_TIMEOUT_TO_MASTER,
        // 4=RESPONSE_TO_SLAVE(ответ на нашу заявку), 6=SWITCH_MASTER(отдали).
        const priv = h.status & 0xff;
        const req = h.status >> 8;
        let who = '';
        if (body.length >= 129) {
          const u = body.subarray(0, 64).toString('latin1').replace(/\0.*$/, '').trim();
          const ip = body.subarray(64, 129).toString('latin1').replace(/\0.*$/, '').trim();
          who = ` holder=${u}@${ip}`;
        }
        this.events.onStatus?.(`kvm-sharing: status=${h.status}${who}`);
        if (this._ws) {
          if (priv === 2 || (priv === 0 && body.length >= 130)) this._claimMaster('wait-slave/holder');
          else if (priv === 1 && body.length >= 130) {
            // нас спрашивают (мы мастер) — авто-разрешаем полный доступ,
            // как кнопка «Give full access» у нативного вьюера.
            this.sock?.write(Buffer.concat([ivtpHdr(32, body.length, 1 | (0 << 8)), body]));
            this.sock?.write(Buffer.concat([ivtpHdr(50, body.length, 1 | (0 << 8)), body]));
          } else if (priv === 4 || priv === 3) {
            this._promoted = true; // ответ на заявку / таймаут holder'а — мы мастер
            this._kickVideo();
          } else if (priv === 6) this._claimMaster('switched-away');
        }
        break;
      }
      case 50: { // 0x32 SET_NEXT_MASTER
        const priv = h.status & 0xff;
        this.events.onStatus?.(`kvm-sharing(next-master): status=${h.status}`);
        if (this._ws) {
          if (priv === 6 || priv === 4 || priv === 3) {
            // полный доступ признан — заводим видеопоток (BUG-009).
            this._promoted = true;
            this._kickVideo();
          } else if (priv === 2) this._claimMaster('wait-slave');
        }
        break;
      }
      case IVTP.CONF_SERVICE_STATUS: break;   // [37] какие виртуальные носители есть
      case IVTP.MEDIA_LICENSE_STATUS: break;  // [53] статус лицензии медиа
      case IVTP.MOUSE_MEDIA_INFO: break;      // [38] кол-ва инстансов
      case IVTP.SET_KBD_LANG: break;           // [55]-ответ
      case IVTP.XCURSOR: this._onHWCursor(body); break;      // [4098] форма курсора
      case IVTP.CURSOR_POS: this._onCursorPos(body); break;  // [4099] позиция
      case IVTP.TEXT_PALETTE: {
        // [4097] палитра 256×4 (R,G,B,X) — из natивного вьюера (videosocket
        // case IVTP_COLOR_PALETTE → worker 'palette'). Применяем и просим
        // BMC прислать кадр заново, чтобы текст перекрасился.
        if (body.length >= 1024) {
          for (let i = 0; i < 256; i++) {
            const o = i * 4;
            this._pal[i] = ((body[o] & 0xff) << 16) | ((body[o + 1] & 0xff) << 8) | (body[o + 2] & 0xff);
          }
        } else if (body.length >= 768) {
          for (let i = 0; i < 256 && i * 3 + 2 < body.length; i++) {
            const o = i * 3;
            this._pal[i] = ((body[o] & 0xff) << 16) | ((body[o + 1] & 0xff) << 8) | (body[o + 2] & 0xff);
          }
        }
        if (DEBUG) console.log('[ivtp] palette ' + body.length + 'b: ' + body.subarray(0, 32).toString('hex'));
        if (this._textState) this._renderText(); // перекрасить текущий экран
        break;
      }
      case IVTP.TEXT_ATTR:
        // [4096] атрибуты текстового режима (16б) — состав неизвестен
        // (нативный worker молча ест); сохраняем для диагностики.
        if (DEBUG) console.log('[ivtp] text-attr ' + body.length + 'b: ' + body.toString('hex'));
        break;
      case IVTP.BLANK_SCREEN: {
        // BMC: «нет сигнала с хоста» (JViewer рисует nosignal.jpg). Даём
        // фреймбуфер-заглушку, чтобы клиент видел серый экран (а не 0x0),
        // и статус blank (фронт подписывает «Нет сигнала»). Повторные [9]
        // не дублируем (переход false->true только).
        if (!this._blank) {
          this._blank = true;
          this.fb.pix = new Uint32Array(1024 * 768);
          this.fb.width = 1024; this.fb.height = 768;
          this._curSaved = null;
          this.fb.pix.fill(0xff3a3a3a); // тёмно-серый «нет сигнала»
          this.events.onStatus?.('blank:no-signal');
          this.events.onFrame?.(this.fb, null);
        }
        // blank при живом хосте = нас держат слайвом (призрак-holder) —
        // заявляемся на мастер (BUG-009; троттлинг внутри).
        this._claimMaster('blank');
        break;
      }
      case IVTP.STOP_IMMEDIATE:
        this.events.onStatus?.('отключено сервером (type=' + h.type + ' status=' + h.status + ')');
        this.close();
        break;      case IVTP.KVM_DISCONNECT:
        this.events.onStatus?.('KVM-канал закрыт сервером');
        this.close();
        break;
      default: break; // прочее — игнорируем
    }
  }

  // ---- аппаратный курсор (SOC) -----------------------------------------------
  // [4099] CursorPos (8×i32): enable, startAddr, endAddr, posX, posY.
  // Позиция приходит отдельно от формы; при enable=0 курсор скрыт.
  _onCursorPos(body) {
    if (body.length < 20) return;
    const enable = body.readInt32LE(0);
    const x = body.readInt32LE(12);
    const y = body.readInt32LE(16);
    this._cursor.pos = enable ? { x, y } : null;
    this._cursor.dirty = true;
    // OTHER-режим: позиция курсора — единственный источник движения
    // курсора для браузера; рисуем оверлей и шлём его rect.
    this._refreshCursorPush();
  }

  // [4098] HardwareCursor (до 3125б, Read_data): mode(1) pos_x(2) pos_y(2)
  // палитра 16×RGB(48) + карта 64 строки × (2 или 6) плана u64 (по mode).
  // Aligncursor (mode 2 = XGA): бит (map0,map1): 00→палитра[0], 10→палитра[1],
  // 11→XOR фона; колонки идут СПРАВА налево (n6 от 63 вниз).
  _onHWCursor(body) {
    if (body.length < 7) return;
    const b = body;
    const mode = b[0];
    const px = b.readInt16LE(1), py = b.readInt16LE(3);
    const pal = [];
    let o = 5;
    for (let i = 0; i < 16 && o + 2 < b.length; i++) {
      pal.push({ r: b[o], g: b[o + 1], bl: b[o + 2] });
      o += 3;
    }
    o = 5 + 48;
    const planes = mode === 4 ? 6 : 2;
    const rows = 64;
    const need = rows * planes * 8;
    if (b.length < o + need) { this._cursor.map = null; return; } // урезанный — игнор
    const map = [];
    for (let i = 0; i < rows; i++) {
      const row = [];
      for (let p = 0; p < planes; p++) row.push(Number(b.readBigUInt64LE(o + (i * planes + p) * 8)));
      map.push(row);
    }
    this._cursor = { mode, pal, map, pos: { x: px, y: py }, dirty: true };
    this._refreshCursorPush();
  }

  // Композитинг курсора в fb: OTHER-режим (3) — единственный способ увидеть
  // курсор гостя (его HID-дельт не существует). Пиксели под курсором
  // сохраняются (_curSaved) и восстанавливаются при каждом перерисовывании,
  // поэтому оверлей не «мажется». Вызывается: после каждого видео-кадра,
  // при смене позиции/формы курсора, перед чтением fb снапшотом.
  _eraseCursor() {
    const sv = this._curSaved; if (!sv) return;
    this.fb.pix.set(sv.buf, sv.off);
    this._curSaved = null;
  }
  _applyCursor() {
    const c = this._cursor;
    if (!c || !c.map || !c.pos || !this.fb.pix || !this.fb.width) return;
    // Оверлей уместен ТОЛЬКО в OTHER(3): там позиция гостевого курсора
    // существует лишь в пакетах BMC. В REL/ABS гость сам рисует софтовый
    // курсор в кадре, а BMC-оверлей (с маской, позитивно-чёрной в XGA
    // mode=2) превращается в чёрный квадрат 64×64 поверх шрифта/меню.
    if (this._mouseMode !== 3) return;
    const { x: cx, y: cy } = c.pos;
    const fw = this.fb.width, fh = this.fb.height;
    const px = this.fb.pix;
    const x0 = Math.max(0, cx), y0 = Math.max(0, cy);
    const x1 = Math.min(fw, cx + 64), y1 = Math.min(fh, cy + 64);
    if (x1 <= x0 || y1 <= y0) return;
    const off = y0 * fw + x0;
    const buf = new Uint32Array((y1 - y0) * fw);
    for (let y = y0; y < y1; y++) buf.set(px.subarray(y * fw + x0, y * fw + x1), (y - y0) * fw);
    this._curSaved = { off, buf, w: x1 - x0, h: y1 - y0, x: x0, y: y0 };
    for (let i = 0; i < 64; i++) {
      const y = cy + i;
      if (y < y0 || y >= y1) continue;
      for (let n6 = 63, n = 0; n < 64; n6--, n++) {
        const x = cx + n6;
        if (x < x0 || x >= x1) continue;
        const l = BigInt(c.map[i][0]);   // map0
        const l5 = BigInt(c.map[i][1]);  // map1
        const b0 = (l >> BigInt(n6)) & 1n;
        const b1 = (l5 >> BigInt(n6)) & 1n;
        const idx = y * fw + x;
        const cur = px[idx];
        let v = null;
        if (c.mode === 4) {
          // 16-цветный: colorIdx из 4 планов (каждые 4 бита), планы 4/5 — маски
          const l4 = BigInt(c.map[i][4]), l5m = BigInt(c.map[i][5]);
          const m0 = (l4 >> BigInt(n6)) & 1n, m1 = (l5m >> BigInt(n6)) & 1n;
          if (m0 === 0n && m1 === 0n) {
            const n3 = Math.floor(n / 16); // 4 плана по 16 бит-полос — упрощённо
            const shift = BigInt(n % 16) * 4n;
            const ci = Number((BigInt(c.map[i][n3]) >> shift) & 0xfn);
            const p = c.pal[ci] || { r: 255, g: 255, bl: 255 };
            v = (p.r << 16) | (p.g << 8) | p.bl;
          } else if (m0 === 1n && m1 === 0n) v = cur ^ 0xffffff;
        } else {
          // XGA (mode 2): 00→pal[0], 10→pal[1], 11→XOR
          if (b1 === 0n && b0 === 0n) { const p = c.pal[0]; v = p ? (p.r << 16) | (p.g << 8) | p.bl : cur; }
          else if (b1 === 1n && b0 === 1n) v = cur ^ 0xffffff;
          else if (b1 === 0n && b0 === 1n) { const p = c.pal[1]; v = p ? (p.r << 16) | (p.g << 8) | p.bl : cur; }
        }
        if (v !== null) px[idx] = v >>> 0;
      }
    }
    c.dirty = false;
  }
  // Позиция/форма изменились: стереть старый оверлей, нарисовать новый,
  // отправить в браузер объединённый rect (64×64 на старую+новую позицию).
  _refreshCursorPush() {
    const prev = this._curSaved;
    this._eraseCursor();
    this._applyCursor();
    if (!this._curSaved && !prev) return;
    const rects = [];
    const add = (s) => { if (s) rects.push({ x: s.x, y: s.y, w: s.w, h: s.h }); };
    add(prev); add(this._curSaved);
    this.events.onFrame?.(this.fb, rects);
  }

  // [25]: body = fragNum(2 LE) + payload. Первый фрагмент: fragNum&0x7fff==0;
  // финальный: fragNum&0x8000. Пропущенное начало (без 0-фрагмента) —
  // дропаем до следующего полного кадра.
  _onFragment(body) {
    if (this._ws) return this._onFragmentWs(body);
    if (body.length < 2) return;
    const fragNum = body.readInt16LE(0);
    const payload = body.subarray(2);
    const isFirst = (fragNum & 0x7fff) === 0;
    const isLast = (fragNum & 0x8000) !== 0;
    if (isFirst) this._frameBuf = Buffer.alloc(0);
    else if (this._frameBuf.length === 0) return; // середина без начала — мусор
    this._frameBuf = Buffer.concat([this._frameBuf, payload]);
    if (isLast) this._onFrame(this._frameBuf);
  }

  // HTML5/WS-сборка кадра (videosocket.js CMD_VIDEO_PACKETS): BMC НЕ выставляет
  // бит 0x8000 на последнем фрагменте — кадр завершается по размеру:
  //   первый пакет кадра = fragNum(2) + SOCFrameHdr(34) + часть пикселей;
  //   следующие = fragNum(2) + пиксели. Готов, когда сумма пикселей == hdr.frameSize.
  _onFragmentWs(body) {
    if (body.length < 2) return;
    const payload = body.subarray(2);
    if (this._prevComplete) {
      if (payload.length < 34) return;
      this._hdrBuf = Buffer.from(payload.subarray(0, 34));
      this._frameBuf = Buffer.from(payload.subarray(34));
      this._prevComplete = false;
    } else {
      this._frameBuf = Buffer.concat([this._frameBuf, payload]);
    }
    const f = this._frameHdr(this._hdrBuf);
    if (f.frameSize > 0 && this._frameBuf.length >= f.frameSize) {
      this._prevComplete = true;
      this._onFrame(Buffer.concat([this._hdrBuf, this._frameBuf.subarray(0, f.frameSize)]));
    }
  }

  _onFrame(raw) {
    if (raw.length < 34) return;
    const f = this._frameHdr(raw);
    const ftype = this._frameType(f);
    if (DEBUG) console.log(`[ivtp] FRAME comp=${f.compressionType} flags=0x${(f.flags >>> 0).toString(16)} bytesPP=${f.bytesPP} frameSize=${f.frameSize} ${f.resX}x${f.resY} type=${ftype} raw=${raw.length}`);
    // Текстовые кадры: resX — колонки (80/132), поэтому проходят мимо
    // графики-охранки ниже (иначе «серый экран»: кадры дропались, рисовался
    // only blank-stub / мусор bytesPP=1).
    if (FT_TEXT.includes(ftype)) return this._onTextFrame(raw, f, ftype);
    // Мусорные/неполные кадры отбрасываем (как JViewer.onResolutionChange)
    if (f.resX < 300 || f.resX > 1920 || f.resY < 200 || f.resY > 1200) return;
    if (this._blank) {
      this._blank = false; // пошло реальное видео — заглушка не нужна
      this.events.onStatus?.('blank:off');
    }
    if (!this._resConfirm(f.resX, f.resY)) return;
    const resized = this.fb.resize(f.resX, f.resY);
    if (resized) {
      this.events.onStatus?.(`vesa:${f.resX}x${f.resY}@${f.bytesPP * 8}`);
      this._curSaved = null;
    }
    // курсор — аппаратный оверлей поверх кадра: стереть до записи пикселей,
    // наложить после (иначе тянется шлейфом по не перекрытым тайлам)
    this._eraseCursor();
    // PIII-путь (comp 8/10): тайлы + планарные пиксели (VESA32FrameHndlr
    // .handleTileData_PIII). Иной формат — старые план-обработчики ниже.
    if (f.compressionType === 8 || f.compressionType === 10) {
      const rects = this._blitPIII(raw, f);
      this._applyCursor();
      // после resize отдаём полный кадр: тайлы покрывают не всё, остальное
      // в fb — старое/чёрное, браузер обязан получить всю картину
      this.events.onFrame?.(this.fb, resized ? null : rects);
      return;
    }
    let pixels;
    switch (f.compressionType) {
      case 0: case 10: pixels = raw.subarray(34); break;
      case 6: {
        const bpp = f.bytesPP;
        const dst = Buffer.alloc(Math.max(f.resX * f.resY * (bpp === 4 ? 4 : 2) + 34, raw.length * 4));
        const n = bpp === 4
          ? drle24(raw, 34, 34 + f.frameSize, dst)
          : drle16(raw, 34, 34 + f.frameSize, dst);
        pixels = dst.subarray(0, Math.min(n, dst.length));
        break;
      }
      default: pixels = raw.subarray(34); break; // QLZW и пр. — сырьё, пока без
    }
    this._blit(f, pixels);
    this._applyCursor();
    this.events.onFrame?.(this.fb, null);
  }

  _frameHdr(raw) {
    // SOCFrameHdr (34 б LE): flags(4) compression(1) frameSize(4) resX(2)
    // resY(2) width(2) height(2) syncLoss(1) modeChange(1) tileCol(1)
    // tileRow(1) textOffset(1) bytesPP(1)[22] videoFlags(1) charH(1)
    // left(1) right(1) top(1) bottom(1) textFlags(1) act_bpp(1) ...
    return {
      flags: raw.readInt32LE(0),
      compressionType: raw[4],
      frameSize: raw.readInt32LE(5),
      resX: raw.readInt16LE(9),
      resY: raw.readInt16LE(11),
      width: raw.readInt16LE(13),
      height: raw.readInt16LE(15),
      textOffset: raw[21],
      bytesPP: raw[22],
      videoFlags: raw[23],
      charHeight: raw[24],
      textFlags: raw[29],
    };
  }

  // Дебаунс смены разрешения: одиночный «лысый» кадр с другим resX/resY
  // (glitch захвата) не должен сбрасывать fb в чёрное. Новое разрешение
  // применяем только подтверждённым ДВУМЯ кадрами подряд; при первой встрече
  // сразу запрашиваем полный кадр (JViewer: OnVideoRefreshRedirection),
  // чтобы подтвердившийся кадр пришёл полным. true = применять кадр.
  _resConfirm(w, h) {
    if (!this.fb.width || (w === this.fb.width && h === this.fb.height)) { this._pendRes = null; return true; }
    if (this._pendRes && this._pendRes.w === w && this._pendRes.h === h) { this._pendRes = null; return true; }
    this._pendRes = { w, h };
    this.refreshCapture(); // смена режима = JViewer OnVideoRefreshRedirection
    return false;
  }

  // SOCFrameHdr.getFrameType() — точно по Java: videoFlags BIT0=graphics,
  // BIT1=text; textFlags BIT2/3/4 выбирают ASCII_ONLY/ASCII_ATTR/_FONT.
  _frameType(f) {
    const vf = f.videoFlags, tf = f.textFlags;
    if (vf & 1) {
      if ((vf & 8) === 8) return 8;
      if (f.bytesPP === 1) return 5;
      if (f.bytesPP === 2) return 6;
      if (f.bytesPP === 4) return 7;
      if (f.bytesPP === 5) return 3;
      if (f.bytesPP === 3) return 9;
      return -1;
    } else if (vf & 2) {
      if (tf & 4) {
        if (tf & 8) return (tf & 16) ? 2 : 1;
        return 0;
      }
      return -1;
    }
    if (vf & 8) return 4;
    if (vf & 16) return 3;
    return -1;
  }

  // ---- текстовый режим (ASCII/ASCII_ATTR/ASCII_ATTR_FONT) ------------------
  // Точный порт AsciiAttr(Font)FrameHndlr.UpdateCursor + FontTable.getFont:
  // resX — КОЛОНКИ (×8 = пиксели); charHeight — высота глифа (8/16);
  // ASCII_ATTR_FONT: cells [ascii,attr]×tw*th с 34, затем шрифт 65536б;
  // ASCII_ATTR: только cells (шрифт — из прошлого кадра);
  // ASCII_ONLY: по 1 байту ascii на клетку, атрибуты из таблицы 0x1000
  //   (у нас её нет — дефолт 0x07 белый/чёрный);
  // глиф: idx = ascii&0x7F (+128 если ascii&0x80) + (attr&8)?(textOffset-1)*256;
  //   32б на глиф, по байту на строку, MSB = левый пиксел;
  //   fg = pal[attr&15], bg = pal[attr>>4].
  _onTextFrame(raw, f, ftype) {
    const resX = f.resX * 8;
    const charH = (f.charHeight >= 1 && f.charHeight <= 32) ? f.charHeight : 16;
    const tw = resX / 8, th = Math.floor(f.resY / charH);
    if (tw < 1 || tw > 400 || th < 1 || th > 300 || !resX || !f.resY) return;
    if (this._blank) { this._blank = false; this.events.onStatus?.('blank:off'); }
    if (!this._resConfirm(resX, f.resY)) return;
    if (this.fb.resize(resX, f.resY)) { this.events.onStatus?.(`text:${tw}x${th}`); this._curSaved = null; }
    // курсор — поверх кадра: стереть старый оверлей до записи новых пикселей
    this._eraseCursor();
    const cellsLen = tw * th * 2;
    if (ftype === 2) {
      const start = 34 + cellsLen;
      if (34 + f.frameSize - start >= 65536) {
        this._font.set(raw.subarray(start, start + 65536));
        this._fontH = charH;
      }
    } else if (ftype === 0 && 34 + tw * th > 34 + f.frameSize) return;
    if (34 + (ftype === 0 ? tw * th : cellsLen) > raw.length) return;
    this._textState = { raw, f, type: ftype, tw, th, charH, resX };
    this._renderText();
    this._applyCursor();
    this.events.onFrame?.(this.fb, null);
  }

  _renderText() {
    const t = this._textState; if (!t) return;
    const { raw, f, type, tw, th, charH, resX } = t;
    const px = this.fb.pix, pal = this._pal, font = this._font;
    const toff = f.textOffset;
    for (let i = 0; i < th; i++) {
      for (let j = 0; j < tw; j++) {
        let ascii, attr;
        if (type === 0) { ascii = raw[34 + i * tw + j]; attr = 0x07; }
        else { const o = 34 + (i * tw + j) * 2; ascii = raw[o]; attr = raw[o + 1]; }
        let gi = (ascii & 0x80) ? 128 + (ascii & 0x7F) : ascii;
        if (attr & 8) gi += (toff - 1) * 256;
        const gbase = gi * 32;
        const fg = pal[attr & 15], bg = pal[attr >> 4];
        for (let k = 0; k < charH; k++) {
          const bits = (gbase + k < font.length) ? font[gbase + k] : 0;
          let o = (i * charH + k) * resX + j * 8;
          px[o] = (bits & 0x80) ? fg : bg; px[o + 1] = (bits & 0x40) ? fg : bg;
          px[o + 2] = (bits & 0x20) ? fg : bg; px[o + 3] = (bits & 0x10) ? fg : bg;
          px[o + 4] = (bits & 0x08) ? fg : bg; px[o + 5] = (bits & 0x04) ? fg : bg;
          px[o + 6] = (bits & 0x02) ? fg : bg; px[o + 7] = (bits & 0x01) ? fg : bg;
        }
      }
    }
  }

  // Планарный 32bpp PIII-кадр (comp 8/10): точный порт
  // VESA32FrameHndlr.handleTileData_PIII. После тайл-заголовка кадр лежит
  // bytesPP-планами: план0=B, план1=G, план2=R, план3=A (по n8 байт),
  // порядок пикселей — по тайлам 32×32 (col,row из заголовка).
  _blitPIII(raw, f) {
    const { resX, bytesPP } = f;
    if (bytesPP !== 4) { // 16bpp-планарность другая (2 плана u16) — пока raw
      this._blit(f, raw.subarray(34));
      return null; // full-screen blit
    }
    if (raw.length < 36) return [];
    const tileCnt = raw.readUInt16LE(34);
    const hdrLen = 2 + tileCnt * 2;                // TILE_CNT+TILE_HDR*cnt
    const pad = (hdrLen % 4) > 0 ? 4 - (hdrLen % 4) : 0;
    const base = 34 + hdrLen + pad;                // старт RLE-потока
    const rleEnd = Math.min(34 + f.frameSize, raw.length);
    // RLE -> декомпрессированный буфер (dst с 0; в Java буфер — весь кадр,
    // но пиксели рендерер читает с base, что эквивалентно)
    const npx = tileCnt * 32 * 32 * bytesPP;       // план-сегмент = tileCnt*1024
    const dst = Buffer.alloc(Math.max(npx, rleEnd - base));
    const n = drleBytes(raw, base, rleEnd, dst);
    if (n < tileCnt * 32 * 32 * bytesPP) {          // неполный кадр — дроп
      this.refreshCapture();                        // как JViewer при исключении декодера
      return [];
    }
    // план-сегменты (как n9..n12 в Java: base, +n8, +2*n8, +3*n8)
    const n8 = tileCnt * 32 * 32;                  // размер одного плана
    const pB = 0, pG = n8, pR = 2 * n8, pA = 3 * n8;
    const px = this.fb.pix;
    const fw = this.fb.width, fh = this.fb.height;
    // Список тайлов = готовый dirty-регион кадра: отдаём его в RFB-мост
    // вместо полного экрана (VPN-канал: 32×32-тайл ≈ 4 КБ против 3 МБ).
    const rects = [];
    if (DEBUG) {
      const cols = Math.ceil(fw / 32), rows = Math.ceil(fh / 32);
      const have = new Set();
      for (let t = 0; t < tileCnt; t++) have.add(raw[36 + t * 2] + ':' + raw[37 + t * 2]);
      const miss = [];
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (!have.has(r + ':' + c)) miss.push(r + ',' + c);
      let br = 0;
      for (let y = 0; y < 40; y++) for (let x = 0; x < 300; x += 2) if ((this.fb.pix[y * fw + x] & 0xffffff) > 0x404040) br++;
      console.log(`[ivtp] PIII tiles=${tileCnt}/${rows * cols} miss=${miss.length} hdr_bright=${br}`);
    }
    for (let t = 0; t < tileCnt; t++) {
      const row = raw[36 + t * 2], col = raw[37 + t * 2]; // TileXY_PIII(row,col)
      const tx = col * 32, ty = row * 32;
      if (tx < fw && ty < fh) rects.push({ x: tx, y: ty, w: Math.min(32, fw - tx), h: Math.min(32, fh - ty) });
      for (let j = 0; j < 32; j++) {
        const y = ty + j;
        if (y >= resX * 0 + fh) break;             // за нижним краем
        for (let k = 0; k < 32; k++) {
          const x = tx + k;
          if (x >= fw) break;
          const pi = t * 1024 + j * 32 + k;        // индекс в плане
          const b = dst[pB + pi], g = dst[pG + pi], r = dst[pR + pi];
          px[y * fw + x] = (r << 16) | (g << 8) | b;
        }
      }
    }
    return rects;
  }

  _blit(f, pixels) {
    const { resX, resY, bytesPP } = f;
    const w = Math.min(resX, this.fb.width), h = Math.min(resY, this.fb.height);
    if (w <= 0 || h <= 0) return;
    const px = this.fb.pix;
    // Инвариант проекта (как у S2 IrmcFramebuffer): pix = 0x00RRGGBB.
    // На LE-хосте это байты B,G,R,0 — ровно то, что ждёт fast-path vnc.js
    // (noVNC blitImage) и png.encodePng. Прежний 0xFFBBGGRR давал перепутанные
    // R/B в RFB и ломал /api/snapshot.
    if (bytesPP === 4 || bytesPP === 3) {
      const off = bytesPP === 3 ? 1 : 0; // 4bpp: BGRA-порядок; 3bpp: RGB
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * resX + x);
          const j = i * (bytesPP === 3 ? 3 : 4) + off;
          const b = pixels[j] | 0, g = pixels[j + 1] | 0, r = pixels[j + 2] | 0;
          px[y * w + x] = (r << 16) | (g << 8) | b;
        }
      }
    } else if (bytesPP === 2) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = pixels.readUInt16LE((y * resX + x) * 2);
          const r = (v & 0xf800) >>> 8, g = (v & 0x07e0) >>> 3, b = (v & 0x1f) << 3;
          px[y * w + x] = (r << 16) | (g << 8) | b;
        }
      }
    } else if (bytesPP === 1) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = pixels[y * resX + x] | 0;
          px[y * w + x] = (v << 16) | (v << 8) | v;
        }
      }
    }
  }

  // ---- ввод (IUSB-HID) ------------------------------------------------------
  // Клавиатура: держим набор нажатых HID-кодов; каждый keyEvent пересобирает
  // стандартный USB-отчёт [mods,0,k1..k6] и шлёт [1,41].
  // Модификаторы по HID: LCtrl 0xE0 LShift 0xE1 LAlt 0xE2 LGui 0xE3,
  // RCtrl 0xE4 RShift 0xE5 RAlt 0xE6 RGui 0xE7.
  keyEvent(hid, down) {
    if (hid >= 0xe0 && hid <= 0xe7) {
      if (down) this._mods |= (1 << (hid - 0xe0));
      else this._mods &= ~(1 << (hid - 0xe0));
    } else {
      if (down) this._keys.add(hid);
      else this._keys.delete(hid);
    }
    // Формат S4 (USBKeyProcessorEnglish.USBKeyboardRepPkt, 8б):
    // [0]=modifiers, [1]=autoKeyBreak (по умолч. 0), [2..7]=до 6 HID-кодов.
    // Нажатие = код в слоте [2], отпускание = код убран (слот обнуляется).
    // НЕ выставлять [1]=1 — это не pressFlag, а флаг автоклавиши (обычно 0).
    const rep = Buffer.alloc(8);
    rep[0] = this._mods & 0xff;
    rep[1] = 0;
    let i = 2;
    for (const k of this._keys) { if (i > 7) break; rep[i++] = k; }
    this.sendKeyReport(rep);
  }
  // Мышь: абсолютная позиция (0..screenW/H), кнопки bit0 L / bit1 R / bit2 M,
  // wheel: -1/+1. Кэш — отсылаем только при изменении (как JViewer).
  mouseAbs(x, y) { this._mx = x; this._my = y; this._mouseFlush(); }
  mouseButtons(x, y, mask, wheel = 0) {
    this._mx = x; this._my = y;
    const w = wheel < 0 ? 0xff : wheel > 0 ? 1 : 0;
    if (mask === this._mbtn && w === 0) { this._mouseFlush(); return; }
    this._mbtn = mask; this._mwheel = w;
    this._mouseFlush();
  }
  _mouseFlush() {
    const f = this.fb;
    const w = f.width || 1024, h = f.height || 768;
    if (this._mouseMode === 1) return this._mouseRelFlush(w, h);
    // OTHER(3) — ТОЖЕ ABS: HID-дескриптор гаджетаdeclaring и ABS, и REL,
    // поэтому evdev/libinput в госте классифицирует устройство как TOUCHSCREEN
    // («touchpads, tablets and touchscreens ignore relative axes» — Xorg.log)
    // и ДЕЛЬТЫ игнорирует. ABS-координаты работают в любом режиме.
    this._relPos = null;
    this.sendMouseAbs(this._mbtn & 7, this._mx || 0, this._my || 0, this._mwheel, w, h);
    if (this._mwheel) { this._mwheel = 0; } // колесо — импульс
  }
  // OTHER (3): гость ведёт курсор относительно (PS/2-дельты), BMC зеркалит
  // его оверлеем 4098/4099. JViewer (MousesendTask, MouseShowCursor) шлёт
  // ДЕЛЬТЫ движения REL-отчётами чанками ≤126 и тем же путём кнопки.
  // Absolute-координаты гость игнорирует — отсюда «мышь не пашет».
  _sendRelChunks(btn, dx, dy, wheel) {
    let first = true;
    do {
      const sx = Math.max(-126, Math.min(126, dx));
      const sy = Math.max(-126, Math.min(126, dy));
      this._sendRel(btn, sx, sy, first ? wheel : 0);
      dx -= sx; dy -= sy; first = false;
    } while (dx !== 0 || dy !== 0);
  }
  // Явная заявка режима мыши: [28] SET_MOUSE_MODE size=0 status=mode
  // (Java KVMClient.SendMouseMode; урок S2: без явного объявления BMC
  // остаётся в режиме по умолчанию и координаты трактует неверно).
  setMouseMode(mode) {
    if (this.state !== 'live') return false;
    this.sock?.write(ivtpHdr(IVTP.SET_MOUSE_MODE, 0, mode & 0xff));
    return true;
  }

  // Единая точка «навести курсор на экранные координаты» (API/агенты):
  // REL — угловая синхронизация + дельты, ABS/OTHER — absolute.
  mouseTo(x, y) {
    this._otherLast = null;
    this.mouseAbs(x, y);
  }
  // RELATIVE: гость двигает курсор дельтами — держим теневую позицию.
  // Первое движение после входа в режим: увозим курсор гостя в (0,0)
  // серией -127×-127 (перехлест до края безопасен), дальше — дельты.
  _mouseRelFlush(w, h) {
    const x = Math.max(0, Math.min(w - 1, this._mx || 0));
    const y = Math.max(0, Math.min(h - 1, this._my || 0));
    if (!this._relPos) {
      for (let i = 0; i < 8; i++) this._sendRel(0, -127, -127, 0);
      this._relPos = { x: 0, y: 0 };
    }
    let dx = x - this._relPos.x, dy = y - this._relPos.y;
    const btn = this._mbtn & 7, wheel = this._mwheel;
    let first = true;
    while (dx !== 0 || dy !== 0 || first) {
      const sx = Math.max(-127, Math.min(127, dx));
      const sy = Math.max(-127, Math.min(127, dy));
      this._sendRel(first ? btn : this._mbtn & 7, sx, sy, first ? wheel : 0);
      dx -= sx; dy -= sy; first = false;
      if (dx === 0 && dy === 0) break;
    }
    this._relPos = { x, y };
    if (this._mwheel) this._mwheel = 0;
  }
  _sendRel(btn, dx, dy, wheel) {
    // RELreport (USBMouseRep): [btn, dx(i8), dy(i8), wheel] — dataLen 5, tailLen 4.
    const rep = Buffer.alloc(4);
    rep[0] = btn & 7;
    rep.writeInt8(dx, 1); rep.writeInt8(dy, 2);
    rep[3] = wheel & 0xff;
    this._sendHid(0x31, 0x20, 1, 5, 4, rep);
  }
  // HID-пакет — точный порт USBKeyboardRep.report()/USBMouseRep.ABSreport()
  // (put-последовательность посчитана ДОСЛОВНО от Java):
  // [0..7] IVTP-hdr; [8..15] «IUSB    »; [16]=1; [17]=0; [18]=32 (IUSB_HDR_SIZE);
  // [19] = checksum-заглушка (потом -sum); [20..23] dataLen int (клава 9 / мышь 7);
  // [24]=0; [25] devType(0x30/0x31); [26] proto(0x10/0x20); [27]=0x80;
  // [28]=2 devNum; [29] ifNum(0/1); [30..31]=0; [32..35] seq; [36..39]=0;
  // [40] tailLen(8/6); [41..] report (клава 8б @41..48, мышь 6б @41..46).
  // Длины: клава буфер 49 / pktSize 41; мышь буфер 47 / pktSize 39.
  // Checksum = -(сумма байт [8..39]) — при [19]=0 в момент подсчёта.
  // ★ ОШИБКА прежних версий: dataLen писали на [19] (затирая checksum),
  //   tailLen на [39], report на [40] — ВСЁ СМЕЩЕНО НА -1 → BMC не видел
  //   отчёты (клава/мышь молчали). Здесь всё строго по Java.
  _sendHid(devType, proto, ifNum, javaDataLen, tailLen, report) {
    const pkt = Buffer.alloc(40 + report.length + 1, 0); // 49 клава / 47 мышь
    ivtpHdr(IVTP.HID, pkt.length - 8, 0).copy(pkt, 0);
    pkt.write('IUSB    ', 8, 8, 'latin1');
    pkt[16] = 1; pkt[17] = 0; pkt[18] = 32;
    pkt[19] = 0;                                  // checksum-заглушка
    pkt.writeInt32LE(javaDataLen, 20);            // [20..23] dataLen
    pkt[24] = 0;
    pkt[25] = devType; pkt[26] = proto; pkt[27] = 0x80; pkt[28] = 2; pkt[29] = ifNum;
    pkt.writeInt32LE(this._seq++, 32);            // [32..35] seq
    pkt[40] = tailLen;                            // [40] tailLen
    report.copy(pkt, 41);                          // [41..] report
    let sum = 0;
    for (let i = 8; i <= 39; i++) sum = (sum + pkt[i]) & 0xff;
    pkt[19] = (-sum) & 0xff;
    if (DEBUG) console.log('[ivtp] HID >>', pkt.subarray(0, 8 + 24).toString('hex'), '…', pkt.subarray(39).toString('hex'));
    this.sock.write(pkt);
    return pkt;
  }
  sendKeyReport(usbReport8) {
    // usbReport8: [0]=mods, [1]=0, [2..7]=ключи (стандартный USB HID-отчёт)
    if (!usbReport8 || usbReport8.length !== 8) return;
    this._sendHid(0x30, 0x10, 0, 9, 8, usbReport8);
  }
  sendMouseAbs(btn, x, y, wheel, screenW, screenH) {
    const sx = Math.max(-32768, Math.min(32767, Math.round(x * 32767 / (screenW || 1024))));
    const sy = Math.max(-32768, Math.min(32767, Math.round(y * 32767 / (screenH || 768))));
    const rep = Buffer.alloc(6);
    rep[0] = btn & 7;
    rep.writeInt16LE(sx, 1);
    rep.writeInt16LE(sy, 3);
    rep[5] = wheel & 0xff;
    this._sendHid(0x31, 0x20, 1, 7, 6, rep);
  }

  // ---- управление -----------------------------------------------------------
  invalidateFull() {
    if (this.state === 'live') this.sock?.write(ivtpHdr(IVTP.GET_FULL_SCREEN, 0));
  }
  // Полное обновление картинки как у JViewer (OnVideoRefreshRedirection =
  // pauseRedirection [4] + resumeRedirection [6]): ПЕРЕЗАПУСКАЕТ конвейер
  // захвата BMC — после resume приходит НАСТОЯЩИЙ полный кадр потоком.
  // ВАЖНО: [11] GET_FULL_SCREEN сюда НЕ добавлять — это выгрузка кэша
  // тайлов, который после рестарта ещё холоден, и его dump затирает
  // прорисованную статику чёрным (мигание шапки, RX300 S8 8.05F).
  refreshCapture() {
    if (this.state !== 'live' || !this.sock) return false;
    this.sock.write(ivtpHdr(IVTP.PAUSE, 0));
    setTimeout(() => {
      if (this.state === 'live' && this.sock) this.sock.write(ivtpHdr(IVTP.RESUME, 0));
    }, 300);
    return true;
  }
  // MediaRedirectionState (IVTP [24], status: 1=старт, 0=стоп). JViewer шлёт
  // это по KVM-каналу при start/stop редиректа CD/FD/HD — BMC по нему
  // подключает/отключает виртуальные устройства у гостя. Без [24]=0
  // устройства остаются подключёнными («призраки») после отмонтирования.
  mediaRedir(on) {
    if (this.state !== 'live') return false;
    this.sock?.write(ivtpHdr(IVTP.MEDIA_REDIR_STATE, 0, on ? 1 : 0));
    return true;
  }
  close() {
    this._closed = true;
    if (this._kaTimer) { clearInterval(this._kaTimer); this._kaTimer = null; }
    try { this.sock?.write(ivtpHdr(IVTP.STOP_IMMEDIATE, 0)); } catch {}
    // KVM_DISCONNECT (54) — штатное освобождение KVM-слота SP-X. Без него BMC
    // держит слот «зарезервированным для реконнекта» (RECONNECT=1): следующая
    // сессия становится слайвом и получает blank до ручного раздела слота.
    try { this.sock?.write(ivtpHdr(IVTP.KVM_DISCONNECT, 0)); } catch {}
    // Не рвём сокет мгновенно: дать пакету уйти (TLS-шим write очередь не
    // держит; ws.close штатно дозаписывает очередь сам).
    const s = this.sock;
    setTimeout(() => { try { s?.destroy(); } catch {} }, 150);
    this.events.onExit?.();
  }
}

// Экспресс-проверка S4-консоли (как testIrmc): подключение + первая валидация.
export function testIvtp(cfg, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (err, ok) => { if (!done) { done = true; clearTimeout(t); try { cli.close(); } catch {} resolve({ err, ok }); } };
    const t = setTimeout(() => fin('timeout', false), timeoutMs);
    const cli = new IvtpClient(cfg, {
      onStatus: (s) => { if (s === 'session:valid') fin(null, true); },
      onError: (e) => fin(String(e), false),
      onExit: () => fin('exit', false),
      onFrame: () => { if (!done) fin(null, true); },
    });
    cli.start().catch((e) => fin(String(e.message || e), false));
  });
}
