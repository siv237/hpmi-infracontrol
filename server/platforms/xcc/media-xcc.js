// XCC/IMM3 вирт-медиа: AVMP (Avocent Virtual Media Protocol) — отдельный
// WS-канал wss://bmc:3900 (APCP session proto=2, тот же субпротокол).
// Ритуал (разобран по SDK_Pilot4 и проверен живьём, wiki/knowledge/xcc-imm3.md):
//   temp-креды KVM (0x427→0x8434; при живой консоли берём у неё, второй
//   KVM-сессии нет) → VM-сокет: APCP sessionReq(proto=2) → AVMP login V1
//   (0x0100) → APCP SID-запрос → GET_VDISK_INFO (0x0200) → NUM_LUN (0x0240)
//   → VDISK_REQUEST (0x0210, map CD) → чтения гостя 0x8300: пакеты 0x0300
//   [start+n][блоки]+данные по bf блоков, после пачки CLIENT_STATUS 0x0410
//   (точная семантика SDK readFileContent/sendReadData/sendClientStatus).
// Закрытие: VDISK_RELEASE (0x0220) + KVM close (0xd8) для своей сессии.
import fs from 'node:fs';
import WebSocket from 'ws';
import { setupMsg, beef, kvmLoginMsg, REQ_SID, apcpInventoryMsg } from './console-xcc.js';

const SUB = 'lws-dvc-protocol';
const BS = 2048;
// TOC: побайтовая копия вендорского SDK (mediaTypes.getTableOfContents) —
// lead-out статичен (0x1176E0) независимо от размера образа. XCC_TOC_DYN=1 —
// lead-out от образа (наша прежняя гипотеза).
function makeToc(blocks) {
  const t = Buffer.from([0x00, 0x12, 0x01, 0x01, 0x00, 0x14, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x14, 0xAA, 0x00, 0x00, 0x00, 0x00, 0x00]);
  if (process.env.XCC_TOC_DYN === '1') t.writeUInt32BE(blocks >>> 0, 16);
  else t.writeUInt32BE(0x1176E0, 16);
  return t;
}
// APCP SID-запрос для AVMP-сессии (тип 0x0102, последний байт=1 — по SDK)
const AVMP_SID_REQ = Buffer.from('41504350000000100102000000000001', 'hex');
const KVM_KEEPALIVE = beef(0x400, Buffer.alloc(8));
const KVM_CLOSE = beef(0xd8, Buffer.alloc(8));
const KVM_REQ_TEMP = beef(0x427, Buffer.alloc(8));

function avmp(type, flag, payload = Buffer.alloc(0)) {
  const h = Buffer.alloc(12);
  h.write('AVMP', 0, 'latin1');
  h.writeInt32BE(12 + payload.length, 4);
  h.writeUInt16BE(type & 0xffff, 8);
  h.writeUInt16BE(flag & 0xffff, 10);
  return Buffer.concat([h, payload]);
}
// VMAPCPRequest: 53B, proto=2(AVMP) major=1 minor=14, cap=TCP_CLEAR|SSL_ANON|0x200|0x400
function avmpSessionReq() {
  const b = Buffer.alloc(53);
  b.write('APCP', 0, 'latin1');
  b.writeInt32BE(53, 4);
  b.writeUInt16BE(0x0100, 8);
  b[12] = 2; b[13] = 1; b[14] = 14;
  b.writeUInt32BE(0x00000605, 16);
  b[20] = 32;
  // Харнесс SDK шлёт байты 21..52 нулями (без рандома) — делаем так же.
  if (process.env.XCC_SESSION_RANDOM === '1') for (let i = 21; i < 53; i++) b[i] = (Math.random() * 256) | 0;
  return b;
}
// VMAPCPReconnectSupportRequest: 68B (flags=0x0103, sessionId=0, keepalive 180/30)
// — его шлёт вьювер при bSupportReconnect; BMC может вести такие сессии иначе.
function avmpSessionReqReconnect() {
  const b = Buffer.alloc(68);
  b.write('APCP', 0, 'latin1');
  b.writeInt32BE(68, 4);
  b.writeUInt16BE(0x0100, 8);
  b.writeUInt16BE(0x0103, 10);
  b[12] = 2; b[13] = 1; b[14] = 14;
  b.writeUInt32BE(0x00000605, 16);         // capability (sessionId перезаписывается им же, как в SDK)
  b[20] = 32;
  for (let i = 21; i < 53; i++) b[i] = (Math.random() * 256) | 0;
  b.writeUInt16BE(20, 53);
  b.writeUInt16BE(180, 55);
  b.writeUInt16BE(30, 57);
  b.writeUInt32BE(0, 59);                  // sessionId
  return b;
}
// AVMP login V4 (0x0104) — SDK выбирает его, когда версия BMC из session
// response >= 1.14. Layout (payload): [u16 ulen][u16 64][u16 plen][u16 64+ulen]
// [32B gap][rip8][auth,port,cas,preempt][user][pass] — поля [2]/[6] абсолютные
// смещения user/pass во фрейме (SDK пишет payloadLen+12-ulen-plen = 64).
function avmpLoginV4(user, pass) {
  const u = Buffer.from(String(user), 'utf8');
  const pw = Buffer.from(String(pass), 'utf8');
  const pl = 52 + u.length + pw.length;
  const p = Buffer.alloc(pl);
  p.writeUInt16BE(u.length, 0);
  p.writeUInt16BE(pl + 12 - u.length - pw.length, 2);
  p.writeUInt16BE(pw.length, 4);
  p.writeUInt16BE(pl + 12 - pw.length, 6);
  if (process.env.XCC_PREEMPT === '1') p[51] = 0x01;
  u.copy(p, 52);
  pw.copy(p, 52 + u.length);
  return avmp(0x0104, 0, p);
}
// APCP OTP request (0x0103, 48B): [len=48][type][0][0][0x01] — SDK шлёт его после
// успешного логина при reconnect+secure; BMC может ждать его до запуска IO-моста.
function avmpOtpReq() {
  const b = Buffer.alloc(48);
  b.write('APCP', 0, 'latin1');
  b.writeInt32BE(48, 4);
  b.writeUInt16BE(0x0103, 8);
  b[14] = 0x01;
  return b;
}
// AVMP login V1 (0x0100): [ulen][user96][pass32][ripId8][auth,port,cas,preempt]
function avmpLogin(user, pass) {
  const p = Buffer.alloc(1 + 96 + 32 + 8 + 4);
  let o = 0;
  p[o++] = String(user).length;
  Buffer.from(String(user)).copy(p, o, 0, 96); o += 96;
  Buffer.from(String(pass)).copy(p, o, 0, 32); o += 32;
  o += 8;                 // ripId
  // Практика живого BMC: preempt=1 при живой KVM-сессии даёт status=8 (takeover
  // запрос). SDK формально ставит preempt=1, но наш BMC отвечает status=0 и без него.
  if (process.env.XCC_PREEMPT === '1') p[o + 3] = 0x01;
  return avmp(0x0100, 0, p);
}
// APCP heartbeat (SDK apcpHeartbeatRequest): 20B 'APCP' len=20 type=0x0400 + 8 нулей
const APCP_HB = (() => {
  const b = Buffer.alloc(20);
  b.write('APCP', 0, 'latin1');
  b.writeInt32BE(20, 4);
  b.writeUInt16BE(0x0400, 8);
  return b;
})();
// VDISK_REQUEST (map CD): blockSize, numBlocks, flags(RO), maxWrite, tocSize, TOC
function avmpMapCD(diskId, blocks, toc) {
  const p = Buffer.alloc(4 + 4 + 1 + 1 + 2 + 20);
  let o = 0;
  p.writeInt32BE(BS, o); o += 4;
  p.writeInt32BE(blocks, o); o += 4;
  p[o++] = 0x01; p[o++] = 0x00;
  p.writeUInt16BE(20, o); o += 2;
  toc.copy(p, o);
  return avmp(0x0210, diskId, p);
}

// Разбор потока фреймов: APCP (len i32@4) | AVMP (magic+len+type+flag) | BEEF
function splitFrames(buf, cb) {
  for (;;) {
    if (buf.length < 8) break;
    const magic = buf.slice(0, 4).toString('latin1');
    let total;
    if (magic === 'APCP' || magic === 'AVMP') total = buf.readInt32BE(4);
    else if (magic === 'BEEF') total = (buf[6] << 8) | buf[7];
    else { cb(null, buf); buf = Buffer.alloc(0); break; }
    if (total < 8 || buf.length < total) break;
    cb(magic, buf.slice(0, total));
    buf = buf.slice(total);
  }
  return buf;
}

export class XccMedia {
  // opts: { host, kvmPort, kvmUser, kvmPass, isoPath, liveConsole? }
  constructor(opts = {}, sdk = null) {
    this.opts = opts;
    this.sdk = sdk;
    this.cfg = { host: opts.host };
    this._closed = false;
    this._vm = null; this._kvm = null;
    this._vmBuf = Buffer.alloc(0); this._kvmBuf = Buffer.alloc(0);
    this._vmLoggedIn = false; this._mapped = false;
    this._fd = -1; this._size = 0; this._blocks = 0;
    this._reads = 0; this._bytes = 0;
    this._timers = [];
    this.via = null;
    this._rspDelay = Number(process.env.XCC_READ_DELAY_MS || 0);
  }

  _log(...a) { this.sdk?.log?.(`[xcc-media] ${a.join(' ')}`); }

  async start() {
    const { host, kvmPort = 3900, kvmUser, kvmPass, isoPath, liveConsole } = this.opts;
    if (!host || !isoPath) throw new Error('xcc-media: нет host/isoPath');
    this._fd = fs.openSync(isoPath, 'r');
    this._size = fs.fstatSync(this._fd).size;
    this._blocks = Math.ceil(this._size / BS);
    this._toc = makeToc(this._blocks);
    let temp;
    if (process.env.XCC_MEDIA_DIRECT === '1') {
      // Точный путь вендорского SDK-харнесса: AVMP-логин ПРЯМЫМИ кредитами,
      // без KVM-сессии и temp-кредов; сначала ws-проба (танец ws→wss по connType).
      this.via = 'direct';
      // Харнесс логинится НАСТОЯЩИМ пользователем XCC (Administrator), а не
      // temp-кредами KVM — используем directUser/directPass из конфига сервера.
      this._temp = { u: this.opts.directUser || kvmUser, pw: this.opts.directPass || kvmPass };
      await this._wsProbe(host, kvmPort);
    } else if (liveConsole && !liveConsole._closed) {
      temp = await liveConsole.requestTempCreds();
      this.via = 'console';
      this._temp = temp;
    } else {
      temp = await this._openKvm(host, kvmPort, kvmUser, kvmPass);
      this.via = 'own-kvm';
      this._temp = temp;
    }
    await this._openVm(host, kvmPort, temp);
    return true;
  }

  // ws:// проба: 53B sessionReq → session response (connType) → закрыть.
  // SDK при connType!=0 закрывает ws и заново открывает wss — повторяем.
  _wsProbe(host, port) {
    return new Promise((resolve) => {
      let ws;
      const done = () => { try { ws.close(); } catch {} resolve(); };
      try { ws = new WebSocket(`ws://${host}:${port}/`, [SUB], { handshakeTimeout: 6000 }); } catch { return resolve(); }
      const t = setTimeout(done, 6000);
      this._timers.push(t);
      ws.on('error', () => { clearTimeout(t); resolve(); });
      ws.on('open', () => ws.send(avmpSessionReq()));
      ws.on('message', () => { clearTimeout(t); done(); });
    });
  }

  // Своя KVM primary-сессия (когда живой консоли нет): setup→login→SID→0x427.
  _openKvm(host, port, user, pass) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${host}:${port}/`, [SUB], { rejectUnauthorized: false, handshakeTimeout: 10000 });
      this._kvm = ws;
      const clientRandom = 1 + Math.floor(Math.random() * 10000);
      let done = false;
      const fail = (e) => { if (!done) { done = true; reject(e); } };
      ws.on('error', (e) => fail(new Error('xcc-media: KVM WS: ' + String(e.message || e).slice(0, 120))));
      ws.on('close', () => fail(new Error('xcc-media: KVM-сессия закрыта до temp-кредов')));
      ws.on('open', () => ws.send(setupMsg(3)));
      let buf = Buffer.alloc(0);
      ws.on('message', (d) => {
        buf = splitFrames(Buffer.concat([buf, d]), (magic, m) => {
          if (magic === 'APCP') { ws.send(kvmLoginMsg(user, pass, clientRandom)); return; }
          const type = (m[4] << 8) | m[5];
          if (type === 0x8305) {
            const status = m.length > 8 ? m[8] : -1;
            if (status !== 0) { fail(new Error(`xcc-media: BMC отклонил KVM-логин (status=${status})`)); return; }
            ws.send(REQ_SID); ws.send(KVM_REQ_TEMP);
            return;
          }
          if (type === 0x8434) {
            const p = m.slice(8);
            const u = p.slice(0, 32).toString('latin1').split('\0')[0];
            const pw = p.slice(32, 64).toString('latin1').split('\0')[0];
            if (!done) {
              done = true;
              this._timers.push(setInterval(() => { try { ws.send(KVM_KEEPALIVE); } catch {} }, 15000));
              resolve({ u, pw });
            }
          }
        });
      });
      this._timers.push(setTimeout(() => fail(new Error('xcc-media: таймаут KVM/temp-кредов')), 20000));
    });
  }

  _openVm(host, port, temp) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${host}:${port}/`, [SUB], { rejectUnauthorized: false, handshakeTimeout: 10000 });
      this._vm = ws;
      // TX-тап (direct): первые 28 байт каждого исходящего фрейма — дифф с харнессом.
      const origSend = ws.send.bind(ws);
      ws.send = (b) => { try { if (this.via === 'direct' && this._reads < 12) this._log('TX', Buffer.from(b).subarray(0, 28).toString('hex')); } catch {} return origSend(b); };
      let settled = false;
      const fail = (e) => { if (!settled && !this._closed) { settled = true; reject(e); } };
      ws.on('error', (e) => fail(new Error('xcc-media: VM WS: ' + String(e.message || e).slice(0, 120))));
      ws.on('close', (c) => {
        if (!this._closed) this._log('VM-канал закрыт (' + c + ')');
        fail(new Error('xcc-media: VM-канал закрыт до маппинга (' + c + ')'));
      });
      ws.on('open', () => {
        const direct = this.via === 'direct';
        const use68 = !direct && process.env.XCC_VM_68 !== '0';
        ws.send(use68 ? avmpSessionReqReconnect() : avmpSessionReq());
        this._log('VM-канал открыт (sessionReq ' + (use68 ? '68B' : '53B') + (direct ? ', direct' : '') + ')');
      });
      this._timers.push(setTimeout(() => fail(new Error('xcc-media: таймаут AVMP-ритуала')), 25000));
      // Только APCP heartbeat (как харнесс); AVMP 0x0400 харнесс не шлёт вовсе.
      this._timers.push(setInterval(() => { try { if (ws.readyState === WebSocket.OPEN) ws.send(APCP_HB); } catch {} }, 15000));
      ws.on('message', (d) => {
        this._vmBuf = splitFrames(Buffer.concat([this._vmBuf, d]), (magic, m) => this._onVm(magic, m, ws, () => {
          if (!settled) { settled = true; resolve(true); }
        }, fail));
      });
    });
  }

  _onVm(magic, m, ws, onMapped, fail) {
    if (magic === 'APCP') {
      const atype = m.length >= 10 ? m.readUInt16BE(8) : -1;
      if (atype === 0x8103) this._log('APCP OTP_RESPONSE', m.toString('hex'));
      else if (this._vmLoggedIn && atype !== 0x8400) this._log('APCP msg 0x' + (atype >>> 0).toString(16), m.subarray(0, 24).toString('hex'));
      if (!this._vmLoggedIn) {
        if (atype !== 0x8102) {
          // session response: длина эхо-запрос (53B-запрос → 53B ответ,
          // 68B → 68B). Версия BMC: major=u8@12, minor=u8@13 (SDK: V4 login при
          // >=1.14; INVENTORY только при APCP version>=104).
          if (m.length >= 14) {
            this._bmcMajor = m[12]; this._bmcMinor = m[13];
            this._log('session resp len=' + m.length, 'major=' + this._bmcMajor, 'minor=' + this._bmcMinor, m.subarray(0, 24).toString('hex'));
          }
          if (process.env.XCC_INV === '1') { try { ws.send(apcpInventoryMsg()); this._log('INVENTORY отправлен'); } catch {} }
          const useV4 = this._bmcMajor >= 1 && this._bmcMinor >= 14 && process.env.XCC_LOGIN !== '1';
          this._log('login ' + (useV4 ? 'V4' : 'V1') + ' preempt=' + (process.env.XCC_PREEMPT === '1' ? 1 : 0));
          ws.send(useV4 ? avmpLoginV4(this._temp.u, this._temp.pw) : avmpLogin(this._temp.u, this._temp.pw));
        }
        return;
      }
      return;
    }
    const type = m.readUInt16BE(8), flag = m.readUInt16BE(10), p = m.slice(12);
    if (type === 0x8100) {
      const status = p[0];
      this._log('AVMP login status=', status);
      if (status === 8 && (this._loginTries = (this._loginTries || 0) + 1) <= 2) {
        // Слот занят: при preempt=1 BMC спрашивает takeover и закрывает сокет
        // (SDK тоже закрывает). Переподключаемся заново — как повтор Activate.
        this._log('takeover: слот занят (status=8), переподключение через 3 с (попытка ' + this._loginTries + ')');
        this._timers.push(setTimeout(() => {
          try { ws.close(); } catch {}
          if (!this._closed) this._openVm(this.opts.host, this.opts.kvmPort || 3900, this._temp).catch(() => {});
        }, 3000));
        return;
      }
      if (status !== 0) {
        fail(new Error(`xcc-media: AVMP-логин отклонён (status=${status}${status === 3 ? ' — VM-демон BMC занят/завис, нужен bmc-reset' : ''})`));
        return;
      }
      this._vmLoggedIn = true;
      ws.send(AVMP_SID_REQ);
      try { ws.send(APCP_HB); } catch {}   // харнесс шлёт heartbeat сразу после логина
      if (process.env.XCC_OTP === '1') { ws.send(avmpOtpReq()); this._log('OTP-запрос (0x0103) отправлен'); }
      if (this.via === 'direct') {
        // Ровно последовательность вендорского харнесса (по таймингам TX):
        // login → +0.4s NUM_LUN(0x0240) → +0.5s map(0x0210) → сразу GET_VDISK_INFO.
        this._timers.push(setTimeout(() => {
          try { if (ws.readyState === WebSocket.OPEN) ws.send(avmp(0x0240, 0, Buffer.from([0x00, 0x00, 0x01, 0x00]))); } catch {}
        }, 400));
        this._timers.push(setTimeout(() => {
          try {
            if (ws.readyState !== WebSocket.OPEN) return;
            if (!this._mapped) {
              this._mapped = true;
              ws.send(avmpMapCD(0, this._blocks, this._toc));
              this._log(`map CD: ${this._blocks} блоков (${this._size} Б), канал ${this.via}`);
              onMapped();
            }
            ws.send(avmp(0x0200, 0xFFFF));
          } catch {}
        }, 900));
        return;
      }
      ws.send(avmp(0x0200, 0xFFFF));   // GET_VDISK_INFO
      return;
    }
    if (type === 0x8200) {
      this._log('VDISK_INFO', p.subarray(0, 48).toString('hex'));
      // direct: map делает таймер по таймингам харнесса — здесь не дублируем.
      if (!this._mapped && this.via !== 'direct') {
        this._mapped = true;
        ws.send(avmp(0x0240, 0, Buffer.from([0x00, 0x00, 0x01, 0x00])));  // NUM_LUN: 1 CD
        ws.send(avmpMapCD(0, this._blocks, this._toc));
        // SET_ENABLE (0x0230): SDK-вьювер его НЕ шлёт вообще — оставляем только
        // по тумблеру XCC_SET_ENABLE=1 для экспериментов; по умолчанию точный SDK-путь.
        setTimeout(() => {
          try {
            if (ws.readyState === WebSocket.OPEN && process.env.XCC_SET_ENABLE === '1') {
              ws.send(avmp(0x0230, 0, Buffer.from([0x01])));
              this._log('SET_ENABLE отправлен');
              if (process.env.XCC_USB_RESET === '1') {
                setTimeout(() => {
                  try { if (ws.readyState === WebSocket.OPEN) { ws.send(avmp(0x0420, 0)); this._log('USB_RESET отправлен'); } } catch {}
                }, 1500);
              }
            }
          } catch {}
        }, 500);
        this._log(`map CD: ${this._blocks} блоков (${this._size} Б), канал ${this.via}`);
        onMapped();
      }
      return;
    }
    if (type === 0x8410) { this._log('DEVICE_STATUS', p.toString('hex')); return; }
    if (type === 0x8110) { ws.send(avmp(0x0120, 0, Buffer.from([0x00]))); return; }
    if (type === 0x8320) { ws.send(avmp(0x0320, flag, Buffer.concat([Buffer.alloc(4), this._toc]))); return; }
    if (type === 0x8240) { this._log('BMC снял диск (RELEASE)'); this._mapped = false; return; }
    if (type === 0x8300) {
      // Точная семантика вендорского SDK (подтверждена живым прогоном харнесса):
      // кадр 24 Б = [AVMP][len=24][type][flag=diskId][i32 start][i32 n][i32 bf];
      // devId — в flag заголовка. Ответ дробится на пакеты по bf блоков, в
      // заголовке каждого [start+n][блоков в пакете], данные от текущей
      // позиции; после всей пачки — CLIENT_STATUS 0x0410 (flag=0, 4 нуля).
      const start = p.readInt32BE(0);
      const n = p.readInt32BE(4);
      const bf = p.readInt32BE(8) > 0 ? p.readInt32BE(8) : n;
      const end = start + n;
      let pkts = 0;
      for (let pos = start; pos < end; pos += bf) {
        const cnt = Math.min(bf, end - pos);
        let avail = cnt;
        if (pos + avail > this._blocks) avail = Math.max(0, this._blocks - pos);
        const data = Buffer.alloc(avail * BS);
        if (avail > 0) { try { fs.readSync(this._fd, data, 0, avail * BS, pos * BS); } catch {} }
        const h = Buffer.alloc(8);
        h.writeInt32BE(end, 0);
        h.writeInt32BE(cnt, 4);
        this._reads++; this._bytes += data.length;
        const pkt = avmp(0x0300, flag, Buffer.concat([h, data]));
        if (this._rspDelay > 0) this._timers.push(setTimeout(() => { try { if (ws.readyState === WebSocket.OPEN) ws.send(pkt); } catch {} }, this._rspDelay));
        else { try { if (ws.readyState === WebSocket.OPEN) ws.send(pkt); } catch {} }
        pkts++;
      }
      const cs = avmp(0x0410, 0, Buffer.alloc(4));
      if (this._rspDelay > 0) this._timers.push(setTimeout(() => { try { if (ws.readyState === WebSocket.OPEN) ws.send(cs); } catch {} }, this._rspDelay + 5));
      else { try { if (ws.readyState === WebSocket.OPEN) ws.send(cs); } catch {} }
      if (this._reads <= 6 || this._reads % 100 === 0) this._log(`READ start=${start} n=${n} bf=${bf} → пакетов=${pkts} +CS (всего ${this._reads})`);
      return;
    }
    if (type !== 0x8101) this._log('AVMP msg 0x' + type.toString(16), 'flag=' + flag, p.length, p.length <= 32 ? p.toString('hex') : '');
  }

  stats() {
    // Общий контракт UI: bytes + bps (дельта между опросами, как в s4cmdir).
    const now = Date.now();
    const dt = now - (this._statsTs || now);
    const db = this._bytes - (this._statsBytes || 0);
    if (dt > 0) this._bps = Math.round((db / dt) * 1000);
    this._statsTs = now; this._statsBytes = this._bytes;
    return { reads: this._reads, bytes: this._bytes, bytesSent: this._bytes, bps: this._bps || 0, isoSize: this._size, mapped: this._mapped, via: this.via };
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    for (const t of this._timers) { clearTimeout(t); clearInterval(t); }
    // Сначала отдать VDISK_RELEASE и KVM close и только потом гасить сокеты:
    // мгновенный close теряет фрейм и BMC держит диск (следующий login = status 3).
    try { if (this._vm && this._vm.readyState === WebSocket.OPEN) { this._vm.send(avmp(0x0220, 0)); setTimeout(() => { try { this._vm.close(); } catch {} }, 400); } } catch {}
    if (this.via === 'own-kvm') {
      try { if (this._kvm && this._kvm.readyState === WebSocket.OPEN) { this._kvm.send(KVM_CLOSE); setTimeout(() => { try { this._kvm.close(); } catch {} }, 400); } } catch {}
    }
    if (this._fd >= 0) { try { fs.closeSync(this._fd); } catch {} this._fd = -1; }
  }
}
