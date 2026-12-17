// RFB-клиент для замера трафика: wss://host/vnc?token=...
// Считает байты и кодировки входящих обновлений за N секунд.
import WebSocket from 'ws';
import { readFileSync } from 'fs';

const host = process.argv[2];
const token = process.argv[3];
const secs = Number(process.argv[4] || 20);
const useRRE = process.argv[5] !== 'raw';

const ws = new WebSocket(`wss://${host}/vnc?token=${token}`, ['binary'], { rejectUnauthorized: false });
let buf = Buffer.alloc(0);
let phase = 'version';
let total = 0, updates = 0, rawBytes = 0, rreBytes = 0, rreCount = 0, rawCount = 0;
const t0 = Date.now();

ws.on('open', () => console.log('OPEN'));
ws.on('error', (e) => console.log('ERR', e.message));
ws.on('close', (c, r) => console.log('CLOSE', c, String(r)));
ws.on('message', (m) => {
  const mm = Buffer.isBuffer(m) ? m : Buffer.from(m);
  total += mm.length;
  buf = Buffer.concat([buf, mm]);
  for (;;) {
    if (phase === 'version') {
      if (buf.length < 12) return; buf = buf.subarray(12);
      ws.send(Buffer.from('RFB 003.008\n', 'ascii')); phase = 'sectypes'; continue;
    }
    if (phase === 'sectypes') {
      if (buf.length < 1) return;
      const n = buf[0];
      if (buf.length < 1 + n) return; buf = buf.subarray(1 + n);
      ws.send(Buffer.from([1])); phase = 'secresult'; continue;
    }
    if (phase === 'secresult') {
      if (buf.length < 4) return; buf = buf.subarray(4);
      ws.send(Buffer.from([1])); phase = 'init'; continue; // shared-flag
    }
    if (phase === 'init') {
      if (buf.length < 24) return;
      const w = buf.readUInt16BE(0), h = buf.readUInt16BE(2);
      console.log('ServerInit', w + 'x' + h);
      buf = buf.subarray(24 + buf.readUInt32BE(20));
      // как noVNC: сначала SetPixelFormat 32/24 shifts 16/8/0
      const pf = Buffer.alloc(20); pf[0] = 0; pf[4] = 32; pf[5] = 24; pf[7] = 1;
      pf.writeUInt16BE(255, 8); pf.writeUInt16BE(255, 10); pf.writeUInt16BE(255, 12);
      pf[14] = 16; pf[15] = 8; pf[16] = 0;
      ws.send(pf);
      const encs = useRRE ? [-314, 2, 0] : [0];
      const se = Buffer.alloc(4 + encs.length * 4);
      se[0] = 2; se.writeUInt16BE(encs.length, 2);
      encs.forEach((e, i) => se.writeInt32BE(e, 4 + i * 4));
      ws.send(se);
      const req = Buffer.alloc(10); req[0] = 3; req[1] = 0;
      ws.send(req);
      phase = 'ready'; continue;
    }
    // FBU: [0][pad][n u16] then rects
    if (buf.length < 4) return;
    if (buf[0] !== 0) { console.log('msg type', buf[0]); buf = buf.subarray(1); continue; }
    const n = buf.readUInt16BE(2);
    let o = 4, rre = 0, raw = 0, ok = true, maxR = '';
    for (let i = 0; i < n; i++) {
      if (buf.length < o + 12) { ok = false; break; }
      const W = buf.readUInt16BE(o + 4), H = buf.readUInt16BE(o + 6), enc = buf.readInt32BE(o + 8);
      if (W * H > 10000) maxR += `${buf.readUInt16BE(o)}x${buf.readUInt16BE(o + 2)} ${W}x${H} `;
      o += 12;
      if (enc === -223) continue;
      if (enc === 0) { const sz = W * H * 4; if (buf.length < o + sz) { ok = false; break; } o += sz; raw += sz; rawCount++; }
      else if (enc === 2) {
        if (buf.length < o + 8) { ok = false; break; }
        const nr = buf.readUInt32BE(o + 4); const sz = 8 + nr * 12;
        if (buf.length < o + sz) { ok = false; break; }
        o += sz; rre += sz; rreCount++;
      } else { console.log('unknown enc', enc); ok = false; break; }
    }
    if (!ok) return;
    buf = buf.subarray(o);
    updates++; rawBytes += raw; rreBytes += rre;
    console.log(`upd#${updates} rects=${n} raw=${(raw / 1024).toFixed(0)}K rre=${(rre / 1024).toFixed(0)}K ${maxR}@${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
});

// re-arm как у noVNC: инкрементальные запросы в фоне
setInterval(() => {
  if (phase === 'ready' && ws.readyState === 1) {
    const req = Buffer.alloc(10); req[0] = 3; req[1] = 1;
    ws.send(req);
  }
}, 200);
// принудительный полный перерис на 3-й секунде (как resize/возврат вкладки)
setTimeout(() => {
  if (phase === 'ready' && ws.readyState === 1) {
    const req = Buffer.alloc(10); req[0] = 3; req[1] = 0;
    ws.send(req);
    console.log('>> non-incremental FBUR отправлен');
  }
}, 3000);

setTimeout(() => {
  const dt = (Date.now() - t0) / 1000;
  console.log(`rre=${useRRE} за ${dt.toFixed(0)}с: всего ${(total / 1024).toFixed(0)} КиБ (${(total * 8 / dt / 1000).toFixed(0)} кбит/с), обновлений ${updates}, raw-прямоугольников ${rawCount} (${(rawBytes / 1024).toFixed(0)} КиБ), rre ${rreCount} (${(rreBytes / 1024).toFixed(0)} КиБ)`);
  ws.close(); process.exit(0);
}, secs * 1000);
