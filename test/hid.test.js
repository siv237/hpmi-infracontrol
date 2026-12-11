import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textToHid } from '../server/hid.js';

const SW = [{ c: 226, d: true }, { c: 225, d: true }, { c: 225, d: false }, { c: 226, d: false }];

test('латиница/цифры — US-коды, раскладка не меняется', () => {
  const { steps, skipped, layout } = textToHid('ab01');
  assert.equal(skipped, '');
  assert.equal(layout, 'us');
  assert.deepEqual(steps, [
    { c: 4, d: true }, { c: 4, d: false },
    { c: 5, d: true }, { c: 5, d: false },
    { c: 39, d: true }, { c: 39, d: false },
    { c: 30, d: true }, { c: 30, d: false },
  ]);
});

test('верхний регистр — shift оборачивает нажатие', () => {
  const { steps } = textToHid('A');
  assert.deepEqual(steps, [
    { c: 225, d: true }, { c: 4, d: true }, { c: 4, d: false }, { c: 225, d: false },
  ]);
});

test('кириллица — коды ЙЦУКЕН с Alt+Shift на входе', () => {
  const { steps, skipped, layout } = textToHid('пит');
  assert.equal(skipped, '');
  assert.equal(layout, 'ru');
  // Alt+Shift, затем п(10) и(5) т(17)
  assert.deepEqual(steps.slice(0, 4), SW);
  assert.deepEqual(steps.slice(4), [
    { c: 10, d: true }, { c: 10, d: false },
    { c: 5, d: true }, { c: 5, d: false },
    { c: 17, d: true }, { c: 17, d: false },
  ]);
});

test('смешанный текст: "Привет, мир!" — две раскладки, переключения на границах', () => {
  const { steps, skipped, layout } = textToHid('Привет, мир!');
  assert.equal(skipped, '');
  assert.equal(layout, 'us'); // '!' в конце — возврат в US
  // Фазы: ru("Привет, мир") (запятая — русская, за раскладкой) -> us("!")
  const swCount = steps.filter((s) => s.c === 226 && s.d).length;
  assert.equal(swCount, 2, 'два переключения раскладки');
});

test('точка/запятая следуют за раскладкой: ru — физич. "/" (56), us — 55/54', () => {
  const ru = textToHid('да.', { startLayout: 'ru' });
  assert.ok(ru.steps.some((s) => s.c === 56));
  const us = textToHid('yes.', { startLayout: 'us' });
  assert.ok(us.steps.some((s) => s.c === 55));
  const ruComma = textToHid('да,', { startLayout: 'ru' });
  // запятая в ru = shift+56
  const i = ruComma.steps.findIndex((s) => s.c === 56 && s.d);
  assert.equal(ruComma.steps[i - 1].c, 225);
});

test('startLayout=ru: латиница сначала требует переключения в us', () => {
  const { steps, layout } = textToHid('ok', { startLayout: 'ru' });
  assert.deepEqual(steps.slice(0, 4), SW);
  assert.equal(layout, 'us');
});

test('команда как в жизни: echo hello world + Enter', () => {
  const { steps, skipped } = textToHid('echo hello world\n');
  assert.equal(skipped, '');
  assert.equal(steps.length, 34); // 17 символов * 2
  assert.deepEqual(steps.slice(-2), [{ c: 40, d: true }, { c: 40, d: false }]);
});

test('косая черта: us — физ. 56, ru — физ. 55 (клавиша «.»)', () => {
  const { steps, skipped, layout } = textToHid('/tmp/x');
  assert.equal(skipped, '');
  assert.equal(layout, 'us');
  assert.deepEqual(steps.slice(0, 2), [{ c: 56, d: true }, { c: 56, d: false }]);
  const ru = textToHid('/', { startLayout: 'ru' });
  assert.equal(ru.skipped, '');
  assert.deepEqual(ru.steps, [{ c: 55, d: true }, { c: 55, d: false }]);
});

test('parseCombo: базовые сочетания', async () => {
  const { parseCombo } = await import('../server/hid.js');
  assert.deepEqual(parseCombo('alt+shift'), [
    { c: 226, d: true }, { c: 225, d: true }, { c: 225, d: false }, { c: 226, d: false },
  ]);
  assert.deepEqual(parseCombo('Ctrl+Shift'), [
    { c: 224, d: true }, { c: 225, d: true }, { c: 225, d: false }, { c: 224, d: false },
  ]);
  assert.deepEqual(parseCombo('win+space'), [
    { c: 227, d: true }, { c: 44, d: true }, { c: 44, d: false }, { c: 227, d: false },
  ]);
  assert.equal(parseCombo('alt'), null);
  assert.equal(parseCombo('alt+alt2'), null);
  assert.equal(parseCombo(''), null);
});

test('switchSteps: кириллица переключается заданным сочетанием', async () => {
  const { textToHid, parseCombo } = await import('../server/hid.js');
  const sw = parseCombo('ctrl+shift');
  const { steps, layout } = textToHid('ы', { startLayout: 'us', switchSteps: sw });
  assert.equal(layout, 'ru');
  assert.deepEqual(steps.slice(0, 4), sw);
  // без switchSteps — прежний Alt+Shift
  const d = textToHid('ы', { startLayout: 'us' });
  assert.deepEqual(d.steps.slice(0, 4), [
    { c: 226, d: true }, { c: 225, d: true }, { c: 225, d: false }, { c: 226, d: false },
  ]);
});

test('неподдержанные символы — в skipped', () => {
  const { steps, skipped } = textToHid('€€€');
  assert.equal(steps.length, 0);
  assert.equal(skipped, '€');
});
