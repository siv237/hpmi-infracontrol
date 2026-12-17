// Minimal RFB 3.8 server over WebSocket, bridging the live iRMC AVR stream
// (IrmcClient framebuffer) to a browser VNC client (noVNC-style, canvas).
// Security: none (the WebSocket endpoint is authenticated by session token).
// Encodings: RRE (если клиент его принимает) + Raw fallback. RRE на
// консольном контенте (плоские цвета) даёт 10-100x выигрыш против Raw
// 32bpp (3 МБ на полный кадр) — критично для медленных VPN-каналов.
// Keyboard/mouse events are forwarded to the iRMC.

const RFB = Buffer.from('RFB 003.008\n', 'ascii');

// iRMC 0xd1 KeyStateChange wants a USB HID usage code (u16le). noVNC instead
// sends X11 keysyms over RFB (e.g. 'a'=0x61, Enter=0xff0d). Shift/alt/ctrl
// arrive as *separate* modifier keysym events, so here each keysym maps to its
// BASE (unshifted) HID code and the modifier state is driven by those events.
const KEYSYM_TO_HID = {
  // letters (both cases -> base key)
  0x61: 4, 0x62: 5, 0x63: 6, 0x64: 7, 0x65: 8, 0x66: 9, 0x67: 10, 0x68: 11,
  0x69: 12, 0x6a: 13, 0x6b: 14, 0x6c: 15, 0x6d: 16, 0x6e: 17, 0x6f: 18, 0x70: 19,
  0x71: 20, 0x72: 21, 0x73: 22, 0x74: 23, 0x75: 24, 0x76: 25, 0x77: 26, 0x78: 27,
  0x79: 28, 0x7a: 29,
  0x41: 4, 0x42: 5, 0x43: 6, 0x44: 7, 0x45: 8, 0x46: 9, 0x47: 10, 0x48: 11,
  0x49: 12, 0x4a: 13, 0x4b: 14, 0x4c: 15, 0x4d: 16, 0x4e: 17, 0x4f: 18, 0x50: 19,
  0x51: 20, 0x52: 21, 0x53: 22, 0x54: 23, 0x55: 24, 0x56: 25, 0x57: 26, 0x58: 27,
  0x59: 28, 0x5a: 29,
  0x20: 44, // space
  0x30: 39, 0x31: 30, 0x32: 31, 0x33: 32, 0x34: 33, 0x35: 34,
  0x36: 35, 0x37: 36, 0x38: 37, 0x39: 38,
  // unshifted punctuation
  0x2d: 45, 0x3d: 46, 0x5b: 47, 0x5d: 48, 0x5c: 49, 0x3b: 51,
  0x27: 52, 0x60: 53, 0x2c: 54, 0x2e: 55, 0x2f: 56,
  // shifted punctuation -> base key (shift handled by modifier events)
  0x21: 30, 0x40: 31, 0x23: 32, 0x24: 33, 0x25: 34, 0x5e: 35,
  0x26: 36, 0x2a: 37, 0x28: 38, 0x29: 39, 0x5f: 45, 0x2b: 46,
  0x7b: 47, 0x7d: 48, 0x7c: 49, 0x3a: 51, 0x22: 52, 0x7e: 53,
  0x3c: 54, 0x3e: 55, 0x3f: 56,
  // specials / navigation
  0xff08: 42, 0xff09: 43, 0xff0d: 40, 0xff1b: 41, 0x7f: 42, 0xffff: 76,
  0xff50: 74, 0xff57: 77, 0xff55: 75, 0xff56: 78, 0xff63: 73,
  0xff51: 80, 0xff52: 82, 0xff53: 79, 0xff54: 81,
  0xff61: 70, 0xff13: 72, 0xff14: 71, 0xff7f: 83, 0xffe5: 57,
  0xff8d: 40, // KP_Enter
  // function keys
  0xffbe: 58, 0xffbf: 59, 0xffc0: 60, 0xffc1: 61, 0xffc2: 62, 0xffc3: 63,
  0xffc4: 64, 0xffc5: 65, 0xffc6: 66, 0xffc7: 67, 0xffc8: 68, 0xffc9: 69,
  // modifiers (sent as their own events)
  0xffe1: 225, 0xffe2: 229, 0xffe3: 224, 0xffe4: 228,
  0xffe9: 226, 0xffea: 230, 0xffeb: 227, 0xffec: 231,
};

export function attachVnc(ws, sess) {
  // sess: { fb(), subscribe(cb), unsubscribe(cb), key(scancode,down), mouseMove(x,y), buttonState(x,y,mask), onClose() }
  const write = (b) => { if (ws.readyState === 1) { ws.send(b); return true; } return false; };

  let buf = Buffer.alloc(0);
  let phase = 'version';
  let clientFmt = null; // {bpp, redShift, greenShift, blueShift, redMax, greenMax, blueMax}
  let encRRE = false;   // клиент принял RRE (SetEncodings)
  let lastFullAt = 0;   // когда последний раз уходил ПОЛНЫЙ кадр (анти-шторм)
  let keepalive = null;

  // Update scheduling: iRMC frames are pushed; coalesce to at most one wire
  // update per tick and never queue unbounded (backpressure), otherwise the
  // browser renders minutes-old frames and input appears to lag by tens of s.
  let pendingRects = null;   // накопленные прямоугольники; null = помечен полный кадр
  let pendingFull = false;
  let flushTimer = null;
  let flushing = false;
  const MAX_BUFFERED = 256 * 1024; // перегрузка сокета: выше — тормозим (bufferbloat = пинги по 20с на VPN)
  const FULL_MIN_INTERVAL = 3000;  // полный кадр при заторе — не чаще этого
  const FRAME_MS = 40;          // ~25 fps cap

  // FramebufferSize last told to noVNC; a change -> emit DesktopSize + full.
  let sentW = 0, sentH = 0;

  // Контракт движков: rects === null = «полный кадр» (IVTP, переполнение
  // bbox у IBM), [] = изменений нет. Раньше null терялся (становился []) и
  // IVTP-кадры вообще не уходили в браузер — экран обновлялся только
  // 10-секундным keyframe, ввод «долетал» за секунды.
  //
  // SOC отдаёт ЭКРАН ЦЕЛИКОМ тайлами каждую кадр-пачку (~768 тайлов) —
  // реальных изменений на кадре обычно несколько пикселей (курсор, спиннер).
  // baseline: пиксели последнего ОТПРАВЛЕННОГО кадра; на flush сверяем
  // кандидаты с ним и шлём только реально отличающиеся области. Без этого
  // каждый кадр = полный экран (RRE 873K / Raw 3МБ) даже при одном пикселе.
  let baseline = null; // Uint32Array канонических пикселей (0x00RRGGBB)
  let baseW = 0, baseH = 0;
  // Полный кадр ОБЯЗАТЕЛЕН (non-incremental FBUR, keyframe, ремонт после
  // затора): клиент сбросил канвас/потерял кадры — diff его не починит,
  // он «уже думает, что всё есть». Такие кадры идут мимо baseline-фильтра.
  let forceFull = false;
  const frameCb = (fb, rects) => {
    if (phase !== 'ready') return;
    if (rects === null) pendingFull = true;
    else {
      if (pendingRects === null) pendingRects = [];
      if (rects.length) pendingRects.push(...rects);
    }
    scheduleFlush();
  };

  // Registered by the session for periodic "keyframe" (full redraw) requests.
  const forceFullCb = () => {
    if (phase !== 'ready') return;
    pendingRects = null;
    pendingFull = true;
    forceFull = true;
    scheduleFlush();
  };
  if (sess.onFull) sess.onFull(forceFullCb);

  function scheduleFlush() {
    if (flushTimer || flushing || phase !== 'ready') return;
    // Адаптивный темп: при накоплении неотправленного — режем fps.
    const pace = ws.bufferedAmount > 128 * 1024 ? 120 : FRAME_MS;
    flushTimer = setTimeout(() => { flushTimer = null; doFlush(); }, pace);
  }

  function sizeOf() { return (sess.fbSize ? sess.fbSize() : sess.fb()); }

  function doFlush() {
    if (flushing) return;
    flushing = true;
    try {
      if (ws.readyState !== 1) return;
      if (ws.bufferedAmount > MAX_BUFFERED) {
        // Клиент не успевает (медленный канал). РАНЬШЕ: дроп очереди и
        // полная переотправка каждые 100мс — 3МБ Raw штормили VPN в
        // непрерывный затор (пинги до 20с). ТЕПЕРЬ: частичные прямоугольники
        // сливаем в один bbox и ждём дренажа; полный кадр — не чаще
        // FULL_MIN_INTERVAL.
        if (pendingRects && pendingRects.length > 32) pendingRects = [bboxOf(pendingRects)];
        if (Date.now() - lastFullAt > FULL_MIN_INTERVAL) { pendingRects = null; pendingFull = true; forceFull = true; }
        setTimeout(scheduleFlush, 250);
        return;
      }
      const d = sizeOf();
      // Resolution changed under us -> full redraw (client display was cleared
      // by DesktopSize). sentW==0 marks the very first frame (matches ServerInit).
      if (d.width !== sentW || d.height !== sentH) {
        pendingRects = null;
        pendingFull = true;
      }
      const full = pendingFull || pendingRects === null;
      const rects = pendingRects;
      pendingRects = null;
      pendingFull = false;
      if (full) { lastFullAt = Date.now(); sendUpdate(null); }
      else if (rects && rects.length) sendUpdate(rects);
    } finally {
      flushing = false;
    }
  }

  function fail(msg) {
    if (process.env.IRMC_DEBUG === '1') console.log(`[vnc] FAIL close: ${msg}`);
    try { ws.close(1002, msg); } catch {} atexit();
  }

  function atexit() {
    if (keepalive) clearInterval(keepalive);
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (sess.offFull) sess.offFull(forceFullCb);
    sess.unsubscribe(frameCb);
  }

  function sendUpdate(rects) {
    const d = sizeOf();
    const w = d.width, h = d.height;
    if (!w || !h) return;
    // Validate rects; много мелких -> один bbox (не весь экран: на VPN
    // полноэкранный Raw = 3МБ, bbox — на порядки меньше).
    let rs;
    if (rects && rects.length) {
      rs = rects.filter((r) => r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0 && r.x < w && r.y < h);
    } else rs = null;
    if (!rs) rs = [{ x: 0, y: 0, w, h }];
    const fb = sess.fb(rs); // expand only the regions we are about to send
    // Дифф с baseline: из тайлов-кандидатов оставляем только те, где пиксели
    // реально отличаются от последнего отправленного этому клиенту кадра.
    // ОБХОД: forceFull (non-incremental FBUR / keyframe / ремонт после
    // затора) и смена размера — клиентский канвас сброшен, «отличий нет»
    // его не починит: канвас чист, а baseline «помнит» картинку.
    const mustFull = forceFull || w !== sentW || h !== sentH;
    if (!mustFull && baseline && baseW === w && baseH === h && baseline.length >= w * h) {
      // Крупные кандидаты (text-движок отдаёт null = «весь экран» на каждый
      // текстовый кадр) дробим на блоки 64×64 и сверяем поблочно: иначе
      // мигание курсора/счётчика отправляет полный экран каждый раз.
      const cand = [];
      for (const r of rs) {
        if (r.w * r.h > 64 * 64) {
          for (let by = r.y; by < r.y + r.h; by += 64)
            for (let bx = r.x; bx < r.x + r.w; bx += 64)
              cand.push({ x: bx, y: by, w: Math.min(64, r.x + r.w - bx), h: Math.min(64, r.y + r.h - by) });
        } else cand.push(r);
      }
      rs = cand.filter((r) => regionDiffers(fb.pix, w, r));
      if (!rs.length) return; // кадр совпадает с тем, что уже у клиента
    }
    if (rs.length > 64) rs = [bboxOf(rs)];
    const bppB = Math.max(1, Math.round(((clientFmt || DEFAULT_FMT).bpp || 32) / 8));
    // RFB FramebufferUpdate layout REQUIRES each rect header to be immediately
    // followed by its own data: [msg hdr][hdr1][pix1][hdr2][pix2]... NOT all
    // headers first then all payloads (noVNC reads them interleaved -> desync
    // once numRects >= 2).
    let numRects = rs.length;
    const leads = [];
    // DesktopSize без условия sentW!==0: если WS-клиент подключился ДО первого
    // IVTP-кадра, ServerInit ушёл с 0x0 (canvas noVNC 0x0), и БЕЗ DesktopSize
    // первый реальный кадр рендерился в нулевой canvas (невидим).
    if (w !== sentW || h !== sentH) {
      const ds = Buffer.alloc(12);
      ds.writeUInt16BE(0, 0);
      ds.writeUInt16BE(0, 2);
      ds.writeUInt16BE(w, 4);
      ds.writeUInt16BE(h, 6);
      ds.writeUInt32BE(0xFFFFFF21, 8); // DesktopSize (-223)
      leads.push(ds);
      numRects += 1;
    }
    sentW = w; sentH = h;
    const msg = Buffer.alloc(4);
    msg[0] = 0; // FramebufferUpdate
    msg[1] = 0;
    msg.writeUInt16BE(numRects, 2);
    const parts = [msg, ...leads];
    for (const r of rs) {
      const W = Math.min(r.w, w - r.x);
      const H = Math.min(r.h, h - r.y);
      const conv = convertRect(fb, r.x, r.y, W, H);
      let enc = 0, payload = conv;
      if (encRRE) {
        const rre = encodeRRE(conv, W, H, bppB);
        if (rre) { enc = 2; payload = rre; }
      }
      const rh = Buffer.alloc(12);
      rh.writeUInt16BE(r.x, 0);
      rh.writeUInt16BE(r.y, 2);
      rh.writeUInt16BE(W, 4);
      rh.writeUInt16BE(H, 6);
      rh.writeUInt32BE(enc, 8); // 0=Raw, 2=RRE
      parts.push(rh, payload);
    }
    const composed = Buffer.concat(parts);
    if (process.env.IRMC_DEBUG === '1') console.log(`[vnc] update rects=${rs.length} ${w}x${h} bytes=${composed.length} full=${!rects || !rects.length} rre=${encRRE}`);
    if (write(composed)) { rememberBaseline(fb.pix, w, rs); if (mustFull) forceFull = false; }
  }

  function regionDiffers(pix, w, r) {
    for (let yy = r.y; yy < r.y + r.h; yy++) {
      const b = yy * w + r.x;
      for (let xx = 0; xx < r.w; xx++) if (pix[b + xx] !== baseline[b + xx]) return true;
    }
    return false;
  }

  function rememberBaseline(pix, w, rs) {
    const d = sizeOf();
    if (!baseline || baseline.length < d.width * d.height || baseW !== d.width || baseH !== d.height) {
      baseline = new Uint32Array(d.width * d.height);
      baseW = d.width; baseH = d.height;
    }
    for (const r of rs) {
      const H = Math.min(r.y + r.h, baseH), W = Math.min(r.x + r.w, baseW);
      for (let yy = r.y; yy < H; yy++) {
        const b = yy * baseW + r.x;
        baseline.set(pix.subarray(b, b + (W - r.x)), b);
      }
    }
  }

  // Объединяющий прямоугольник списка rect'ов.
  function bboxOf(rs) {
    let x0 = 1e9, y0 = 1e9, x1 = 0, y1 = 0;
    for (const r of rs) {
      if (r.x < x0) x0 = r.x;
      if (r.y < y0) y0 = r.y;
      if (r.x + r.w > x1) x1 = r.x + r.w;
      if (r.y + r.h > y1) y1 = r.y + r.h;
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // RRE (Rising Rectangle Encoding) по сконвертированному буру пикселей:
  // [bg(bppB)][nRects u32][цвет + x,y,w,h u16]* — относительные координаты.
  // Возвращает null, если RRE не выигрышнее Raw (шумный GUI-контент).
  function encodeRRE(buf, W, H, bppB) {
    const n = W * H;
    const bg = buf.subarray(0, bppB);
    const vis = new Uint8Array(n);
    const rects = []; // плоский: off,x,y,w,h
    const eqBg = (p) => { for (let i = 0; i < bppB; i++) if (buf[p + i] !== bg[i]) return false; return true; };
    const same = (p, q) => { for (let i = 0; i < bppB; i++) if (buf[p + i] !== buf[q + i]) return false; return true; };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const pi = y * W + x;
        if (vis[pi]) continue;
        const off = pi * bppB;
        if (eqBg(off)) continue;
        let rw = 1;
        while (x + rw < W && !vis[pi + rw] && same(off, (pi + rw) * bppB)) rw++;
        let rh2 = 1;
        grow: while (y + rh2 < H) {
          const rowBase = pi + rh2 * W;
          for (let k = 0; k < rw; k++) if (vis[rowBase + k] || !same(off, (rowBase + k) * bppB)) break grow;
          rh2++;
        }
        for (let j = 0; j < rh2; j++) vis.fill(1, pi + j * W, pi + j * W + rw);
        rects.push(off, x, y, rw, rh2);
        if (rects.length * (bppB + 8) > n * bppB * 3.5) return null; // RRE > 70% Raw — шум, Raw лучше
      }
    }
    const rc = rects.length / 5;
    const out = Buffer.alloc(bppB + 4 + rc * (bppB + 8));
    bg.copy(out, 0);
    out.writeUInt32BE(rc, bppB);
    let o = bppB + 4;
    for (let i = 0; i < rects.length; i += 5) {
      buf.copy(out, o, rects[i], rects[i] + bppB); o += bppB;
      out.writeUInt16BE(rects[i + 1], o);
      out.writeUInt16BE(rects[i + 2], o + 2);
      out.writeUInt16BE(rects[i + 3], o + 4);
      out.writeUInt16BE(rects[i + 4], o + 6);
      o += 8;
    }
    if (out.length >= buf.length) return null;
    return out;
  }

  const DEFAULT_FMT = { bpp: 32, depth: 24, bigEndian: 0, trueColor: 1, redMax: 255, greenMax: 255, blueMax: 255, redShift: 16, greenShift: 8, blueShift: 0 };

  // КОНТРАКТ: общий RFB-мост НЕ знает, какая система (S2/S4) за ним. Он
  // потребляет `fb.pix` строго в канонической форме 0x00RRGGBB (R — старший
  // байт). Приведение каналов к канону — обязанность КАЖДОГО движка:
  //   S2: server/irmc-decode.js (IrmcFramebuffer, 0x00RRGGBB)
  //   S4: server/console-ivtp.js (IvtpFramebuffer, 0x00RRGGBB)
  // Если движок отдаёт иной порядок (напр. 0x00BBGGRR) — это баг движка,
  // а не повод «компенсировать» здесь. Здесь только конверсия канона в
  // запрошенный клиентом формат (shifts/endianness).

  // Honour the client's SetPixelFormat (noVNC requests its own format); if we
  // ignore it and force 32bpp, noVNC misreads the byte stream -> garbled image.
  function convertRect(fb, x, y, W, H) {
    const fmt = clientFmt || DEFAULT_FMT;
    const bpp = fmt.bpp || 32;
    const bppB = Math.max(1, Math.round(bpp / 8));
    const out = Buffer.alloc(W * H * bppB);
    const pix = fb.pix, w = fb.width;
    const redMax = fmt.redMax || 255, greenMax = fmt.greenMax || 255, blueMax = fmt.blueMax || 255;
    const rs = fmt.redShift || 0, gs = fmt.greenShift || 0, bs = fmt.blueShift || 0;
    const big = !!fmt.bigEndian;
    // Fast path: 32bpp little-endian full-range RGB with shifts 16/8/0. pix is
    // a Uint32Array of 0x00RRGGBB; on LE hosts its bytes already ARE B,G,R,0,
    // so blit rows without touching individual pixels.
    if (pix && bpp >= 24 && !big && redMax === 255 && greenMax === 255 && blueMax === 255
        && rs === 16 && gs === 8 && bs === 0) {
      const src = Buffer.from(pix.buffer, pix.byteOffset, pix.byteLength);
      for (let yy = 0; yy < H; yy++) {
        const rowStart = ((y + yy) * w + x) * 4;
        src.copy(out, yy * W * 4, rowStart, rowStart + W * 4);
        if (bppB === 3) {
          // squeeze 4-byte pixels to 3 bytes each
          for (let xx = W - 1; xx >= 0; xx--) {
            const s = yy * W * 4 + xx * 4, d = yy * W * 3 + xx * 3;
            out[d] = out[s]; out[d + 1] = out[s + 1]; out[d + 2] = out[s + 2];
          }
        }
      }
      return out;
    }
    let o = 0;
    for (let yy = 0; yy < H; yy++) {
      let i = (y + yy) * w + x;
      for (let xx = 0; xx < W; xx++) {
        const v = pix ? pix[i] : 0;
        const r = (v >>> 16) & 255, g = (v >>> 8) & 255, b = v & 255;
        const R = Math.round(r * redMax / 255), G = Math.round(g * greenMax / 255), B = Math.round(b * blueMax / 255);
        if (bpp === 32) {
          // Учитываем РЕАЛЬНЫЕ сдвиги клиента и endianness (раньше жёстко
          // B,G,R — ломало клиентов с redShift=0/blueShift=16 → оранжевый).
          const px = ((R << rs) | (G << gs) | (B << bs)) >>> 0;
          if (big) { out[o] = (px >>> 24) & 0xFF; out[o + 1] = (px >>> 16) & 0xFF; out[o + 2] = (px >>> 8) & 0xFF; out[o + 3] = px & 0xFF; }
          else { out[o] = px & 0xFF; out[o + 1] = (px >>> 8) & 0xFF; out[o + 2] = (px >>> 16) & 0xFF; out[o + 3] = (px >>> 24) & 0xFF; }
        } else if (bpp >= 24 && bpp < 32) {
          // 24bpp: общий случай — порядок RGB по сдвигам, 3 байта без альфы.
          if (big) { out[o] = R; out[o + 1] = G; out[o + 2] = B; }
          else { out[o] = B; out[o + 1] = G; out[o + 2] = R; }
        } else if (bpp === 16) {
          const px = (R << rs) | (G << gs) | (B << bs);
          if (big) { out[o] = (px >> 8) & 0xFF; out[o + 1] = px & 0xFF; }
          else { out[o] = px & 0xFF; out[o + 1] = (px >> 8) & 0xFF; }
        } else { // 8bpp truecolor palette-ish: send index as grey
          const idx = Math.round((r * 0.299 + g * 0.587 + b * 0.114));
          out[o] = idx;
        }
        o += bppB;
        i++;
      }
    }
    return out;
  }

  function sendPixelFormat() {
    // 32bpp depth24 true-color, RGB shifts 16/8/0 (bytes B,G,R,X)
    const pf = Buffer.alloc(16);
    pf[0] = 32;            // bits-per-pixel
    pf[1] = 24;            // depth
    pf[2] = 0;             // big-endian
    pf[3] = 1;             // true-color
    pf.writeUInt16BE(255, 4);   // red max
    pf.writeUInt16BE(255, 6);   // green max
    pf.writeUInt16BE(255, 8);   // blue max
    pf[10] = 16;           // red shift
    pf[11] = 8;            // green shift
    pf[12] = 0;            // blue shift
    const fb = sess.fb();
    const name = Buffer.from('iRMC AVR', 'latin1');
    const hdr = Buffer.alloc(4 + 16 + 4 + name.length);
    hdr.writeUInt16BE(fb.width, 0);
    hdr.writeUInt16BE(fb.height, 2);
    pf.copy(hdr, 4);
    hdr.writeUInt32BE(name.length, 20);
    name.copy(hdr, 24);
    write(hdr);
  }

  function sendSecurityNone() {
    const s = Buffer.from([1, 1]); // count=1, SecurityNone
    write(s);
  }

  // ---- input ------------------------------------------------------------
  function onKeyEvent(p) {
    if (p.length < 8) return;
    // RFB KeyEvent: [type=4][down-flag][pad][pad][keysym(u32)]
    const down = p[1] !== 0;
    const keysym = p.readUInt32BE(4);
    const hid = KEYSYM_TO_HID[keysym];
    if (process.env.IRMC_DEBUG === '1') console.log(`[vnc] key keysym=0x${keysym.toString(16)} down=${down} hid=${hid === undefined ? 'NONE' : hid}`);
    if (hid) sess && sess.key && sess.key(hid, down);
  }
  // Legacy parity (MouseAbsoluteDelegate): MouseMove(181) on every movement,
  // ButtonStateAtAbsolute(179) only when the button/wheel state changes.
  // VNC wheel bits 8/16 -> iRMC trackwheel rotation -1/+1 (64±1).
  let lastInputState = -1;
  function onPointerEvent(p) {
    if (p.length < 6) return;
    // RFB PointerEvent: [type=5][button-mask][x(u16)][y(u16)]
    const vncMask = p[1]; // VNC: 1=left,2=middle,4=right, 8=wheelup,16=wheeldown
    const px = p.readUInt16BE(2);
    const py = p.readUInt16BE(4);
    // map to iRMC button mask: bit0 left, bit1 right, bit2 middle
    const mask = ((vncMask & 1) ? 1 : 0) | ((vncMask & 4) ? 2 : 0) | ((vncMask & 2) ? 4 : 0);
    const wheel = (vncMask & 16) ? 1 : (vncMask & 8) ? -1 : 0;
    const state = mask | (wheel ? vncMask & 24 : 0);
    sess && sess.mouseMove && sess.mouseMove(px, py);
    if (state !== lastInputState) {
      lastInputState = state;
      sess && sess.buttonState && sess.buttonState(px, py, mask, wheel);
    }
  }

  function onClientMessage(p) {
    const t = p[0];
    if (t === 0) { // SetPixelFormat (accept; we always send 32bpp)
      clientFmt = { bpp: p[4], depth: p[5], bigEndian: p[6], trueColor: p[7],
        redMax: p.readUInt16BE(8), greenMax: p.readUInt16BE(10), blueMax: p.readUInt16BE(12),
        redShift: p[14], greenShift: p[15], blueShift: p[16] };
      if (process.env.IRMC_DEBUG === '1') console.log('[vnc] clientFmt =', JSON.stringify(clientFmt));
    } else if (t === 2) { // SetEncodings: выбираем RRE, если клиент его принимает
      const n = p.readUInt16BE(2);
      encRRE = false;
      for (let i = 0; i < n; i++) if (p.readInt32BE(4 + i * 4) === 2) encRRE = true;
      if (process.env.IRMC_DEBUG === '1') console.log('[vnc] SetEncodings: rre=' + encRRE);
    } else if (t === 3) { // FramebufferUpdateRequest
      const incremental = p[1] !== 0;
      if (incremental) {
        // Push-driven: a full screen is sent only when the socket drained and is
        // marked stale; otherwise this re-arm request is a no-op.
        scheduleFlush();
      } else {
        pendingRects = null;
        pendingFull = true;
        forceFull = true; // non-incremental: клиент сбросил канвас, diff не применяем
        scheduleFlush();
      }
    } else if (t === 4) {
      onKeyEvent(p);
    } else if (t === 5) {
      onPointerEvent(p);
    } else if (t === 6) { // ClientCutText
    }
  }

  ws.on('message', (data, isBinary) => {
    if (!isBinary) return;
    let chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    buf = Buffer.concat([buf, chunk]);
    try {
      if (phase === 'version') {
        if (buf.length < 12) return;
        const ver = buf.slice(0, 12).toString('ascii');
        if (!/^RFB 003\.\d{3}\n$/.test(ver)) return fail('bad version');
        buf = buf.slice(12);
        sendSecurityNone();
        phase = 'security';
      } else if (phase === 'security') {
        if (buf.length < 1) return;
        const sec = buf[0];
        if (sec !== 1) return fail('security type not supported');
        buf = buf.slice(1);
        const ok = Buffer.alloc(4);
        write(ok); // SecurityResult OK
        phase = 'clientinit';
      } else if (phase === 'clientinit') {
        if (buf.length < 1) return;
        // shared flag ignored
        buf = buf.slice(1);
        sendPixelFormat();
        phase = 'ready';
        sess.subscribe(frameCb);
        sendUpdate(null);   // initial full frame
      } else if (phase === 'ready') {
        // message type + length
        if (buf.length < 4) return;
        const t = buf[0];
        let need = 4;
        if (t === 3) need = 10;      // FBUpdateRequest
        else if (t === 4) need = 8;  // KeyEvent
        else if (t === 5) need = 6;  // PointerEvent
        else if (t === 6) need = 8 + buf.readUInt32BE(4); // ClientCutText
        else if (t === 0) need = 20; // SetPixelFormat
        else if (t === 2) need = 4 + buf.readUInt16BE(2) * 4; // SetEncodings: type,pad,nenc(u16),nenc*4
        if (buf.length < need) return;
        onClientMessage(buf.slice(0, need));
        buf = buf.slice(need);
      }
    } catch { fail('decode error'); }
  });

  ws.on('close', (code, reason) => {
    if (process.env.IRMC_DEBUG === '1') console.log(`[vnc] ws closed code=${code} reason=${String(reason || '')} phase=${phase}`);
    atexit();
  });
  ws.on('error', (e) => {
    if (process.env.IRMC_DEBUG === '1') console.log('[vnc] ws error:', e && e.message);
    atexit();
  });

  write(RFB);
  ws.on('pong', () => {});
}
