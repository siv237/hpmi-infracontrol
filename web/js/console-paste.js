// Вставка текста в консоль потоком: текст (например, конфиг) набирается
// внутри гостевой консоли через POST /api/text чанками — с прогрессом,
// паузой и остановкой. Серверный конвертер сам следит за раскладкой
// (кириллица/латиница), состояние раскладки хранится на сессии.
let pasteState = { running: false, paused: false, stopped: false, pos: 0, total: 0 };

function pasteSetUi(running) {
  $('pasteSendBtn').disabled = running;
  $('pasteText').disabled = running;
  $('pastePauseBtn').disabled = !running;
  $('pasteStopBtn').disabled = !running;
  $('pastePauseBtn').textContent = pasteState.paused ? 'Продолжить' : 'Пауза';
}

function pasteProgress() {
  const pct = pasteState.total ? Math.round(pasteState.pos * 100 / pasteState.total) : 0;
  $('pasteBar').style.width = pct + '%';
  $('pasteCount').textContent = pasteState.pos + ' / ' + pasteState.total + ' симв.' + (pasteState.paused ? ' · пауза' : '');
}

async function pasteSend() {
  const token = curToken();
  if (!token) { snack('Сначала подключитесь к консоли'); return; }
  let text = $('pasteText').value;
  if (!text) { snack('Пустой текст'); return; }
  if ($('pasteEnter').checked && !text.endsWith('\n')) text += '\n';
  const combo = $('pasteCombo').value.trim();
  const chars = Array.from(text);
  const delay = Math.max(5, Math.min(200, Number($('pasteSpeed').value) || 25));
  pasteState = { running: true, paused: false, stopped: false, pos: 0, total: chars.length };
  pasteSetUi(true); pasteProgress();
  const CHUNK = 24;
  while (pasteState.pos < chars.length) {
    if (pasteState.stopped) break;
    if (pasteState.paused) { await new Promise((r) => setTimeout(r, 150)); continue; }
    const chunk = chars.slice(pasteState.pos, pasteState.pos + CHUNK).join('');
    let j = null;
    try {
      const r = await fetch('/api/text', {
        method: 'POST',
        headers: sessionHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ token, text: chunk, wait: true, delay, ...(combo ? { switch: combo } : {}) }),
      });
      j = await r.json();
    } catch { j = null; }
    if (!j || !j.ok) {
      snack('Вставка прервана: ' + ((j && j.error) || 'нет сессии консоли'));
      pasteState.stopped = true;
      break;
    }
    pasteState.pos += chunk.length;
    pasteProgress();
  }
  pasteState.running = false;
  pasteSetUi(false);
  if (!pasteState.stopped) snack('Текст вставлен (' + pasteState.pos + ' симв.)');
  else pasteProgress();
}

$('pasteSendBtn').onclick = () => pasteSend();
$('pastePauseBtn').onclick = () => {
  pasteState.paused = !pasteState.paused;
  pasteSetUi(true);
  pasteProgress();
};
$('pasteStopBtn').onclick = () => {
  pasteState.stopped = true;
  pasteState.paused = false;
};
