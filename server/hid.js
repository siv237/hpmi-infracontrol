// Конвертер текста в последовательность USB HID-событий.
// Чистый модуль — юнит-тестуется (test/hid.test.js). Используется ядром в
// POST /api/text: агент присылает строку (хоть смешанную латиницу/кириллицу),
// сервер сам раскладывает её в нажатия:
//   - латиница/цифры/символы — US-раскладка, shift для регистра;
//   - кириллица — коды физической раскладки ЙЦУКЕН;
//   - при смене скрипта вставляется Alt+Shift (226+225) — переключение
//     раскладки гостя; итоговая раскладка возвращается в ответе и хранится
//     ядром на сессию (sess.hidLayout), чтобы следующий вызов был в фазе.
// Точка/запятая/косая черта «следуют» за текущей раскладкой (в ru — на
// физической '/': '.' без shift, ',' с shift; '/' — на физической '.').
// Коды — стандартные HID Usage ID (boot keyboard).

const SHIFT_L = 225;
const ALT_L = 226;
// Alt+Shift — переключение раскладки в госте (Linux/Windows по умолчанию).
const LAYOUT_SWITCH = [
  { c: ALT_L, d: true }, { c: SHIFT_L, d: true },
  { c: SHIFT_L, d: false }, { c: ALT_L, d: false },
];

// Разбор сочетания-переключателя вида «alt+shift», «ctrl+shift», «win+space»:
// модификаторы (ctrl/shift/alt/win) + опциональная обычная клавиша.
// Возвращает массив шагов press...release...reverse или null (некорректно).
const COMBO_MODS = { ctrl: 224, shift: 225, alt: 226, win: 227, super: 227 };
const COMBO_KEYS = {
  space: 44, tab: 43, esc: 41, enter: 40, '`': 53,
  ...Object.fromEntries('abcdefghijklmnopqrstuvwxyz'.split('').map((c, i) => [c, 4 + i])),
  ...Object.fromEntries('1234567890'.split('').map((c, i) => [c, 30 + i])),
};
export function parseCombo(str) {
  const parts = String(str || '').toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 4) return null;
  const mods = [];
  let key = null;
  for (const p of parts) {
    if (COMBO_MODS[p] !== undefined) { if (!mods.includes(COMBO_MODS[p])) mods.push(COMBO_MODS[p]); continue; }
    if (key === null && COMBO_KEYS[p] !== undefined) { key = COMBO_KEYS[p]; continue; }
    return null;
  }
  if (!mods.length && key === null) return null;
  if (key === null && mods.length < 2) return null; // голый модификатор — не переключатель
  const steps = [];
  for (const m of mods) steps.push({ c: m, d: true });
  if (key !== null) steps.push({ c: key, d: true }, { c: key, d: false });
  for (let i = mods.length - 1; i >= 0; i--) steps.push({ c: mods[i], d: false });
  return steps;
}

// Нейтральные клавиши: одинаковы в обеих раскладках — раскладку не меняют.
const NEUTRAL = { ' ': 44, '\n': 40, '\r': 40, '\t': 43 };
// US-символы (в ru-режиме дают другое — переключаем в US).
const US_SYM = { '-': 45, '=': 46, '[': 47, ']': 48, '\\': 49, ';': 51, "'": 52, '`': 53, '/': 56 };
const US_SHIFTED = {
  '!': 30, '@': 31, '#': 32, '$': 33, '%': 34, '^': 35, '&': 36, '*': 37, '(': 38, ')': 39,
  '_': 45, '+': 46, '{': 47, '}': 48, '|': 49, ':': 51, '"': 52, '~': 53, '<': 54, '>': 55, '?': 56,
};
// Кириллица -> физическая клавиша (ЙЦУКЕН), строчные.
const RU = {
  'й': 20, 'ц': 26, 'у': 8, 'к': 21, 'е': 23, 'н': 28, 'г': 24, 'ш': 12, 'щ': 18, 'з': 19, 'х': 47, 'ъ': 48,
  'ф': 4, 'ы': 22, 'в': 7, 'а': 9, 'п': 10, 'р': 11, 'о': 13, 'л': 14, 'д': 15, 'ж': 51, 'э': 52,
  'я': 29, 'ч': 27, 'с': 6, 'м': 25, 'и': 5, 'т': 17, 'ь': 16, 'б': 54, 'ю': 55, 'ё': 53,
};

function pressRelease(code, shift) {
  const out = [];
  if (shift) out.push({ c: SHIFT_L, d: true });
  out.push({ c: code, d: true }, { c: code, d: false });
  if (shift) out.push({ c: SHIFT_L, d: false });
  return out;
}

// Требуемая раскладка: 'ru' | 'us' | null (нейтральна/следует за текущей) | undefined (нет)
function charLayout(ch) {
  if (NEUTRAL[ch] !== undefined || ch === '.' || ch === ',' || ch === '/') return null;
  if (/[а-яёА-ЯЁ]/.test(ch)) return 'ru';
  if (/[a-zA-Z0-9]/.test(ch) || US_SYM[ch] !== undefined || US_SHIFTED[ch] !== undefined) return 'us';
  return undefined;
}

// Текст -> { steps, skipped, layout } (layout — раскладка после набора).
// switchSteps — сочетание переключения раскладки (parseCombo), по умолчанию Alt+Shift.
export function textToHid(text, { startLayout = 'us', switchSteps = null } = {}) {
  let layout = startLayout === 'ru' ? 'ru' : 'us';
  const SWITCH = switchSteps && switchSteps.length ? switchSteps : LAYOUT_SWITCH;
  const steps = [];
  const skipped = [];
  for (const ch of String(text ?? '')) {
    const need = charLayout(ch);
    if (need === undefined) { skipped.push(ch); continue; }
    if (need && need !== layout) { steps.push(...SWITCH); layout = need; }
    if (NEUTRAL[ch] !== undefined) { steps.push(...pressRelease(NEUTRAL[ch], false)); continue; }
    if (ch === '.') { steps.push(...pressRelease(layout === 'ru' ? 56 : 55, false)); continue; }
    if (ch === ',') { steps.push(...pressRelease(layout === 'ru' ? 56 : 54, layout === 'ru')); continue; }
    if (ch === '/') { steps.push(...pressRelease(layout === 'ru' ? 55 : 56, false)); continue; }
    if (layout === 'ru') {
      const code = RU[ch.toLowerCase()];
      if (code === undefined) { skipped.push(ch); continue; }
      steps.push(...pressRelease(code, ch === ch.toUpperCase() && ch !== ch.toLowerCase()));
    } else if (ch >= 'a' && ch <= 'z') steps.push(...pressRelease(4 + ch.charCodeAt(0) - 97, false));
    else if (ch >= 'A' && ch <= 'Z') steps.push(...pressRelease(4 + ch.charCodeAt(0) - 65, true));
    else if (ch >= '1' && ch <= '9') steps.push(...pressRelease(30 + ch.charCodeAt(0) - 49, false));
    else if (ch === '0') steps.push(...pressRelease(39, false));
    else if (US_SYM[ch] !== undefined) steps.push(...pressRelease(US_SYM[ch], false));
    else if (US_SHIFTED[ch] !== undefined) steps.push(...pressRelease(US_SHIFTED[ch], true));
    else skipped.push(ch);
  }
  return { steps, skipped: [...new Set(skipped)].join(''), layout };
}
