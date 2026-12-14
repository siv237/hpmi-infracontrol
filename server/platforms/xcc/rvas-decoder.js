// RVAS-декодер XCC (PILOT4-видео). Внутри — вендорские файлы Avocent
// SDK_Pilot4 (rledecoder.js + decompressdvc.js, обфусцированные, ©2020
// Avocent), загружаемые в изолированный vm-sandbox со стабами DOM/Worker
// (проверено харнесом на живом потоке XCC). Порядок загрузки важен:
// decompressdvc.js определяет глобальный VideoModel, который использует
// rledecoder.js.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor');

function mk2d() {
  return {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData() {}, getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    drawImage() {}, clearRect() {}, fillRect() {}, save() {}, restore() {}, translate() {},
    scale() {}, setTransform() {}, measureText: () => ({ width: 0 }), fillText() {},
  };
}

// RGB555 (colorDepth=15, подтверждено на XCC) / 565 (16) / XRGB (24/32) ->
// канон 0x00RRGGBB.
function toCanonical(vd, colorDepth, out) {
  const n = vd.length;
  if (colorDepth === 15) {
    for (let i = 0; i < n; i++) {
      const v = vd[i];
      out[i] = (((v & 0x7c00) >>> 7) << 16) | (((v & 0x3e0) >>> 2) << 8) | ((v & 0x1f) << 3);
    }
  } else if (colorDepth === 16) {
    for (let i = 0; i < n; i++) {
      const v = vd[i];
      out[i] = (((v & 0xf800) >>> 8) << 16) | (((v & 0x7e0) >>> 3) << 8) | ((v & 0x1f) << 3);
    }
  } else {
    for (let i = 0; i < n; i++) out[i] = vd[i] & 0xffffff;
  }
}

export function createRvasDecoder() {
  const out = { width: 0, height: 0, pix: new Uint32Array(0), frames: 0, colorDepth: 0 };
  let onFrame = null;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, JSON,
    Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array,
    Uint32Array, Int32Array, Float32Array, ArrayBuffer, DataView,
    Array, Object, String, Number, Boolean, Error, RegExp, Function, Map, Set,
    isNaN, parseInt, parseFloat,
    importScripts: () => {},
    Worker: class { postMessage() {} addEventListener() {} terminate() {} },
    document: { createElement: () => ({ width: 0, height: 0, getContext: mk2d, style: {} }), getElementById: () => null },
  };
  sandbox.self = {
    addEventListener() {},
    postMessage: (m) => {
      if (!m) return;
      if (m.resType === 'resolution') {
        const w = m.x_resolution | 0, h = m.y_resolution | 0;
        if (w > 0 && h > 0 && (w !== out.width || h !== out.height)) {
          out.width = w; out.height = h; out.pix = new Uint32Array(w * h);
        }
      } else if (m.resType === 'rvasvideo' && m.videodata) {
        const vd = m.videodata;
        out.colorDepth = m.colorDepth | 0;
        if (!out.width && m.colorDepth) { /* разрешение придёт отдельным сообщением */ }
        if (out.width && out.height && vd.length === out.width * out.height) {
          // videodata — живой буфер модели: копируем СРАЗУ (после clearData
          // в нём остаётся мусор).
          toCanonical(vd, out.colorDepth, out.pix);
          out.frames++;
          onFrame?.(out);
        }
      }
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(DIR, 'decompressdvc.js'), 'utf8'), sandbox, { filename: 'decompressdvc.js' });
  vm.runInContext(fs.readFileSync(path.join(DIR, 'rledecoder.js'), 'utf8'), sandbox, { filename: 'rledecoder.js' });
  vm.runInContext('m_uiUpdateFrameInterval=0', sandbox);

  return {
    out,
    setFrameCallback(cb) { onFrame = cb; },
    // для тестов: имитировать сообщение модели (worker -> UI), как SDK
    postTestMessage(m) { sandbox.self.postMessage(m); },
    // payload — тело deadbeef/BEEF-фрейма видео-канала (без 8-байтного заголовка)
    feed(payload) {
      try {
        sandbox.__chunk = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
        vm.runInContext('m_videoPacketQueue.push(__chunk); __chunk=null', sandbox);
        vm.runInContext('receiveRVASDataBlock()', sandbox);
        // «UI-поток» подтверждает новое разрешение, иначе декодер встаёт
        vm.runInContext('if(m_videoModel) m_videoModel["setResolutionHasUpdated"](true)', sandbox);
        vm.runInContext('receiveRVASDataBlock()', sandbox);
      } catch (e) {
        return e;
      }
      return null;
    },
    reset() {
      try { vm.runInContext('m_videoPacketQueue=[]', sandbox); } catch {}
    },
  };
}
