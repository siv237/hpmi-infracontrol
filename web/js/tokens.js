// ---- API-токены (страница «Пользователи», вкладка «API») ------------------
// Машинный доступ к /api/* по заголовку Authorization: Bearer ic_...
// без логина/пароля. Каждому токену: уровень (только чтение / управление /
// полный), привязка к конкретным машинам (пусто = весь парк), срок, отзыв.
// Секрет показывается ОДИН раз при создании/ротации — в хранилище только хэш.
const TK_LEVELS = { ro: 'Только чтение', rw: 'Чтение и управление', all: 'Полный доступ' };
const TK_LEVEL_CHIP = { ro: 'gray', rw: '', all: '' };
let tokens = [];
let editingTokenId = null;

function switchUserTab(name){
  document.querySelectorAll('#uTabs .tab').forEach(x=>x.classList.toggle('active',x.getAttribute('data-utab')===name));
  $('utab-users').style.display = name==='api'?'none':'';
  $('utab-api').style.display = name==='api'?'':'none';
  $('userAddBtn').style.display = name==='api'?'none':'';
  try{ localStorage.setItem('ui.utab',name); }catch{}
  if(name==='api') loadTokens();
}
document.addEventListener('click',(e)=>{
  const t=e.target.closest('#uTabs .tab'); if(t) switchUserTab(t.getAttribute('data-utab'));
});

async function loadTokens(){
  const j=await api('/api/tokens');
  if(j.okResp===false) return;
  tokens=j.tokens||[];
  $('tokenCount').textContent=tokens.length;
  renderTokens();
}

function tkFmtDate(s){
  if(!s) return '—';
  try{ return new Date(s).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'}); }catch{ return s; }
}
function tkFmtShort(s){
  if(!s) return '';
  try{ return new Date(s).toLocaleDateString('ru-RU',{day:'2-digit',month:'2-digit',year:'2-digit'}); }catch{ return s; }
}

function renderTokens(){
  const t=$('tokenTable');
  const admin=isAdmin();
  let html='<tr><td class="k" style="width:26%;color:var(--muted)">Токен</td><td class="k" style="width:13%;color:var(--muted)">Права</td><td class="k" style="width:9%;color:var(--muted)">Машины</td><td class="k" style="width:34%;color:var(--muted)">Использование</td>'+(admin?'<td class="k" style="width:18%;color:var(--muted)"></td>':'')+'</tr>';
  if(!tokens.length) html+='<tr><td colspan="5" style="color:var(--faint)">Токенов пока нет. Создайте токен для агента или скрипта.</td></tr>';
  const now=Date.now();
  const nameOf=(id)=>{ const s=servers.find(x=>x.id===id); return s?(s.name||s.host):id; };
  tokens.forEach(tk=>{
    const expired=tk.expiresAt && new Date(tk.expiresAt).getTime()<now;
    const lvlChip=expired?'red':(TK_LEVEL_CHIP[tk.level]!==undefined?TK_LEVEL_CHIP[tk.level]:'gray');
    const lvlTxt=expired?'Срок истёк':(TK_LEVELS[tk.level]||tk.level);
    const lvlStyle=lvlChip===''?'style="background:var(--accent-bg);color:var(--accent);display:inline-flex;white-space:nowrap"':'style="display:inline-flex;white-space:nowrap"';
    const n=tk.servers?tk.servers.length:0;
    const machines=n?(n+' '+((n%10===1&&n%100!==11)?'машина':(n%10>=2&&n%10<=4&&(n%100<12||n%100>=15))?'машины':'машин')):'все';
    const tip=n?' title="'+esc(tk.servers.map(nameOf).join(', '))+'"':'';
    const meta=(tk.lastUsedAt?'использован '+esc(tkFmtDate(tk.lastUsedAt))+(tk.lastUsedIp?' · '+esc(tk.lastUsedIp):''):'ещё не использовался')
      +' · создан '+esc(tkFmtShort(tk.createdAt))+(tk.expiresAt?' · до '+esc(tkFmtShort(tk.expiresAt)):'');
    html+='<tr>'
      +'<td><div style="font-weight:600">'+esc(tk.name)+(tk.enabled?'':' <span class="chip red" style="display:inline-flex;height:18px;font-size:11px">выключен</span>')+'</div><div class="sub" style="font-family:monospace;font-size:11.5px">'+esc(tk.prefix||'')+'</div></td>'
      +'<td><span class="chip '+lvlChip+'" '+lvlStyle+'>'+esc(lvlTxt)+'</span></td>'
      +'<td'+tip+'>'+esc(machines)+'</td>'
      +'<td><div style="white-space:nowrap;font-size:12.5px">'+esc(meta)+'</div></td>'
      +(admin?'<td><div class="row-actions"><button class="tool-btn" data-tkedit="'+tk.id+'">Изменить</button><button class="tool-btn" data-tkrot="'+tk.id+'" title="Выдать новый секрет, старый перестанет работать">Ротация</button><button class="tool-btn danger" data-tkdel="'+tk.id+'">Удалить</button></div></td>':'')
      +'</tr>';
  });
  t.innerHTML=html;
  t.querySelectorAll('[data-tkedit]').forEach(b=>b.onclick=()=>openTokenDlg(tokens.find(x=>x.id===b.getAttribute('data-tkedit'))));
  t.querySelectorAll('[data-tkrot]').forEach(b=>b.onclick=()=>rotateToken(b.getAttribute('data-tkrot')));
  t.querySelectorAll('[data-tkdel]').forEach(b=>b.onclick=()=>delToken(b.getAttribute('data-tkdel')));
}

function fillTokenServers(selIds){
  const sel=$('tk_servers');
  const set=new Set(selIds||[]);
  sel.innerHTML=servers.map(s=>'<option value="'+esc(s.id)+'"'+(set.has(s.id)?' selected':'')+'>'+esc(s.name||s.host)+'</option>').join('');
  if(!servers.length) sel.innerHTML='<option value="">(нет серверов)</option>';
}

function openTokenDlg(tk){
  editingTokenId=tk?tk.id:null;
  $('tokenModalTitle').textContent=tk?'Изменить токен':'Новый API-токен';
  $('tk_name').value=tk?(tk.name||''):'';
  $('tk_level').value=tk?(tk.level||'ro'):'ro';
  $('tk_days').value='';
  $('tk_daysWrap').style.display=tk?'none':'';
  $('tk_enWrap').style.display=tk?'':'none';
  $('tk_en').checked=tk?!!tk.enabled:true;
  fillTokenServers(tk?tk.servers:[]);
  $('tokenModalBack').classList.add('show');
  setTimeout(()=>$('tk_name').focus(),50);
}
$('tokenAddBtn').onclick=()=>openTokenDlg(null);
$('tkDlgCancel').onclick=()=>$('tokenModalBack').classList.remove('show');
$('tokenModalBack').onclick=(ev)=>{ if(ev.target===$('tokenModalBack')) $('tokenModalBack').classList.remove('show'); };
$('tkDlgSave').onclick=async(e)=>{
  e.preventDefault();
  const name=$('tk_name').value.trim();
  if(!name){ snack('Укажите название токена'); return; }
  const cfg={ name, level:$('tk_level').value, servers:[...$('tk_servers').selectedOptions].map(o=>o.value) };
  if(!editingTokenId){ const d=parseInt($('tk_days').value,10); if(d>0) cfg.expiresInDays=d; }
  else cfg.enabled=$('tk_en').checked;
  const j=editingTokenId
    ?await api('/api/tokens/'+encodeURIComponent(editingTokenId),{method:'PUT',body:JSON.stringify(cfg)})
    :await api('/api/tokens',{method:'POST',body:JSON.stringify(cfg)});
  if(j.okResp===false) return;
  $('tokenModalBack').classList.remove('show');
  if(j.secret) showTokenOnce(j.secret); else snack('Сохранено');
  await loadTokens();
};

async function rotateToken(id){
  const tk=tokens.find(x=>x.id===id);
  if(!confirm('Выдать новый секрет токену «'+(tk?tk.name:id)+'»?\nСтарый секрет перестанет работать немедленно.')) return;
  const j=await api('/api/tokens/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify({rotate:true})});
  if(j.okResp===false) return;
  if(j.secret) showTokenOnce(j.secret);
  await loadTokens();
}

async function delToken(id){
  const tk=tokens.find(x=>x.id===id);
  if(!confirm('Удалить токен «'+(tk?tk.name:id)+'»? Все, кто им пользуется, потеряют доступ сразу.')) return;
  const j=await api('/api/tokens/'+encodeURIComponent(id),{method:'DELETE'});
  if(j.okResp===false){ snack(j.error||'Не удалось удалить'); return; }
  snack('Токен удалён');
  await loadTokens();
}

function showTokenOnce(secret){
  $('tkOnceValue').value=secret;
  $('tokenOnceBack').classList.add('show');
}
$('tkOnceCopy').onclick=async()=>{
  const v=$('tkOnceValue').value;
  try{ await navigator.clipboard.writeText(v); snack('Скопировано'); }
  catch{ $('tkOnceValue').select(); document.execCommand('copy'); snack('Скопировано'); }
};
$('tkOnceClose').onclick=()=>$('tokenOnceBack').classList.remove('show');
$('tokenOnceBack').onclick=(ev)=>{ if(ev.target===$('tokenOnceBack')) $('tokenOnceBack').classList.remove('show'); };
