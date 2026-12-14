// Самотест модуля xcc (без сети): чистый матч проб на фикстурах живых
// страниц + загрузка RVAS-декодера (vendor в vm-sandbox) и RGB555->канон.
// Запуск: node --test server/platforms/xcc/test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchXcc } from './probe.js';
import { createRvasDecoder } from './rvas-decoder.js';

const XCC_ROOT = `<html ng-app="IMM3-Main"><head><title>XClarity Controller</title></head>
<body><script src="/www/scripts/app.min.js"></script></body></html>`;
const XCC_TITLE_ONLY = `<html><head><title>Lenovo XClarity Controller</title></head><body/></html>`;
const OLD_IMM = `<html><head><title>IBM Integrated Management Module</title></head>
<body><script src="/designs/imm/ibmdojo/dojo.js"></script></body></html>`;
const IRMC_S4 = `<html><head><title>Fujitsu iRMC S4</title></head><body>ServerView</body></html>`;

test('xcc.matchXcc: матчит XCC/IMM3, НЕ матчит старый IMM и iRMC', () => {
  assert.equal(matchXcc(200, XCC_ROOT), true);
  assert.equal(matchXcc(200, XCC_TITLE_ONLY), true);
  assert.equal(matchXcc(200, OLD_IMM), false);
  assert.equal(matchXcc(200, IRMC_S4), false);
  assert.equal(matchXcc(401, XCC_ROOT), false);
  assert.equal(matchXcc(200, ''), false);
});

test('xcc.rvas: декодер загружается (vendor в vm), reset/feed не кидают', () => {
  const d = createRvasDecoder();
  assert.equal(d.out.frames, 0);
  assert.equal(d.feed(new Uint8Array(0)), null);
  d.reset();
  d.feed(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x00]));
});

test('xcc.rvas: resolution-сообщение аллоцирует канон-буфер', () => {
  const d = createRvasDecoder();
  // постим сообщение модели напрямую, как это делает «UI-поток» SDK
  d.postTestMessage({ resType: 'resolution', x_resolution: 64, y_resolution: 32 });
  assert.equal(d.out.width, 64);
  assert.equal(d.out.height, 32);
  assert.equal(d.out.pix.length, 64 * 32);
  // кадр RGB555: 0xFFFF (все 1) -> R=(0x7c00>>>7)<<16=0xF80000, G=0xF800, B=0xF8
  const frame = new Uint32Array(64 * 32).fill(0xffff);
  d.postTestMessage({ resType: 'rvasvideo', videodata: frame, colorDepth: 15 });
  assert.equal(d.out.frames, 1);
  assert.equal(d.out.pix[0], 0xf8f8f8); // канон 0x00RRGGBB
});
