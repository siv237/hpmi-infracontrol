// Вход XCC/IMM3: POST /api/login (JSON) -> Bearer access_token + cookie
// _csrf_token; затем POST /api/providers/rp_cred -> ОДНОРАЗОВЫЕ временные
// креды KVM (живут коротко, резервируют слот). Креды получают непосредственно
// перед createConsole — повторный вход обязателен на каждый реконнект.
import https from 'node:https';
import { permissiveTlsOptions } from '../../sdk/net.js';

function req(host, method, path, { body, headers, timeout = 14000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({ 'User-Agent': 'Mozilla/5.0' }, headers || {});
    const tls = Object.assign({}, permissiveTlsOptions(), { rejectUnauthorized: false });
    const q = https.request(Object.assign({ host, port: 443, path, method, timeout, headers: h }, tls), (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(ch).toString('utf8');
        let json = null;
        try { json = JSON.parse(txt); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, txt });
      });
      res.on('error', reject);
    });
    q.on('error', reject);
    q.setTimeout(timeout, () => { q.destroy(); reject(new Error('xcc: таймаут ' + path)); });
    if (body) q.write(body);
    q.end();
  });
}

export async function xccLogin(host, username, password) {
  const r = await req(host, 'POST', '/api/login', {
    body: JSON.stringify({ username, password }),
    headers: { 'Content-Type': 'application/json' },
  });
  if (r.status !== 200 || !r.json?.access_token) {
    throw new Error(`xcc: логин XCC не принят (HTTP ${r.status}) — проверьте учётку XCC (LXCA managed auth переопределяет локальный пароль)`);
  }
  const cookies = (r.headers['set-cookie'] || []).map((c) => c.split(';')[0]);
  const csrf = (cookies.find((c) => c.startsWith('_csrf_token=')) || '').split('=').slice(1).join('=');
  return { token: r.json.access_token, cookie: cookies.join('; '), csrf };
}

// Временные KVM-креды Remote Presence. Preempt — по политике rp_session
// (если слот занят призраком/кем-то — вытесняем).
export async function fetchRpc(h, host) {
  const sess = await req(host, 'GET', '/api/providers/rp_session', { headers: h });
  const timeout = sess.json?.timeout || 60;
  const enabled = !!sess.json?.enabled;
  const r = await req(host, 'POST', '/api/providers/rp_cred', {
    headers: h,
    body: JSON.stringify({ Preempt: enabled, PreemptTimeout: timeout + 10 }),
  });
  if (!r.json || r.json.return !== 0 || !r.json.username) {
    throw new Error(`xcc: rp_cred вернул ${r.json ? r.json.return : 'HTTP ' + r.status} (KVM-слот занят или политика запрещает)`);
  }
  return { kvmUser: String(r.json.username), kvmPass: String(r.json.password) };
}

export default async function login(cfg, sdk) {
  const host = cfg.host;
  const sess = await xccLogin(host, cfg.username || '', cfg.password || '');
  const h = {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + sess.token,
    'X-XSRF-TOKEN': sess.csrf,
    'Cookie': sess.cookie,
  };
  const rpc = await fetchRpc(h, host);
  sdk?.log?.(`[xcc] сессия XCC получена, временные KVM-креды выданы`);
  return { host, token: sess.token, csrf: sess.csrf, cookie: sess.cookie, ...rpc, kvmPort: 3900 };
}
