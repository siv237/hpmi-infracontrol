// Вход IBM IMM: веб-логин -> сессионная кука -> свежий KVM-токен из JNLP.
// Проверено вживую (BMC-IMM). Формат логина именно `user=&password=`
// (вариант `login_UserName:…` сессии НЕ даёт).
import https from 'node:https';
import { permissiveTlsOptions } from '../../sdk/net.js';

function req(host, method, path, { body, headers, cookie, timeout = 14000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({ 'User-Agent': 'Mozilla/5.0' }, headers || {});
    if (cookie) h['Cookie'] = cookie;
    const tls = Object.assign({}, permissiveTlsOptions(), { rejectUnauthorized: false });
    const q = https.request(Object.assign({
      host, port: 443, path, method, timeout, headers: h,
    }, tls), (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(ch) }));
      res.on('error', reject);
    });
    q.on('error', reject);
    q.setTimeout(timeout, () => { q.destroy(); reject(new Error('ibm-imm: таймаут ' + path)); });
    if (body) q.write(body);
    q.end();
  });
}

export async function fetchKvmToken(cfg) {
  const host = cfg.host;
  const username = cfg.username || '';
  const password = cfg.password || '';
  // Веб IMM всегда 443 (см. req()); в имени JNLP должен быть веб-порт BMC,
  // а не port из servers.json (там часто 80 по умолчанию).
  const port = 443;
  const lbody = 'user=' + encodeURIComponent(username) + '&password=' + encodeURIComponent(password) + '&SessionTimeout=3600';
  const login = await req(host, 'POST', '/data/login', {
    body: lbody,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(lbody) },
  });
  const cookie = (login.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
  const name = `viewer(${host}@${port}@0@${Date.now()}@0@0@1@jnlp@${username}@0@0@0@0@1).jnlp`;
  const j = await req(host, 'GET', '/designs/imm/' + name, { cookie });
  const token = (j.buf.toString('latin1').match(/<argument>user=([^<]+)<\/argument>/) || [])[1];
  if (!token) throw new Error('ibm-imm: не удалось получить KVM-токен из JNLP');
  return { token, cookie, kvmPort: 3900 };
}

export default async function login(cfg, sdk) {
  const { token, kvmPort } = await fetchKvmToken(cfg);
  sdk?.log?.(`[ibm-imm] токен получен, APCP-порт ${kvmPort}`);
  return { host: cfg.host, token, kvmPort, username: cfg.username, password: cfg.password };
}
