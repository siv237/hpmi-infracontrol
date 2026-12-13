// XCC/IMM3 KVM-консоль: Avocent Pilot4 «Remote Presence» поверх WebSocket
// (wss://bmc:3900, субпротокол lws-dvc-protocol). Два соединения: primary
// (APCP-setup, логин временными кредами rp_cred, HID, управление видео) и
// video (AVSP_SECONDARY-setup, VideoChannelAuthRequest, приём кадров).
// Видео PILOT4/RVAS декодируется вендорским декодером (rvas-decoder.js) в
// канон 0x00RRGGBB. Протокол разобран по SDK_Pilot4 и проверен живьём.
import WebSocket from 'ws';
import { createRvasDecoder } from './rvas-decoder.js';

const SUBPROTOCOL = 'lws-dvc-protocol';
const QUIET_MS = 320;   // затишье перед отдачей кадра
const MAX_MS = 500;     // жёсткий дедлайн от первого чанка

const SETUP_TEMPLATE = '41504350000000440100010203022800000006052096435579564c3ed2332f2fd3a39f64c5525ecf762ae6e83c015eb63f8c2efac100000000b4001e0000000000000000';
const REQ_SID = Buffer.from('41504350000000100102000000000000', 'hex');

const VIDEO_TYPES = new Set([0x80, 0x81, 0x82, 0x83, 0x87, 0x8b, 0x8d, 0x8600, 0x8601, 0x8602, 0x8603, 0x8607, 0x860b, 0x860d]);
const RVAS_TYPES = new Set([0x8b, 0x860b]);
const STOPPED_TYPES = new Set([0x85, 0x8605]);
const STOP_REASON = ['calibrate', 'no-signal', 'out-of-range', 'no-permission', 'blocked', 'stopped', 'link-interrupt', 'reconnecting', 'reconnect-failed', 'stopped'];

function setupMsg(proto) {
  const b = Buffer.from(SETUP_TEMPLATE, 'hex');
  b[12] = proto;   // 3 = AVSP_PRIMARY, 4 = AVSP_SECONDARY
  for (let i = 22; i < 54; i++) b[i] = (Math.random() * 256) | 0;
  return b;
}
function beef(type, payload) {
  const p = payload || Buffer.alloc(8);
  const total = 8 + p.length;
  return Buffer.concat([Buffer.from([0x42, 0x45, 0x45, 0x46, (type >> 8) & 0xff, type & 0xff, (total >> 8) & 0xff, total & 0xff]), p]);
}
// V2 login (0x102), payload 209B: [ulen][user96][plen][pass96][8×0][0][0][clientRandom i32][0]
function loginMsg(user, pass, clientRandom) {
  const p = Buffer.alloc(209); let o = 0;
  const u = Buffer.alloc(96); Buffer.from(String(user)).copy(u, 0, 0, Math.min(96, String(user).length));
  p.writeUInt8(Math.min(String(user).length, 96), o); o++; u.copy(p, o); o += 96;
  const pw = Buffer.alloc(96); Buffer.from(String(pass)).copy(pw, 0, 0, Math.min(96, String(pass).length));
  p.writeUInt8(Math.min(String(pass).length, 96), o); o++; pw.copy(p, o); o += 96;
  o += 8; p.writeUInt8(0, o); o++; p.writeUInt8(0, o); o++; p.writeInt32BE(clientRandom, o); o += 4; p.writeUInt8(0, o);
  return beef(0x102, p);
}
function authMsg(crand, arand) {
  const p = Buffer.alloc(8); p.writeInt32BE(crand >>> 0, 0); p.writeInt32BE(arand >>> 0, 4);
  return beef(0x01, p);
}
const ENABLE = beef(0x30e, Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]));   // serverId=1, режим live
const SCALE11 = beef(0x304, Buffer.alloc(8));
const REFRESH = beef(0x301, Buffer.alloc(8));
const MORIGIN = beef(0x202, Buffer.alloc(8));
const COLORMODE = beef(0x403, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]));
const KEEPALIVE = beef(0x400, Buffer.alloc(8));

export class XccConsole {
  constructor(opts, events) {
    this.opts = opts || {};
    this.events = events || {};
    this.fb = { width: 0, height: 0, pix: new Uint32Array(0) };
    this._dec = createRvasDecoder();
    this._dec.setFrameCallback(() => this._scheduleEmit());
    this._ws = null; this._vws = null;
    this._pbuf = Buffer.alloc(0); this._vbuf = Buffer.alloc(0);
    this._phase = 0; this._closed = false;
    this._clientRandom = 1 + Math.floor(Math.random() * 10000);
    this._applianceRandom = 0; this._videoOnPrimary = false;
    this._vidCount = 0; this._colormodeSent = false;
    this._buttons = 0; this._mx = 0; this._my = 0;
    this._pressed = new Set();
    this._prevPix = null; this._live = false;
    this._emitTimer = null; this._emitFirst = 0;
    this._dbg = process.env.IRMC_DEBUG === '1';
  }

  _log(...a) { if (this._dbg) console.log('[xcc]', ...a); }

  async start() {
    const { host, kvmPort, kvmUser, kvmPass } = this.opts;
    if (!host || kvmUser == null) throw new Error('xcc: нет host/временных KVM-кредов');
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${host}:${kvmPort || 3900}/`, [SUBPROTOCOL], { rejectUnauthorized: false, handshakeTimeout: 10000 });
      this._ws = ws;
      let opened = false;
      ws.on('open', () => { opened = true; this._log('primary open'); ws.send(setupMsg(3)); resolve(); });
      ws.on('message', (d) => this._onFrame(this, '_pbuf', ws, d, false));
      ws.on('error', (e) => { this._log('primary err', String(e).slice(0, 120)); this.events.onError?.(e); if (!opened) reject(e); });
      ws.on('close', (c) => { this._log('primary close', c); if (!this._closed) this.events.onExit?.(); });
    });
    this._timer = setInterval(() => { try { this._ws?.send(KEEPALIVE); } catch {} }, 15000);
  }

  // Разбор кадров: magic APCP (len i32@4) | BEEF/deadbeef/zero (type u16@4, len u16@6)
  _onFrame(self, bufKey, sock, d, isVideoSock) {
    let buf = Buffer.concat([this[bufKey], d]);
    for (;;) {
      if (buf.length < 8) break;
      const magic = buf.slice(0, 4).toString('latin1');
      let total, type;
      if (magic === 'APCP') { type = -1; total = buf.readInt32BE(4); }
      else { type = (buf[4] << 8) | buf[5]; total = (buf[6] << 8) | buf[7]; }
      if (total < 8 || buf.length < total) break;
      const msg = buf.slice(0, total); buf = buf.slice(total);
      this._onMessage(type, msg, sock, isVideoSock);
    }
    this[bufKey] = buf;
  }

  _onMessage(type, msg, sock, isVideoSock) {
    if (type === -1) {   // APCP session response
      if (!isVideoSock) {
        this._phase = 1;
        this._ws.send(loginMsg(this.opts.kvmUser, this.opts.kvmPass, this._clientRandom));
      } else {
        this._phase = 3;
        this._vws.send(authMsg(this._clientRandom, this._applianceRandom));
        this._startVideoOnPrimary();
      }
      return;
    }
    if (type === 0x8305) {
      const p = msg.slice(8);
      const status = p[0], appRand = p.readUInt32BE(4), flags = p.readUInt16BE(8);
      this._applianceRandom = appRand;
      this._videoOnPrimary = (flags & 1) === 1;
      this._log(`login status=${status} videoOnPrimary=${this._videoOnPrimary}`);
      if (status !== 0) { this.events.onError?.(new Error(`xcc: BMC отклонил KVM-логин (status=${status})`)); return; }
      this._phase = 2;
      this._ws.send(REQ_SID);
      if (this._videoOnPrimary) {
        this._ws.send(authMsg(this._clientRandom, 0));
        this._startVideoOnPrimary();
      } else {
        this._openVideoSocket();
      }
      return;
    }
    // Разрешение хоста от primary (0x8201/0x8206: u16 W,H в payload)
    if ((type === 0x8201 || type === 0x8206) && msg.length >= 12) {
      const w = msg.readUInt16BE(8), h = msg.readUInt16BE(10);
      if (w > 0 && h > 0) { this._log(`vesa bmc ${w}x${h}`); this.events.onStatus?.(`vesa:${w}x${h}`); }
      return;
    }
    if (STOPPED_TYPES.has(type)) {
      const reason = msg.length > 8 ? (msg[8] & 0xff) : 5;
      this._log('video stopped', reason);
      this.events.onStatus?.(`blank:${STOP_REASON[reason] || 'stopped'}`);
      this._live = false;
      return;
    }
    if (type === 0x84) return;              // VIDEO_CONNECT_STATUS
    if (type === 0x8100) { try { this._ws.send(KEEPALIVE); } catch {} return; }
    if (VIDEO_TYPES.has(type)) {
      this._vidCount++;
      const ack = beef(0x0000, Buffer.from([this._vidCount & 0xff, 0, 0, 0, 0, 0, 0, 0]));
      (this._vws || this._ws)?.send(ack);
      if (RVAS_TYPES.has(type)) {
        const err = this._dec.feed(msg.slice(8));
        if (err) this._log('decode err', String(err).slice(0, 120));
      } else if (!this._codecWarned) {
        this._codecWarned = true;
        this._log('не-RVAS видео-тип 0x' + type.toString(16) + ' — декод не применён');
      }
      if (!this._colormodeSent) { this._colormodeSent = true; try { this._ws.send(COLORMODE); } catch {} }
      return;
    }
    this._log('msg 0x' + (type >>> 0).toString(16), msg.length);
  }

  _startVideoOnPrimary() {
    this._ws.send(ENABLE); this._ws.send(SCALE11); this._ws.send(REFRESH); this._ws.send(MORIGIN);
    this._log('video start sent');
  }

  _openVideoSocket() {
    if (this._vws || this._closed) return;
    const { host, kvmPort } = this.opts;
    const v = new WebSocket(`wss://${host}:${kvmPort || 3900}/`, [SUBPROTOCOL], { rejectUnauthorized: false, handshakeTimeout: 10000 });
    this._vws = v;
    v.on('open', () => { this._log('video open'); v.send(setupMsg(4)); });
    v.on('message', (d) => this._onFrame(this, '_vbuf', v, d, true));
    v.on('error', (e) => this._log('video err', String(e).slice(0, 120)));
    v.on('close', (c) => {
      this._log('video close', c);
      if (!this._closed && this._phase >= 2) setTimeout(() => this._reopenVideo(), 2000);
    });
  }

  _reopenVideo() {
    if (this._closed || !this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    this._vws = null; this._vbuf = Buffer.alloc(0);
    this._openVideoSocket();
  }

  _scheduleEmit() {
    const now = Date.now();
    if (!this._emitTimer) {
      this._emitFirst = now;
      this._emitTimer = setTimeout(() => this._emit(), QUIET_MS);
    } else if (now - this._emitFirst < MAX_MS) {
      clearTimeout(this._emitTimer);
      this._emitTimer = setTimeout(() => this._emit(), QUIET_MS);
    }
  }

  _emit() {
    this._emitTimer = null; this._emitFirst = 0;
    const d = this._dec.out;
    if (!d.width || !d.height || this._closed) return;
    if (this.fb.width !== d.width || this.fb.height !== d.height) {
      this.fb.width = d.width; this.fb.height = d.height;
      this.fb.pix = new Uint32Array(d.width * d.height);
      this._prevPix = null;
    }
    this.fb.pix.set(d.pix);
    const rects = this._diffRects();
    this._prevPix = this.fb.pix.slice();
    if (rects === null || rects.length > 0) this.events.onFrame?.(this.fb, rects);
    if (!this._live) {
      this._live = true;
      this.events.onStatus?.(`vesa:${this.fb.width}x${this.fb.height}`);
      this.events.onStatus?.('live');
    }
  }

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
    if (rw * rh > (w * h) >> 1) return null;
    return [{ x: minX, y: minY, w: rw, h: rh }];
  }

  // ---- HID (BEEF на primary) ----
  key(hid, down) {
    if (!this._ws || this._closed) return;
    if (down) this._pressed.add(hid); else this._pressed.delete(hid);
    this._sendKey(hid, down);
  }
  _sendKey(hid, down) {
    const code = hid & 0xffff;
    const p = Buffer.alloc(8);
    p[1] = down ? 0 : 1; p[2] = (code >> 8) & 0xff; p[3] = code & 0xff;
    this._ws.send(beef(0x200, p));
  }
  releaseAllKeys() {
    if (!this._ws || this._closed) return;
    for (const hid of this._pressed) this._sendKey(hid, false);
    this._pressed.clear();
  }
  keyEvent(hid, down) { this.key(hid, down); }
  _mouse(wheel) {
    if (!this._ws || this._closed) return;
    const p = Buffer.alloc(8);
    p[1] = this._buttons & 0xff;
    p[2] = (this._mx >> 8) & 0xff; p[3] = this._mx & 0xff;
    p[4] = (this._my >> 8) & 0xff; p[5] = this._my & 0xff;
    p[6] = (wheel >> 8) & 0xff; p[7] = wheel & 0xff;
    this._ws.send(beef(0x201, p));
  }
  mouseAbs(x, y) { this._mx = x | 0; this._my = y | 0; this._mouse(0); }
  mouseButtons(x, y, mask, wheel = 0) { this._mx = x | 0; this._my = y | 0; this._buttons = mask | 0; this._mouse(wheel | 0); }
  mouseMove(x, y) { this.mouseAbs(x, y); }
  invalidateFull() { this._prevPix = null; }
  stop() {
    this._closed = true;
    try { this.releaseAllKeys(); } catch {}
    if (this._timer) clearInterval(this._timer);
    if (this._emitTimer) clearTimeout(this._emitTimer);
    try { this._vws?.close(); } catch {}
    try { this._ws?.close(); } catch {}
  }
  close() { this.stop(); }
  disconnect() { this.stop(); }
}
