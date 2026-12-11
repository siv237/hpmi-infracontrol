// ---- Аудит управления: консольные сессии и команды ------------------------
// Источник — GET /api/audit (sqlite audit): {id, tsOn, tsOff, serverId,
// serverName, kind, actor, actorType, ip, meta}. tsOff=null = сессия идёт.
const AU_KIND={console:'Консоль',power:'Питание','bmc-reset':'Сброс BMC',iso:'ISO'};
let auAll=[], auKindF='', auSrvF='', auDateF='';

function auTs(ts){ if(!ts)return '—'; try{ return new Date(ts).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'}); }catch{ return '—'; } }
function auDur(r){
  const ms=r.tsOff-r.tsOn;
  if(ms<60000)return '<1 мин';
  const m=Math.floor(ms/60000);
  if(m<60)return m+' мин';
  return Math.floor(m/60)+' ч '+(m%60)+' мин';
}
async function loadAudit(){
  const j=await api('/api/audit?limit=500',{_noKick:true});
  auAll=(j&&j.audit)||[];
  renderAudit();
}
function renderAudit(){
  const now=Date.now(), day=86400000;
  const names={}; (servers||[]).forEach(s=>{ names[s.id]=s.name||s.host; });
  const rows=auAll.filter(r=>{
    if(auKindF&&r.kind!==auKindF)return false;
    if(auSrvF&&r.serverId!==auSrvF)return false;
    if(auDateF&&r.tsOn<now-(+auDateF)*day)return false;
    return true;
  });
  $('auCount').textContent=rows.length;
  const f=$('auServer'); const cur=f.value; const m={};
  auAll.forEach(r=>{ if(r.serverId&&!m[r.serverId])m[r.serverId]=names[r.serverId]||r.serverName||r.serverId; });
  f.innerHTML='<option value="">Все серверы</option>'+Object.keys(m).sort((a,b)=>String(m[a]).localeCompare(String(m[b]))).map(k=>'<option value="'+esc(k)+'">'+esc(m[k])+'</option>').join('');
  f.value=m[cur]?cur:'';
  $('auRows').innerHTML=rows.length?rows.map(r=>{
    const who=esc(r.actor||'—')+(r.actorType==='token'?' <span style="color:var(--faint)">(API-токен)</span>':'');
    let res;
    if(!r.tsOff)res='<span style="color:var(--accent);font-weight:600">идёт · '+esc(auDur({tsOn:r.tsOn,tsOff:Date.now()}))+'</span>';
    else if(r.meta&&r.meta.interrupted)res='<span style="color:var(--red)">прервана (рестарт сервера)</span>';
    else if(r.kind==='console')res=esc(auDur(r));
    else res='—';
    let act=AU_KIND[r.kind]||r.kind;
    if(r.meta&&r.meta.action)act+=' · '+r.meta.action;
    if(r.meta&&r.meta.mode)act+=' · '+r.meta.mode;
    if(r.meta&&r.meta.op)act+=' · '+(r.meta.op==='mount'?'маунт':'размаунт');
    if(r.meta&&r.meta.iso)act+=' · '+r.meta.iso;
    return '<tr><td>'+esc(auTs(r.tsOn))+'</td>'
      +'<td>'+esc(act)+'</td>'
      +'<td>'+esc(r.serverName||names[r.serverId]||r.serverId||'—')+'</td>'
      +'<td>'+who+'</td>'
      +'<td>'+esc(r.ip||'—')+'</td>'
      +'<td>'+res+'</td></tr>';
  }).join(''):'<tr><td colspan="6" class="ov-empty">Записей нет</td></tr>';
}
function initAuditUI(){
  $('auKind').onchange=()=>{auKindF=$('auKind').value;renderAudit();};
  $('auServer').onchange=()=>{auSrvF=$('auServer').value;renderAudit();};
  $('auDate').onchange=()=>{auDateF=$('auDate').value;renderAudit();};
  $('auResetBtn').onclick=()=>{auKindF='';auSrvF='';auDateF='';$('auKind').value='';$('auDate').value='';renderAudit();};
  $('auRefreshBtn').onclick=()=>loadAudit();
}
initAuditUI();
