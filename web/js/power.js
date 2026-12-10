// ---- Вкладка «Питание»: статус chassis + управление -----------------------
// Статус — из БД (/api/ipmi/chassis, снимок опроса). Команды — POST
// /api/ipmi/power (admin): ipmitool chassis power on|off|cycle|reset|soft.
const PW_ACT = {
  on:    { label: 'Включить', confirm: false },
  soft:  { label: 'Выключить штатно (ACPI)', confirm: true },
  off:   { label: 'Выключить принудительно', confirm: true },
  reset: { label: 'Перезагрузить (Reset)', confirm: true },
  cycle: { label: 'Цикл питания', confirm: true },
};
const PW_FAULT_LABELS = { drive: 'Ошибка диска', cooling: 'Отказ охлаждения', intrusion: 'Вскрытие корпуса', powerFault: 'Неисправность питания' };
let pwBusy = false;

function renderPower(power, faults, ts) {
  const st = $('pwState'), info = $('pwInfo'), fl = $('pwFaults');
  if (!st) return;
  if (power === 'on') st.innerHTML = '<span class="pill on">Включен</span>';
  else if (power === 'off') st.innerHTML = '<span class="pill off">Выключен</span>';
  else st.innerHTML = '<span class="pill err">Нет данных</span>';
  if (info) info.textContent = ts ? ('· снимок ' + fmtDump(new Date(ts).toISOString())) : '';
  const f = faults || {};
  const bad = Object.entries(PW_FAULT_LABELS).filter(([k]) => f[k]).map(([, l]) => '<span class="pw-fault">' + esc(l) + '</span>');
  if (fl) fl.innerHTML = bad.length ? bad.join('') : '<span class="pw-ok">Неисправностей нет</span>';
}

async function loadPower(id) {
  if (!id) return;
  const j = await api('/api/ipmi/chassis?serverId=' + encodeURIComponent(id), { _noKick: true });
  if (id !== sel) return;
  if (!j || !j.ok) { renderPower(null); return; }
  renderPower(j.power, j.faults, j.ts);
}

async function sendPower(id, act) {
  if (pwBusy || !id) return;
  const meta = PW_ACT[act];
  if (meta.confirm && !confirm(meta.label + '?')) return;
  pwBusy = true;
  document.querySelectorAll('#pane-power .pw-btns .tool-btn').forEach((b) => b.disabled = true);
  try {
    const j = await api('/api/ipmi/power', { method: 'POST', body: JSON.stringify({ serverId: id, action: act }) });
    if (!j || !j.ok) { snack('Ошибка: ' + ((j && j.error) || 'нет ответа')); return; }
    snack(meta.label + ': команда отправлена');
    if (j.power) renderPower(j.power);
    // переход занимает секунды — обновим статус ещё раз
    setTimeout(() => { if (sel === id && tab === 'power') loadPower(id); }, 3000);
  } finally {
    pwBusy = false;
    document.querySelectorAll('#pane-power .pw-btns .tool-btn').forEach((b) => b.disabled = false);
  }
}

document.querySelectorAll('#pane-power .pw-btns .tool-btn').forEach((b) => {
  b.onclick = () => sendPower(sel, b.getAttribute('data-act'));
});
