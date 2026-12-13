// Проба XCC/IMM3: сигнатура веб-оболочки на HTTPS:443. Матч-функция чистая
// (без сети) — гоняется в тестах на фикстуре живой страницы XCC.
import http from 'node:http';
import https from 'node:https';
import { permissiveTlsOptions } from '../../sdk/net.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function plainGet(secure, host, port, path, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const req = (secure ? https : http).get({
      host, port, path, timeout: timeoutMs,
      rejectUnauthorized: false,
      secureOptions: secure ? permissiveTlsOptions().secureOptions : undefined,
    }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { if (n < 65536) { chunks.push(c); n += c.length; } });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('latin1') }));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// Чистый матч по HTML «/» XCC/IMM3: AngularJS-оболочка ng-app="IMM3-Main",
// ссылки на /www/ ассеты, заголовок XClarity Controller. Старый IMM
// (designs/imm, ibmdojo) сюда НЕ попадает.
export function matchXcc(status, body) {
  if (status !== 200) return false;
  const b = body || '';
  return /IMM3-Main/.test(b)
    || /XClarity Controller/i.test(b)
    || (/ng-app/i.test(b) && /\/www\/scripts\//.test(b));
}

export async function probe(cfg, sdk, { tries = 2, pauseMs = 2000 } = {}) {
  const { host } = cfg || {};
  if (!host) return null;
  const combos = [];
  const push = (secure, port) => {
    if (!combos.some((c) => c.secure === secure && c.port === port)) combos.push({ secure, port });
  };
  push(!!cfg.secure, Number(cfg.port) || 443);
  push(true, 443);
  for (const { secure, port } of combos) {
    for (let i = 0; i < tries; i++) {
      const r = await plainGet(secure, host, port, '/');
      if (r) {
        if (matchXcc(r.status, r.body)) {
          return { matched: true, confidence: 0.85, info: { title: 'Lenovo XCC (IMM3)', web: `https://${host}:${port}` } };
        }
        break;
      }
      await sleep(pauseMs);
    }
  }
  if (sdk?.log) sdk.log(`[platforms] xcc probe: ${host} недоступен`);
  return null;
}
