// Web-based iRMC AVR viewer bridge.
// Stage 1: simple page that takes host/username/password (plus optional port,
// secure/httpdata) and performs a connection + protocol handshake test against
// a Fujitsu iRMC, reporting what the server replies.
// Saved servers (with encrypted credentials) let you test without re-typing.

import http from 'node:http';
import net from 'node:net';
import { readFile, writeFile as fsWriteFile, mkdir as fsMkdir, stat as fsStat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { testIrmc } from './platforms/mahogany-avr/irmc.js';
import { matchPlatform, listPlatforms, matchPlatformByIpmi } from './sdk/registry.js';
import * as ipmi from './ipmi.js';
import * as db from './db.js';
import { checkChannels, ping as pingChannel, tcpPort } from './channels.js';
import { matchBmcModule } from './bmc-registry.js';
import { listServers, saveServer, deleteServer, getServer, updateServer, setServerPlatform } from './store.js';
import { listUsers, saveUser, updateUser, deleteUser, verifyPasswordByLogin, updatePassword, migrateLegacy } from './users-store.js';
import { listTokens, createToken, updateToken, deleteToken, verifyToken, LEVELS } from './tokens-store.js';
import { tokenAllows, serverAllowed, filterServers, isAdminPrincipal } from './acl.js';
import { decrypt as decryptLegacyBox, getKey } from './crypto-box.js';
import { discover, getSession, inventory, parseInventory, webAuthDiag } from './discover.js';
import { probe } from './probe.js';
import { attachVnc } from './vnc.js';
import { encodePng, saveScreenshot } from './png.js';
import { textToHid, parseCombo } from './hid.js';
import * as iso from './iso.js';

const PORT = Number(process.env.PORT || 1845);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// SDK, передаваемый модулям платформ (server/sdk/contracts.js). Модули работают
// только через него, не заглядывая во внутренности ядра.
const SDK = { version: 1, log: (m) => { if (process.env.IRMC_DEBUG === '1') console.log(m); } };

// === База собранных IPMI-данных (фаза 2) — data/db/ipmi.sqlite ============
// Весь сбор (сенсоры/SEL/опросы/инвентарь/версии/события) — в SQLite.
// ИНВАРИАНТ: rm -rf data/db/ очищает весь сбор и только его — настройки
// (servers.json, интервалы) вне БД, опрос продолжается сразу.
// Разовая миграция: старые metrics.sqlite + storage.json -> новая схема;
// legacy-файлы замораживаются (*.migrated), не удаляются.
db.initDb();
{
  const dataDir = path.join(ROOT, 'data');
  const migrated = db.migrateLegacy(dataDir, (m) => console.log('[db] ' + m));
  if (migrated > 0) {
    db.freezeLegacy(dataDir);
    console.log(`[db] миграция legacy завершена: ${migrated} записей, старые файлы -> *.migrated`);
  }
}

// Монтирования ISO — операционное состояние, остаётся в JSON (storage.js).
const storage = await import('./storage.js');

// Live console sessions: token -> { cli, listeners, name, host, state }
const sessions = new Map();
const sessionsByHost = new Map(); // host -> token (one active console per host)

// Активный S4 VirtualMedia-редирект (один на процесс). ДОЛЖЕН быть в области
// модуля: mount/unmount/stats — разные HTTP-запросы, при объявлении внутри
// обработчика он обнулялся бы на каждом запросе.
let activeCmdir = null;

// Сессии входа: токен -> userId (см. /api/login, authUser)
const authSessions = new Map();

// Аудит: IP клиента (сервер слушает localhost, снаружи — nginx -> XFF) и
// принципал-актор (логин пользователя / имя API-токена).
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xff || (req.socket && req.socket.remoteAddress) || '';
  return ip.replace(/^::ffff:/, '');
}
function actorOf(u) {
  if (!u) return { actor: null, actorType: null };
  return u.type === 'token'
    ? { actor: u.name || u.login || null, actorType: 'token' }
    : { actor: u.login || null, actorType: 'user' };
}

// Разовая миграция старых блобов паролей пользователей в scrypt-хэши
// (необратимое хранение; расшифровываемые AES-блобы — только креды серверов).
// Ключ должен быть загружен ДО расшифровки — иначе блоб был бы потерян.
migrateLegacy(async (b) => { await getKey(); return decryptLegacyBox(b); }).catch(() => {});

function createSession(name, host) {
  const token = randomUUID();
  const sess = {
    token, name, host,
    listeners: new Set(),
    fullCbs: new Set(),
    cli: null, state: 'starting', width: 0, height: 0, status: [], error: null, startedAt: Date.now(),
    clients: new Set(),
    lastFrameAt: Date.now(),
    manualClose: false,        // true — только после ручного «Отключиться»
    creds: null,               // последние использованные креды (в памяти, не персистится)
    reconnectTimer: null,
    _retryN: 0,
    fb(rects) {
      const c = sess.cli;
      if (!c) return { width: 0, height: 0, pix: new Uint32Array(0) };
      // Контракт: если у фреймбуфера нет getRGB() — pix уже канон 0x00RRGGBB
      // (IVTP/S4); иначе палитру раскрывает движок (S2 getRGB).
      if (typeof c.fb.getRGB !== 'function') return { width: c.fb.width, height: c.fb.height, pix: c.fb.pix };
      return { width: c.fb.width, height: c.fb.height, pix: rects ? c.fb.getRGBFor(rects) : c.fb.getRGB() };
    },
    fbSize() { const c = sess.cli; return c ? { width: c.fb.width, height: c.fb.height } : { width: 0, height: 0 }; },
    key: (k, d) => {
      const c = sess.cli; if (!c) return;
      if (typeof c.keyEvent === 'function') { c.keyEvent(k, d); return; } // HID-код -> IUSB
      c.key(k, d);
    },
    // IVTP: сборка USB-HID отчётов из потока событий (см. ivtpKey/ivtpMouse)
    ivtpKey(hid, down) {
      const c = sess.cli; if (!c || typeof c.keyEvent !== 'function') return;
      c.keyEvent(hid, down);
    },
    mouseMove: (x, y) => {
      const c = sess.cli; if (!c) return;
      if (typeof c.mouseAbs === 'function') { c.mouseAbs(x, y); return; }
      c.mouseMove(x, y);
    },
    buttonState: (x, y, m) => {
      const c = sess.cli; if (!c) return;
      if (typeof c.mouseButtons === 'function') { c.mouseButtons(x, y, m); return; }
      c.buttonState(x, y, m);
    },
    subscribe(cb) { sess.listeners.add(cb); },
    unsubscribe(cb) { sess.listeners.delete(cb); },
    onFull(cb) { sess.fullCbs.add(cb); },
    offFull(cb) { sess.fullCbs.delete(cb); },
    // "Keyframe": push a full framebuffer to every client so any frames lost to
    // backpressure / fast bursts are repaired instead of leaving black gaps.
    forceFull() { for (const cb of sess.fullCbs) { try { cb(); } catch {} } },
  };
  sessions.set(token, sess);
  sessionsByHost.set(host, token);
  return sess;
}

function closeSession(tokenOrSess) {
  const sess = typeof tokenOrSess === 'string' ? sessions.get(tokenOrSess) : tokenOrSess;
  if (!sess) return;
  // Единая точка закрытия аудита: ручной disconnect, простой API, рестарт,
  // релиз зависшей сессии — незакрытая запись закрывается везде.
  if (sess.auditId != null) { try { db.auditClose(sess.auditId); } catch {} sess.auditId = null; }
  if (sess._refresh) clearInterval(sess._refresh);
  if (sess._keyframe) clearInterval(sess._keyframe);
  if (sess.cli) { try { sess.cli.close(); } catch {} }
  if (sessionsByHost.get(sess.host) === sess.token) sessionsByHost.delete(sess.host);
  sessions.delete(sess.token);
}

// Очередь печати на сессию: нажатия из разных запросов (/api/keys, /api/text)
// исполняются строго по порядку и не перемешиваются между собой.
function typeSteps(s, steps, delayMs = 25) {
  s.typeQ = (s.typeQ || Promise.resolve()).then(async () => {
    // Первый HID-пакет после паузы иногда не доходит до гостя (проверено на
    // живом S4: теряется первый символ батча — «abc» набиралось как «bc»).
    // Разогреваем канал пустым отчётом (всё отпущено — состояние уровня,
    // повтор безвреден): он принимает на себя возможную потерю.
    if (steps.length && s.cli && typeof s.cli.keyEvent === 'function' && Date.now() - (s.lastHidAt || 0) > 2000) {
      try { s.cli.keyEvent(0, false); } catch (e) { if (process.env.IRMC_DEBUG === '1') console.log('[keys] warmup failed:', e?.message); }
      await new Promise((r) => setTimeout(r, delayMs));
    }
    for (const st of steps) {
      try { s.key(st.c, !!st.d); } catch (e) { if (process.env.IRMC_DEBUG === '1') console.log('[keys] key failed:', e?.message); }
      s.lastHidAt = Date.now();
      await new Promise((r) => setTimeout(r, delayMs));
    }
  });
  return s.typeQ;
}

// digest login with retries; httpdata is NOT cached (session material, and a
// stale token makes the AVR drop the video stream after the handshake).
// Используется диагностикой (/api/test); консоль/медиа логинятся через модуль.

async function startSession(sess, host, user, pass, port, secure) {
  // креды держим в памяти сессии — авто-реконнект поднимает то же подключение
  sess.creds = { host, user, pass, port, secure };
  const conn = { host, username: user, password: pass, port, secure };
  // Плагинная платформа: ядро не знает моделей — спрашивает реестр (пробинг).
  let plat = null;
  try { plat = await matchPlatform(conn, SDK); }
  catch (e) { if (process.env.IRMC_DEBUG === '1') console.log('[platforms] probe:', e.message); }
  // Запомнить определённую платформу — вкладка «Шаблоны» читает привязку из
  // хранилища, без сетевых проб (мгновенно).
  if (plat && sess.serverId) { setServerPlatform(sess.serverId, plat.manifest.id).catch(() => {}); }
  if (plat && plat.impl && typeof plat.impl.createConsole === 'function') {
    const sessionCfg = await plat.impl.login(conn, SDK);
    const cli = plat.impl.createConsole(sessionCfg, {
      onStatus: (s) => {
        sess.status.push(s);
        if (process.env.IRMC_DEBUG === '1') console.log(`[${plat.manifest.id}]`, s);
        if (s === 'live') { sess.state = 'live'; sess._retryN = 0; }
      },
      onError: (e) => { sess.error = e; sess.state = 'error'; if (process.env.IRMC_DEBUG === '1') console.log(`[${plat.manifest.id}] ERR:`, e); scheduleReconnect(sess); },
      onExit: () => { sess.state = 'closed'; if (process.env.IRMC_DEBUG === '1') console.log(`[${plat.manifest.id}] exit`); scheduleReconnect(sess); },
      onFrame: (fb, rects) => {
        sess.width = fb.width; sess.height = fb.height;
        sess.lastFrameAt = Date.now();
        const rs = (rects && rects.length) ? rects : [{ x: 0, y: 0, w: fb.width, h: fb.height }];
        if (fb.width > 0 && fb.height > 0) for (const cb of sess.listeners) cb(fb, rs);
      },
    }, SDK);
    sess.cli = cli;
    sess.engine = plat.manifest.id;
    await cli.start();
    // Keyframe: forceFull() гарантирует full-repaint браузерам. Периодический
    // запрос полного экрана с BMC — только для S2: у IVTP/SP-X [11] — это
    // выгрузка кэша тайлов, которая при холодном кэше затирает прорисованную
    // статику чёрным (мигание шапки каждые 10 с). IVTP получает полные кадры
    // через refreshCapture (старт/смена режима/битый кадр).
    sess._keyframe = setInterval(() => {
      try {
        if (sess.engine !== 'ami-soc') sess.cli?.invalidateFull?.();
        sess.forceFull();
      } catch {}
    }, 10000);
    return sess;
  }
  // Ни один модуль платформы не подошёл: неизвестная модель или BMC недоступен.
  const err = new Error('не найден модуль платформы для ' + host + ' (проверьте доступность и сигнатуру BMC)');
  sess.error = err; sess.state = 'error';
  throw err;
}

// Перезапуск сессии НА МЕСТЕ: тот же токен и объект сессии, новый клиент iRMC.
async function restartSession(sess) {
  if (sess._keyframe) { clearInterval(sess._keyframe); sess._keyframe = null; }
  if (sess.cli) { try { sess.cli.close(); } catch {} sess.cli = null; }
  sess.state = 'starting'; sess.error = null; sess.startedAt = Date.now();
  const c = sess.creds;
  await startSession(sess, c.host, c.user, c.pass, c.port, c.secure);
}

// Авто-восстановление сессии iRMC в ТОМ ЖЕ токене: браузерные клиенты
// (уже сидящие на /vnc?token=...) продолжают получать кадры после
// восстановления, переподключаться им не нужно. Ручное «Отключиться»
// (manualClose) авто-реконнект отменяет.
function scheduleReconnect(sess) {
  if (!sess || sess.manualClose || sess.reconnectTimer || !sess.creds) return;
  sess._retryN += 1;
  const delay = Math.min(30000, 2000 * Math.pow(2, sess._retryN - 1));
  sess.reconnectTimer = setTimeout(async () => {
    sess.reconnectTimer = null;
    if (sess.manualClose || sess.cli) return;
    try {
      await restartSession(sess);
      await waitLive(sess, 10000);
      if (sess.state !== 'live') scheduleReconnect(sess);
    } catch { scheduleReconnect(sess); }
  }, delay);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // --- API ---------------------------------------------------------------

  // Авторизация: все /api/* требуют входа (сессия браузера или API-токен из
  // Authorization: Bearer), кроме страницы входа и выхода. Роль текущего
  // пользователя — req.user; для токенов это принципал {type:'token',...}.
  // Разрешение сервера для токена (привязка к машинам) — req.srvOk(id).
  req.srvOk = () => true;
  const AUTH_OPEN = ['/api/login', '/api/logout', '/api/me', '/api/me/password'];
  if (url.pathname.startsWith('/api/') && !AUTH_OPEN.includes(url.pathname)) {
    const au = await authUser(req);
    if (!au) return json(res, 401, { ok: false, error: 'требуется вход' });
    req.user = au;
    req.srvOk = (id) => serverAllowed(au, id);
    // API-токен: уровень ro/rw/all ограничивает зону маршрута (server/acl.js).
    if (au.type === 'token' && !tokenAllows(au, req.method, url.pathname)) {
      return json(res, 403, { ok: false, error: 'токен не имеет прав на эту операцию' });
    }
  }

  // Локальные настройки отображения (data/ui.json, вне git): например,
  // rootName — имя корня дерева серверов. Фактические названия инфраструктуры
  // в git не попадают.
  if (url.pathname === '/api/ui' && req.method === 'GET') {
    try {
      const cfg = JSON.parse(await readFile(path.join(ROOT, 'data', 'ui.json'), 'utf8'));
      return json(res, 200, {
        ok: true,
        rootName: String(cfg.rootName || '').trim() || 'Все серверы',
        roots: Array.isArray(cfg.roots) ? cfg.roots.map(String) : [],
        groups: Array.isArray(cfg.groups) ? cfg.groups.filter(g => g && typeof g.name === 'string') : [],
      });
    } catch { return json(res, 200, { ok: true, rootName: 'Все серверы', roots: [], groups: [] }); }
  }
  // Изменение структуры дерева (admin): rootName; roots/groups — объявленные
  // корни-организации и группы (могут быть пустыми), серверы ссылаются на них
  // через поля root/group (servers.json). Дерево смешивает: объявленное +
  // фактическое по серверам.
  if (url.pathname === '/api/ui' && req.method === 'PUT') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'требуются права администратора' });
    const body = await readJson(req, res);
    if (!body) return;
    try {
      const file = path.join(ROOT, 'data', 'ui.json');
      let cfg = {};
      try { cfg = JSON.parse(await readFile(file, 'utf8')); } catch {}
      if (body.rootName !== undefined) cfg.rootName = String(body.rootName).trim() || 'Все серверы';
      if (!Array.isArray(cfg.roots)) cfg.roots = [];
      if (!Array.isArray(cfg.groups)) cfg.groups = [];
      const grpOf = (g) => ({ root: String((g && g.root) || '').trim(), name: String((g && g.name) || '').trim() });
      if (body.addRoot !== undefined) {
        const v = String(body.addRoot).trim();
        if (v && !cfg.roots.includes(v)) cfg.roots.push(v);
      }
      if (body.delRoot !== undefined) {
        const v = String(body.delRoot).trim();
        cfg.roots = cfg.roots.filter(r => r !== v);
        cfg.groups = cfg.groups.filter(g => grpOf(g).root !== v);
      }
      if (body.renameRoot && typeof body.renameRoot === 'object') {
        const { from, to } = body.renameRoot;
        const f = String(from || '').trim(), t = String(to || '').trim();
        if (f && t) {
          cfg.roots = cfg.roots.map(r => (r === f ? t : r));
          cfg.groups = cfg.groups.map(g => (grpOf(g).root === f ? { root: t, name: g.name } : g));
        }
      }
      if (body.addGroup && typeof body.addGroup === 'object') {
        const { root, name } = grpOf(body.addGroup);
        if (name && !cfg.groups.some(g => grpOf(g).root === root && grpOf(g).name === name)) cfg.groups.push({ root, name });
      }
      if (body.delGroup && typeof body.delGroup === 'object') {
        const { root, name } = grpOf(body.delGroup);
        cfg.groups = cfg.groups.filter(g => !(grpOf(g).root === root && grpOf(g).name === name));
      }
      if (body.renameGroup && typeof body.renameGroup === 'object') {
        const rg = body.renameGroup;
        const root = String(rg.root || '').trim(), from = String(rg.from || '').trim(), to = String(rg.to || '').trim();
        if (from && to) cfg.groups = cfg.groups.map(g => (grpOf(g).root === root && g.name === from ? { ...g, root, name: to } : g));
      }
      // Описание группы (адрес/ответственный/контакты/заметки). renameFrom —
      // переименование заодно с сохранением меты; если объявления не было,
      // оно создаётся (так «описывается» авто-филиал по IP).
      if (body.setGroupMeta && typeof body.setGroupMeta === 'object') {
        const sg = body.setGroupMeta;
        const root = String(sg.root || '').trim();
        const from = String(sg.renameFrom || sg.name || '').trim();
        const to = String(sg.name || '').trim();
        if (from && to) {
          let g = cfg.groups.find(x => grpOf(x).root === root && String(x.name).trim() === from);
          if (!g) { g = { root, name: to }; cfg.groups.push(g); }
          g.name = to;
          const m = sg.meta || {};
          const clean = (v) => String(v || '').trim();
          g.desc = clean(m.desc); g.loc = clean(m.loc); g.owner = clean(m.owner);
          g.contact = clean(m.contact); g.notes = clean(m.notes);
        }
      }
      await fsMkdir(path.join(ROOT, 'data'), { recursive: true });
      await fsWriteFile(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      return json(res, 200, {
        ok: true, rootName: cfg.rootName || 'Все серверы',
        roots: cfg.roots, groups: cfg.groups,
      });
    } catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname === '/api/test' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    let cfg;
    try {
      if (body.serverId) {
        const stored = await getServer(body.serverId);
        if (!stored) return json(res, 404, { ok: false, error: 'server not found' });
        if (!req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
        // Get a fresh per-session httpdata + AVR port via digest login.
        cfg = await getSession(stored);
      } else {
        cfg = body;
      }
    } catch (e) { return json(res, 400, { ok: false, error: 'session/login failed: ' + (e.message || e) }); }
    const { host, username, password, port = 80, secure = false, httpdata = '' } = cfg;
    if (!host || !username) return json(res, 400, { ok: false, error: 'host and username are required' });
    try {
      const result = await testIrmc({ host, port: Number(port), secure: !!secure, username, password: password || '', httpdata });
      json(res, 200, result);
    } catch (e) {
      json(res, 200, { ok: false, error: String(e.message || e), info: e.info });
    }
    return;
  }

  if (url.pathname === '/api/connect' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    let stored;
    try { stored = await getServer(body.serverId); } catch { return json(res, 400, { ok: false, error: 'local read failed' }); }
    if (!stored) return json(res, 404, { ok: false, error: 'server not found' });
    if (!req.srvOk(stored.id)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    // Сессия, поднятая API-токеном, помечается: такие закрываются по простою
    // (упавший агент без /api/disconnect не должен навечно занимать консоль).
    const markApi = (s) => { if (req.user && req.user.type === 'token') { s.apiToken = req.user.id; s.lastApiAt = Date.now(); } };
    // The iRMC console is single-session and fragile: REUSE the existing live
    // session (do NOT open a second console, which is what knocks the device
    // into 503). Any number of browser clients attach to that one session and
    // can watch/control simultaneously. A 'starting' session that has been
    // stuck (no video mode) for a while is stale — the iRMC still holds the
    // console, so release it (sends 0xd8) and re-open.
    const existing = sessionsByHost.get(stored.host);
    if (existing && sessions.get(existing)) {
      const es = sessions.get(existing);
      if (es.state === 'live') { markApi(es); return json(res, 200, { ok: true, token: es.token, name: es.name, host: es.host, width: es.width, height: es.height, state: es.state }); }
      if (es.state === 'starting') {
        const stuck = Date.now() - (es.startedAt || Date.now()) > 8000 && es.width === 0;
        if (!stuck) {
          await waitLive(es, 6000);
          if (es.state === 'live') { markApi(es); return json(res, 200, { ok: true, token: es.token, name: es.name, host: es.host, width: es.width, height: es.height, state: es.state }); }
        }
        // fall through: release the stale session and open a fresh console
        es.manualClose = true; // осознанный релиз зависшей — без авто-реконнекта
        closeSession(existing);
      } else if (!es.manualClose && es.creds) {
        // сессия оборвалась (iRMC/сеть) и не была закрыта вручную —
        // восстанавливаем ТОТ ЖЕ токен на месте; клиенты просто продолжат
        if (es.reconnectTimer) { clearTimeout(es.reconnectTimer); es.reconnectTimer = null; }
        restartSession(es).catch(() => scheduleReconnect(es));
        await waitLive(es, 8000);
        markApi(es);
        return json(res, 200, { ok: true, token: es.token, name: es.name, host: es.host, width: es.width, height: es.height, state: es.state });
      } else {
        es.manualClose = true;
        closeSession(existing); // closed/error после ручного отключения -> свежая
      }
    }
    const sess = createSession(stored.name || stored.host, stored.host);
    sess.serverId = stored.id;   // для сохранения определённой платформы
    markApi(sess);
    // Аудит: новая консольная сессия — кто, откуда, когда. Закрытие пишет
    // closeSession (общая точка для всех путей завершения).
    {
      const ac = actorOf(req.user);
      sess.actor = ac.actor; sess.actorType = ac.actorType; sess.actorIp = clientIp(req);
      try {
        sess.auditId = db.auditOpen({
          serverId: stored.id, serverName: stored.name || stored.host, kind: 'console',
          actor: ac.actor, actorType: ac.actorType, ip: sess.actorIp,
          meta: { via: req.user && req.user.type === 'token' ? 'api-token' : 'browser' },
        });
      } catch {}
    }
    try {
      await startSession(sess, stored.host, stored.username, stored.password || '', stored.port, stored.secure);
      await waitLive(sess, 10000);
      // если у сервера есть активный маунт — дослать 153 по свежей сессии
      try { const m = await storage.getMount(body.serverId); if (m) realMount(stored, m.isoId).catch(() => {}); } catch {}
      return json(res, 200, { ok: true, token: sess.token, name: sess.name, host: sess.host, width: sess.width, height: sess.height, state: sess.state });
    } catch (e) {
      sess.manualClose = true; // первичный коннект не удался — не крутим реконнекты
      closeSession(sess);
      return json(res, 200, { ok: false, error: String(e.message || e), state: sess.state, status: sess.status });
    }
  }

  if (url.pathname.startsWith('/api/snapshot/') && req.method === 'GET') {
    const token = decodeURIComponent(url.pathname.slice('/api/snapshot/'.length));
    const s = sessions.get(token);
    if (!s) return json(res, 404, { ok: false, error: 'no session' });
    // Сессия жива, но движок переподключается к BMC (morg mode-switch/BOOT):
    // cli временно null. Раньше это отдавалось как 404 «no session» и UI по
    // нему убивал iframe (мигание + «сессия закрыта»), мешая авто-реконнекту.
    if (!s.cli) return json(res, 200, { ok: false, error: 'reconnecting', state: s.state });
    if (s.serverId && !req.srvOk(s.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    s.lastApiAt = Date.now();
    // Единый путь через sess.fb(): S2 — getRGB() (палитра→0x00RRGGBB),
    // S4/IVTP — pix напрямую (уже 0x00RRGGBB). Раньше брали s.cli.fb.getRGB,
    // которого у IvtpFramebuffer нет → снимок S4 всегда был пустым.
    const d = s.fb();
    const rgb = d.pix || new Uint32Array(0);
    // Файл на диск — ТОЛЬКО в debug-режиме (без IRMC_DEBUG не пишем ничего:
    // постоянные скриншоты в screenshots/ не нужны в обычной работе).
    const file = process.env.IRMC_DEBUG === '1' ? saveScreenshot('console', d.width, d.height, rgb) : null;
    const png = encodePng(d.width, d.height, rgb);
    return json(res, 200, {
      ok: true, width: d.width, height: d.height,
      png: png ? 'data:image/png;base64,' + png.toString('base64') : null,
      saved: file || null,
    });
  }

  if (url.pathname.startsWith('/api/session/') && req.method === 'GET') {
    const token = decodeURIComponent(url.pathname.slice('/api/session/'.length));
    const s = sessions.get(token);
    if (!s) return json(res, 404, { ok: false, error: 'no session' });
    if (s.serverId && !req.srvOk(s.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    s.lastApiAt = Date.now();
    let fbNonZero = -1;
    try {
      const c = s.cli;
      if (c && c.fb && c.fb.pix) {
        // Весь буфер, не «первые 400k»: консоль — чёрный фон с текстом внизу,
        // усечённая выборка давала ложный «нет видео» при живом кадре.
        let nz = 0;
        for (let i = 0; i < c.fb.pix.length; i++) if (c.fb.pix[i] !== 0) nz++;
        fbNonZero = nz;
      }
    } catch {}
    return json(res, 200, { ok: true, state: s.state, width: s.width, height: s.height, fbNonZero, status: s.status.slice(-30), error: s.error });
  }

  // Ввод с KVM-тулбара (Ctrl/Alt/Del/Esc): список шагов {c: hidCode, d: down},
  // исполняется по порядку с паузой ~25 мс между шагами, чтобы iRMC успел
  // зарегистрировать нажатие/отпускание (например, Ctrl+Alt+Del).
  if (url.pathname === '/api/keys' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    const s = sessions.get(body.token);
    if (!s || !s.cli) return json(res, 404, { ok: false, error: 'no session' });
    if (s.serverId && !req.srvOk(s.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    s.lastApiAt = Date.now();
    const steps = (Array.isArray(body.steps) ? body.steps : []).filter((st) => st && typeof st.c === 'number').slice(0, 4096);
    const delay = Math.max(5, Math.min(200, Number(body.delay) || 25));
    const q = typeSteps(s, steps, delay);
    // wait=true — отвечать после исполнения очереди (агент может сразу снимать
    // кадр, не угадывая лаг гостя). Как в /api/text.
    if (body.wait) {
      const budget = steps.length * delay + 3000;
      const typed = await Promise.race([q.then(() => true), new Promise((r) => setTimeout(() => r(false), budget))]);
      return json(res, 200, { ok: true, steps: steps.length, typed });
    }
    return json(res, 200, { ok: true, steps: steps.length });
  }

  // Мышь (агентный путь и отладка): {token, x, y, button?, action?}.
  // x,y — пиксели текущего экрана гостя. button: left|right|middle;
  // action: move (без кнопки), down, up, click (down+up). Ответ содержит
  // режим мыши от BMC — видно, ABS или REL сейчас активен.
  if (url.pathname === '/api/mouse' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    const s = sessions.get(body.token);
    if (!s || !s.cli) return json(res, 404, { ok: false, error: 'no session' });
    if (s.serverId && !req.srvOk(s.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    s.lastApiAt = Date.now();
    const x = Math.max(0, Math.min(s.width || 4096, Number(body.x) || 0));
    const y = Math.max(0, Math.min(s.height || 4096, Number(body.y) || 0));
    const BTN = { left: 1, right: 2, middle: 4 };
    const mask = body.button ? (BTN[String(body.button).toLowerCase()] || 0) : 0;
    const action = String(body.action || (body.button ? 'click' : 'move')).toLowerCase();
    const c = s.cli;
    if (typeof c.mouseTo !== 'function' && typeof c.mouseAbs !== 'function' && typeof c.mouseMove !== 'function') return json(res, 400, { ok: false, error: 'мышь не поддерживается платформой' });
    const moveTo = (xx, yy) => { if (typeof c.mouseTo === 'function') c.mouseTo(xx, yy); else if (c.mouseAbs) c.mouseAbs(xx, yy); else c.mouseMove(xx, yy); };
    if (action === 'move') moveTo(x, y);
    else if (action === 'down') { moveTo(x, y); if (c.mouseButtons) c.mouseButtons(x, y, mask); else c.buttonState && c.buttonState(x, y, mask); }
    else if (action === 'up') { moveTo(x, y); if (c.mouseButtons) c.mouseButtons(x, y, 0); else c.buttonState && c.buttonState(x, y, 0); }
    else if (action === 'click') {
      moveTo(x, y);
      if (c.mouseButtons) { c.mouseButtons(x, y, mask); } else { c.buttonState && c.buttonState(x, y, mask); }
      await new Promise((r) => setTimeout(r, Math.max(10, Math.min(500, Number(body.hold) || 60))));
      if (c.mouseButtons) c.mouseButtons(x, y, 0); else c.buttonState && c.buttonState(x, y, 0);
    } else if (action === 'mode') {
      const m = Number(body.mode) || 0;
      if (![1, 2, 3].includes(m)) return json(res, 400, { ok: false, error: 'mode: 1|2|3' });
      if (typeof c.setMouseMode !== 'function') return json(res, 400, { ok: false, error: 'платформа не поддерживает смену режима мыши' });
      c.setMouseMode(m);
      return json(res, 200, { ok: true, mode: m });
    } else if (action === 'refresh') {
      // Принудительный полный захват (pause/resume) — против холодного кэша
      // тайлов BMC (чёрные статичные области после переподключения).
      if (typeof c.refreshCapture !== 'function') return json(res, 400, { ok: false, error: 'платформа не поддерживает refreshCapture' });
      return json(res, 200, { ok: c.refreshCapture() });
    } else return json(res, 400, { ok: false, error: 'action: move|down|up|click|mode|refresh' });
    return json(res, 200, { ok: true, x, y, action, button: body.button || null, mouseMode: c._mouseMode || null });
  }

  // Ввод ТЕКСТОМ (агентный путь): {token, text} — сервер конвертирует строку
  // в HID-нажатия (server/hid.js): US-раскладка, shift для регистра,
  // кириллица через ЙЦУКЕН с Alt+Shift, '\n' = Enter. Опции: wait=true —
  // отвечать после набора; delay — пауза мс/шаг (25); layout='us'|'ru' —
  // принудительная отправная раскладка (по умолчанию состояние сессии).
  // Ответ: {ok, chars, steps, skipped, layout} — layout итоговый, хранится
  // на сессии, следующий вызов продолжает с него.
  if (url.pathname === '/api/text' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    const s = sessions.get(body.token);
    if (!s || !s.cli) return json(res, 404, { ok: false, error: 'no session' });
    if (s.serverId && !req.srvOk(s.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    s.lastApiAt = Date.now();
    const text = String(body.text ?? '').slice(0, 2048);
    const start = body.layout === 'ru' ? 'ru' : body.layout === 'us' ? 'us' : (s.hidLayout || 'us');
    let switchSteps = null;
    if (body.switch) {
      switchSteps = parseCombo(body.switch);
      if (!switchSteps) return json(res, 400, { ok: false, error: 'некорректное сочетание (примеры: "alt+shift", "ctrl+shift", "win+space")' });
    }
    const { steps, skipped, layout } = textToHid(text, { startLayout: start, switchSteps });
    s.hidLayout = layout;
    const delay = Math.max(5, Math.min(200, Number(body.delay) || 25));
    const q = typeSteps(s, steps, delay);
    if (body.wait) {
      const budget = steps.length * delay + 3000;
      const typed = await Promise.race([q.then(() => true), new Promise((r) => setTimeout(() => r(false), budget))]);
      return json(res, 200, { ok: true, chars: text.length, steps: steps.length, skipped, layout, typed });
    }
    return json(res, 200, { ok: true, chars: text.length, steps: steps.length, skipped, layout });
  }

  // Закрыть консольную сессию: освобождает iRMC (ClientDisconnect 0xd8),
  // чтобы следующий /api/connect поднимал свежую консоль, а не натыкался
  // на «одну активную консоль».
  if (url.pathname === '/api/disconnect' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    const s = sessions.get(body.token);
    if (!s) return json(res, 200, { ok: true, gone: true });
    if (s.serverId && !req.srvOk(s.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    s.manualClose = true; // ручное отключение — авто-реконнект не нужен
    closeSession(s);
    return json(res, 200, { ok: true });
  }

  // БЫСТРАЯ проверка при добавлении сервера (модал «Добавить»): триада
  // доступности — ping (ICMP), вебка (TCP к web-порту + веб-диагностика),
  // IPMI (mc info + lan print — лёгкие, без сессий; заодно проверяют креды
  // и дают «что за сервер»). Инвентарь/SDR/SEL НЕ собираем — быстрая.
  // Реальный случай: IPMI принимает креды, а веб — нет (ранние iRMC:
  // Basic/форма вместо Digest, или вебка виснет) — webAuthDiag ставит
  // диагноз: схема авторизации + приняты ли логин/пароль.
  if (url.pathname === '/api/check' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    // Проверка уже сохранённого сервера (serverId) — креды с диска; либо
    // инлайн-конфиг из модалки «Добавить» (до сохранения).
    let cfg = { ...body };
    if (body.serverId) {
      if (!req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
      try { cfg = await getServer(body.serverId); } catch { return json(res, 400, { ok: false, error: 'server not found' }); }
      if (!cfg) return json(res, 404, { ok: false, error: 'server not found' });
    }
    const host = String(cfg.host || '').trim();
    if (!host) return json(res, 400, { ok: false, error: 'host обязателен' });
    const port = Number(cfg.port || 80) || 80;
    const secure = !!cfg.secure;
    const [p, w, ipmiQ, webD] = await Promise.all([
      pingChannel(host, 3000),
      tcpPort(host, port, 4000),
      (cfg.username !== undefined && cfg.username !== ''
        ? ipmi.quickCheck({ host, username: cfg.username, password: cfg.password || '' })
        : Promise.resolve(null)),
      (cfg.username !== undefined && cfg.username !== ''
        ? webAuthDiag(secure, host, port, cfg.username, cfg.password || '')
        : Promise.resolve(null)),
    ]);
    return json(res, 200, {
      ok: true, host, port, secure,
      ping: { ok: p.ok, ms: p.ms, error: p.ok ? undefined : (p.error || null) },
      webPort: { ok: w.ok, ms: w.ms, error: w.ok ? undefined : (w.error || null) },
      ipmi: ipmiQ ? {
        ok: ipmiQ.ipmi.ok, auth: ipmiQ.ipmi.auth, error: ipmiQ.ipmi.error,
        ms: ipmiQ.ms,
        bmcFirmware: ipmiQ.ipmi.bmcFirmware, ipmiVersion: ipmiQ.ipmi.ipmiVersion,
        manufacturer: ipmiQ.ipmi.manufacturer,
        lan: ipmiQ.lan,
      } : null,
      web: webD ? {
        ok: webD.ok, scheme: webD.scheme, realm: webD.realm, title: webD.title,
        status: webD.status, verdict: webD.verdict,
      } : null,
      // Пробник совместимости (плагинный реестр bmc-registry.js): сигнатура
      // BMC + подобранный модуль поддержки с честными caps/quirks.
      compat: (() => {
        const sig = {
          realm: webD?.realm || null,
          title: webD?.title || null,
          manufacturer: ipmiQ?.ipmi.manufacturer || null,
          bmcFirmware: ipmiQ?.ipmi.bmcFirmware || null,
          webScheme: webD?.scheme || null,
          ipmiOk: !!ipmiQ?.ipmi.ok,
        };
        const { module, matched } = matchBmcModule(sig);
        return {
          signature: sig,
          moduleId: module.id, moduleTitle: module.title,
          matched,
          caps: module.caps, quirks: module.quirks,
        };
      })(),
    });
  }

  if (url.pathname === '/api/info' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    let cfg;
    try { cfg = body.serverId ? await getServer(body.serverId) : body; } catch { return json(res, 400, { ok: false, error: 'local read failed' }); }
    if (!cfg) return json(res, 400, { ok: false, error: 'server not found' });
    if (body.serverId && !req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    // Инвентарь: веб (модель/BIOS/OS) + IPMI (FRU/mc info) — ОБЪЕДИНЯЕМ.
    // Для iRMC S4 веб-инвентарь пуст (нет веб-сессии для контента) — тогда
    // данные целиком берутся из IPMI. Веб-значения приоритетнее при совпадении.
    let invMap = {};
    let source = 'web';
    try {
      const inv = await inventory(cfg);
      invMap = inv.inventory || {};
    } catch { /* веб-инвентарь недоступен — доберём из IPMI */ }
    try {
      const ipmiMap = await ipmi.ipmiInventory({ host: cfg.host, username: cfg.username, password: cfg.password || '' });
      let added = 0;
      for (const [k, v] of Object.entries(ipmiMap || {})) {
        if (v === undefined || v === null || v === '') continue;
        if (!(k in invMap) || !invMap[k]) { invMap[k] = v; added++; }
      }
      const total = Object.keys(invMap).length;
      if (!total) source = 'none';
      else if (added === total) source = 'ipmi';
      else if (added > 0) source = 'web+ipmi';
    } catch { if (!Object.keys(invMap).length) source = 'none'; }

    if (Object.keys(invMap).length) {
      let configChanges = [];
      if (body.serverId) {
        // фактическое подключение: снимок + история версий + событие
        configChanges = db.saveSnapshot(body.serverId, invMap).changes;
        db.recordVersionSnapshot(body.serverId, invMap, req.user?.login || null);
        db.addEvent(body.serverId, 'info', `Данные iRMC получены [${source}] (${cfg.name || cfg.host})`);
        for (const c of configChanges) db.addEvent(body.serverId, 'warn', `Изменение конфигурации · ${c.field}: ${c.from} → ${c.to}`);
      }
      return json(res, 200, { ok: true, inventory: invMap, configChanges, source });
    }
    // Ни веб, ни IPMI не дали данных — общий probe (метаданные/доступность).
    try {
      const p = await probe(cfg);
      return json(res, 200, p);
    } catch (e) { return json(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  // Информация по ЖЕЛЕЗУ (вкладка «Оборудование»): FRU-устройства (шасси/
  // плата/RAID/БП), процессоры, память DIMM, вентиляторы, питание, накопители,
  // температуры и напряжения — всё из IPMI.
  if (url.pathname === '/api/hardware' && req.method === 'GET') {
    const serverId = url.searchParams.get('serverId');
    if (!serverId) return json(res, 400, { ok: false, error: 'serverId required' });
    if (!req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const cached = db.getHardware(serverId);
    // Offline-first: только последний удачный снимок (мгновенно, с меткой).
    if (url.searchParams.get('cached') === '1') {
      if (cached) return json(res, 200, { ok: true, hardware: cached.hardware, ts: cached.ts, source: 'cache' });
      return json(res, 404, { ok: false, error: 'нет сохранённых данных' });
    }
    const srv = await getServer(serverId);
    if (!srv) return json(res, 404, { ok: false, error: 'server not found' });
    try {
      const hardware = await ipmi.readHardware({ host: srv.host, username: srv.username, password: srv.password || '' });
      const ts = new Date().toISOString();
      db.saveHardware(serverId, hardware); // всё лежит в базе
      return json(res, 200, { ok: true, hardware, ts, source: 'live' });
    } catch (e) {
      // Сервер недоступен — показываем последний снимок из базы.
      if (cached) return json(res, 200, { ok: true, hardware: cached.hardware, ts: cached.ts, source: 'cache', error: String(e.message || e) });
      return json(res, 200, { ok: false, error: String(e.message || e) });
    }
  }

  // Офлайн-данные: последний снимок инвентаря сервера (из БД)
  if (url.pathname.startsWith('/api/last-known/') && req.method === 'GET') {
    const id = decodeURIComponent(url.pathname.slice('/api/last-known/'.length));
    if (!req.srvOk(id)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const lk = db.getLastKnown(id);
    if (!lk) return json(res, 404, { ok: false, error: 'нет сохранённых данных' });
    return json(res, 200, { ok: true, ts: lk.ts, inventory: lk.inventory });
  }

  // Журнал изменений конфигурации (из БД)
  if (url.pathname === '/api/changes' && req.method === 'GET') {
    const serverId = url.searchParams.get('serverId') || null;
    const limit = Number(url.searchParams.get('limit')) || 100;
    return json(res, 200, { ok: true, changes: db.getChanges(serverId, limit).filter((c) => req.srvOk(c.serverId)) });
  }

  // События подключений/обновлений данных (из БД)
  if (url.pathname === '/api/events' && req.method === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500);
    const serverId = url.searchParams.get('serverId') || null;
    return json(res, 200, { ok: true, events: db.getEvents(limit, serverId).filter((ev) => req.srvOk(ev.serverId)) });
  }

  // История версий оборудования по серверу (из БД)
  if (url.pathname === '/api/versions' && req.method === 'GET') {
    const serverId = url.searchParams.get('serverId');
    if (!serverId) return json(res, 400, { ok: false, error: 'serverId required' });
    if (!req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 500);
    return json(res, 200, { ok: true, serverId, versions: db.getVersions(serverId, limit) });
  }

  // Обзор (п.1) по макету 09.09: три канала (ipmi/ping/web) независимы,
  // статус считается «IPMI главный»: online=ipmi ok; warn=web ✗ при живом
  // ipmi; problem=ipmi ✗ при живом ping; off=ping ✗ (хост не отвечает).
  if (url.pathname === '/api/overview' && req.method === 'GET') {
    const list = filterServers(req.user, await listServers(false));
    const servers = [];
    for (const s of list) {
      const st = db.serverStatus(s.id);
      const lk = db.getLastKnown(s.id);
      let status = 'none';
      const ch = st ? st.channels : null;
      if (ch) {
        const ipmiOk = ch.ipmi && ch.ipmi.ok;
        const pingOk = ch.ping ? ch.ping.ok : null;
        const webOk = ch.web ? ch.web.ok : null;
        if (pingOk === false) status = 'off';
        else if (!ipmiOk) status = 'problem';
        else if (webOk === false) status = 'warn';
        else status = 'on';
      }
      servers.push({
        id: s.id, name: s.name, host: s.host, group: s.group || '', root: s.root || '',
        lastCheck: lk ? lk.ts : null,
        status,
        channels: ch || { ping: null, web: null, ipmi: null },
        sensorCount: (() => { try { return Object.keys(db.lastValues()[s.id] || {}).length; } catch { return 0; } })(),
        inventoryCount: lk && lk.inventory ? Object.keys(lk.inventory).length : 0,
      });
    }
    const summary = {
      total: servers.length,
      on: servers.filter((s2) => s2.status === 'on').length,
      warn: servers.filter((s2) => s2.status === 'warn').length,
      problem: servers.filter((s2) => s2.status === 'problem').length,
      off: servers.filter((s2) => s2.status === 'off').length,
      none: servers.filter((s2) => s2.status === 'none').length,
      // проблемы подключения по каналам (макет: «Проблемы подключения»)
      pingDown: servers.filter((s2) => s2.channels && s2.channels.ping && s2.channels.ping.ok === false).length,
      webDown: servers.filter((s2) => s2.channels && s2.channels.web && s2.channels.web.ok === false).length,
      ipmiDown: servers.filter((s2) => s2.channels && s2.channels.ipmi && s2.channels.ipmi.ok === false).length,
    };
    // Доступность за окно (п.5): из SQLite — питает график/сводку дашборда
    const windowSec = Math.min(Number(url.searchParams.get('window')) || 86400, 30 * 86400);
    const avSum = db.availabilitySummary(windowSec);
    const pcts = servers.map((s2) => (avSum[s2.id] && avSum[s2.id].pct !== null ? avSum[s2.id].pct : null)).filter((p) => p !== null);
    const avgPct = pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length * 10) / 10 : null;
    return json(res, 200, {
      ok: true, summary, servers,
      availability: {
        avgPct,
        buckets: db.availabilityBuckets(windowSec),
        perServer: avSum,
      },
    });
  }

  // === Хранилище ISO (п.10.2): загрузка/список/удаление/переименование/раздача
  // Список образов
  if (url.pathname === '/api/iso' && req.method === 'GET') {
    try { return json(res, 200, { ok: true, images: await iso.listImages() }); }
    catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }
  // Загрузка образа (admin): тело = бинарник, имя в query ?name=
  if (url.pathname === '/api/iso' && req.method === 'POST') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    let name = url.searchParams.get('name') || '';
    if (!name) {
      const cd = req.headers['content-disposition'] || '';
      const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd);
      name = m ? decodeURIComponent(m[1]) : '';
    }
    if (!name.trim()) return json(res, 400, { ok: false, error: 'укажите имя (name)' });
    try {
      const done = await iso.uploadStream(req, { name, signal: res.req?.req });
      db.addEvent(null, 'info', `Загружен ISO · ${done.name} (${done.size} байт)`);
      return json(res, 200, { ok: true, image: done });
    } catch (e) { return json(res, 400, { ok: false, error: String(e.message || e) }); }
  }
  // Переименование
  if (url.pathname.startsWith('/api/iso/') && req.method === 'PATCH') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    const id = decodeURIComponent(url.pathname.slice('/api/iso/'.length));
    const body = await readJson(req, res);
    if (!body || !body.name) return json(res, 400, { ok: false, error: 'name required' });
    const m = await iso.renameImage(id, body.name);
    if (!m) return json(res, 404, { ok: false, error: 'не найдено' });
    return json(res, 200, { ok: true, name: m.name });
  }
  // Удаление
  if (url.pathname.startsWith('/api/iso/') && req.method === 'DELETE') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    const id = decodeURIComponent(url.pathname.slice('/api/iso/'.length));
    const ok = await iso.deleteImage(id);
    return json(res, ok ? 200 : 404, { ok });
  }
  // Раздача байт образа (read-only) — для будущего монтирования на iRMC
  if (url.pathname.startsWith('/api/iso/') && req.method === 'GET') {
    const t = url.pathname.slice('/api/iso/'.length);
    if (!t.endsWith('/bytes')) return json(res, 404, { ok: false, error: 'not found' });
    const id = decodeURIComponent(t.slice(0, -'/bytes'.length));
    const img = await iso.openImage(id);
    if (!img) return json(res, 404, { ok: false, error: 'не найдено' });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': img.size, 'cache-control': 'no-store' });
    img.stream.pipe(res);
    return;
  }

  // === Монтирование ISO: состояние «что примонтировано» (п.10/10.5) ===
  // Реальный проброс ISO делегируется модулю платформы (createMedia):
  // S4 — CDMEDIA/IUSB, S2 — нативный M2/Avocent-URS. Ядро не знает деталей.
  // Живой KVM-клиент для хоста — чтобы сигналить MediaRedirectionState [24].
  function kvmClientForHost(host) {
    const tok = sessionsByHost.get(host);
    const s = tok ? sessions.get(tok) : null;
    // Платформенно-независимо: нужен клиент, умеющий MediaRedirectionState [24]
    return (s && s.cli && typeof s.cli.mediaRedir === 'function') ? s.cli : null;
  }
  async function realMount(srv, isoId) {
    let cfg;
    try { cfg = await getServer(srv.id); } catch { cfg = srv; }
    const host = cfg.host || srv.host;
    const user = cfg.username || srv.usernamePlain || 'admin';
    const pass = cfg.password || '';
    const port = Number(cfg.port || srv.port || 80);
    const secure = !!cfg.secure || !!srv.secure;
    const conn = { host, username: user, password: pass, port, secure };
    // Плагин платформы решает, как монтировать (createMedia).
    let plat = null;
    try { plat = await matchPlatform(conn, SDK); }
    catch (e) { if (process.env.IRMC_DEBUG === '1') console.log('[platforms] probe:', e.message); }
    if (plat) setServerPlatform(srv.id, plat.manifest.id).catch(() => {});
    if (!plat || !plat.impl || typeof plat.impl.createMedia !== 'function') {
      throw new Error('платформа не поддерживает виртуальные носители (нет модуля createMedia)');
    }
    // WS-ветка (HTML5 8.05F): переиспользуем токен живой KVM-сессии —
    // новый GET /kvm_session_token перевыпускает токен и может выбить
    // видео-канал; вьювер держит один токен на видео+медиа.
    const live = kvmClientForHost(host);
    const sessionCfg = (live && live.cfg && live.cfg.transport === 'ws' && live.cfg.kvmToken)
      ? { ...live.cfg, host }
      : await plat.impl.login(conn, SDK);
    if (activeCmdir) { try { activeCmdir.close(); } catch {} activeCmdir = null; }
    // Реальные учётные данные сервера (не temp-креды KVM) — для direct-режима AVMP.
    sessionCfg.directUser = user; sessionCfg.directPass = pass;
    const c = plat.impl.createMedia(sessionCfg, { isoPath: iso.isoPath(isoId) }, SDK);
    activeCmdir = c;
    await c.start();
    // [24]=1: сообщить BMC о старте media-redirection (KVM-канал), если умеет
    try { kvmClientForHost(host)?.mediaRedir(true); } catch {}
    return true;
  }
  function realUnmount() {
    if (activeCmdir) {
      // [24]=0: снять виртуальные устройства у гостя (если платформа умеет)
      try { kvmClientForHost(activeCmdir.cfg && activeCmdir.cfg.host)?.mediaRedir(false); } catch {}
      try { activeCmdir.close(); } catch {}
      activeCmdir = null;
    }
  }
  // Список монтирований (все серверы) — с именами серверов/образов
  if (url.pathname === '/api/mounts' && req.method === 'GET') {
    const list = await listServers(false);
    const byId = {}; for (const s of list) byId[s.id] = s.name || s.host;
    const mounts = await storage.getMounts();
    const out = Object.entries(mounts).filter(([serverId]) => req.srvOk(serverId)).map(([serverId, m]) => ({
      serverId, isoId: m.isoId, isoName: m.isoName, ts: m.ts, by: m.by || null,
      serverName: byId[serverId] || serverId,
    }));
    return json(res, 200, { ok: true, mounts: out });
  }
  // Живые метрики активного монтирования (активность/скорость передачи).
  // Схемы раздельные: S4 (s4-cdmedia, читает Node) и S2 (M2/Avocent-URS).
  if (url.pathname === '/api/mounts/stats' && req.method === 'GET') {
    const stats = (activeCmdir && typeof activeCmdir.stats === 'function') ? activeCmdir.stats() : null;
    return json(res, 200, { ok: true, stats });
  }
  // Восстановить монтирования после рестарта: по сохранённым записям заново
  // поднимаем редирект через модуль платформы (реально, а не «по конфигу»).
  if (url.pathname === '/api/mounts/recover' && req.method === 'POST') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    const mounts = await storage.getMounts();
    const results = [];
    for (const [serverId, m] of Object.entries(mounts).filter(([serverId]) => req.srvOk(serverId))) {
      const srv = await getServer(serverId);
      if (!srv) { results.push({ serverId, ok: false, error: 'сервер не найден' }); continue; }
      try { await realMount(srv, m.isoId); results.push({ serverId, ok: true, isoId: m.isoId }); }
      catch (e) { results.push({ serverId, ok: false, error: String(e.message || e) }); }
    }
    const ok = results.length > 0 && results.every((r) => r.ok);
    return json(res, ok ? 200 : 207, { ok, results });
  }
  // Метрики по IPMI (p.5): сенсоры (темп/кулеры) — из БД (последний опрос).
  // После рестарта данные сразу из базы, без «прогрева» кеша.
  if (url.pathname === '/api/ipmi/sensors' && req.method === 'GET') {
    const serverId = new URL(req.url, 'http://x').searchParams.get('serverId');
    if (serverId && !req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const list = filterServers(req.user, await listServers(false));
    if (serverId) {
      const c = db.pollCache(serverId);
      if (c) return json(res, 200, { ok: true, ...c });
      return json(res, 404, { ok: false, error: 'нет данных опроса' });
    }
    const out = {};
    for (const s of list) { const c = db.pollCache(s.id); if (c) out[s.id] = c; }
    return json(res, 200, { ok: true, sensors: out });
  }
  // SEL-события (журнал IPMI) по серверу — из БД (последний снимок SEL)
  if (url.pathname === '/api/ipmi/sel' && req.method === 'GET') {
    const serverId = new URL(req.url, 'http://x').searchParams.get('serverId');
    if (serverId && !req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const list = filterServers(req.user, await listServers(false));
    // Модель сервера (для поиска ошибок) — из БД: инвентарь или FRU.
    const modelOf = (id) => {
      try {
        const lk = db.getLastKnown(id);
        const inv = (lk && lk.inventory) || {};
        const m = inv['Model'] || inv['Product Name'] || inv['System Type'] || inv['Model Name'];
        if (m) return String(m);
      } catch {}
      try {
        const pc = db.pollCache(id);
        const fr = (pc && pc.fru) || {};
        const m = fr['product name'] || fr['Product Name'] || fr['board product'];
        if (m) return String(m);
      } catch {}
      return '';
    };
    if (serverId) {
      // Журнал читаем из НАКОПЛЕННЫХ событий (durable) — доступен и при
      // недоступном сервере; иначе — снимок последнего опроса.
      const model = modelOf(serverId);
      const sel = db.getSelEvents(serverId);
      if (sel.events.length) return json(res, 200, { ok: true, events: sel.events, ts: sel.ts, model });
      const c = db.pollCache(serverId);
      if (c) return json(res, 200, { ok: true, events: c.events || [], ts: c.ts, model });
      return json(res, 404, { ok: false, error: 'нет данных опроса' });
    }
    const out = {}, models = {};
    for (const s of list) {
      models[s.id] = modelOf(s.id);
      const sel = db.getSelEvents(s.id);
      if (sel.events.length) { out[s.id] = sel.events; continue; }
      const c = db.pollCache(s.id); if (c) out[s.id] = c.events || [];
    }
    return json(res, 200, { ok: true, sel: out, models });
  }
  // Отметка «просмотрено»: одно событие {serverId,id,ts,read} или всё {all,serverId?}.
  if (url.pathname === '/api/sel/read' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    const read = (body.read === 0 || body.read === false) ? 0 : 1;
    if (body.serverId && !req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    let changed = 0;
    if (body.all) changed = db.markAllSelRead(body.serverId || null, read);
    else if (body.serverId && body.id != null && body.ts != null) changed = db.markSelRead(body.serverId, String(body.id), String(body.ts), read);
    else return json(res, 400, { ok: false, error: 'нужны serverId+id+ts или all' });
    return json(res, 200, { ok: true, changed, unread: db.unreadSel() });
  }
  // Счётчики непрочитанных (бейджи «Журналы»/«Оповещения»).
  if (url.pathname === '/api/sel/unread' && req.method === 'GET') {
    return json(res, 200, { ok: true, ...db.unreadSel() });
  }
  // Питание/здоровье (chassis) — из БД
  if (url.pathname === '/api/ipmi/chassis' && req.method === 'GET') {
    const serverId = new URL(req.url, 'http://x').searchParams.get('serverId');
    if (serverId && !req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const list = filterServers(req.user, await listServers(false));
    if (serverId) {
      const c = db.pollCache(serverId);
      if (c) return json(res, 200, { ok: true, power: c.power, faults: c.faults, ts: c.ts });
      return json(res, 404, { ok: false, error: 'нет данных опроса' });
    }
    const out = {};
    for (const s of list) { const c = db.pollCache(s.id); if (c) out[s.id] = { power: c.power, faults: c.faults }; }
    return json(res, 200, { ok: true, chassis: out });
  }
  // Управление питанием (admin): {serverId, action} — chassis power
  // on|off|cycle|reset|soft. Команда уходит живому BMC; затем читаем
  // актуальный power status и пишем событие в журнал сервера.
  if (url.pathname === '/api/ipmi/power' && req.method === 'POST') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    const body = await readJson(req, res);
    if (!body || !body.serverId) return json(res, 400, { ok: false, error: 'serverId обязателен' });
    if (!req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const ACT = { on: 'Включить', off: 'Выключить (принудительно)', cycle: 'Цикл питания', reset: 'Перезагрузить (Reset)', soft: 'Выключить (штатно, ACPI)' };
    const action = String(body.action || '');
    if (!ACT[action]) return json(res, 400, { ok: false, error: 'неизвестное действие' });
    const srv = await getServer(body.serverId);
    if (!srv) return json(res, 404, { ok: false, error: 'server не найден' });
    const creds = { host: srv.host, username: srv.username, password: srv.password || '' };
    try {
      await ipmi.powerAction(creds, action);
      const st = await ipmi.readChassis(creds).catch(() => null);
      db.addEvent(body.serverId, 'warn', `Питание: ${ACT[action]} · ${req.user?.login || '?'}`);
      { const ac = actorOf(req.user); db.auditCommand({ serverId: srv.id, serverName: srv.name || srv.host, kind: 'power', actor: ac.actor, actorType: ac.actorType, ip: clientIp(req), meta: { action } }); }
      return json(res, 200, { ok: true, action, power: st ? st.power : null });
    } catch (e) {
      return json(res, 200, { ok: false, error: String(e.message || e) });
    }
  }
  // Сброс контроллера BMC (mc reset cold) — перезагрузка самого BMC.
  if (url.pathname === '/api/ipmi/bmc-reset' && req.method === 'POST') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    const body = await readJson(req, res);
    if (!body || !body.serverId) return json(res, 400, { ok: false, error: 'serverId обязателен' });
    if (!req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const mode = body.mode === 'warm' ? 'warm' : 'cold';
    const srv = await getServer(body.serverId);
    if (!srv) return json(res, 404, { ok: false, error: 'server не найден' });
    const creds = { host: srv.host, username: srv.username, password: srv.password || '' };
    try {
      // Платформа может иметь собственный сброс BMC (XCC — Redfish, IPMI выключен).
      let r = null;
      try {
        const conn = { host: srv.host, username: srv.username, password: srv.password || '', port: Number(srv.port || 443), secure: srv.secure !== false };
        const plat = await matchPlatform(conn, SDK);
        if (plat?.impl && typeof plat.impl.bmcReset === 'function') r = await plat.impl.bmcReset(creds, mode);
      } catch { /* нет платформенного сброса — fallback на IPMI */ }
      if (!r) r = await ipmi.mcReset(creds, mode);
      if (!r.sent) return json(res, 200, { ok: false, error: 'BMC не подтвердил сброс: ' + (r.raw || r.status || 'нет ответа') });
      db.addEvent(body.serverId, 'warn', `BMC: сброс контроллера (${mode}) · ${req.user?.login || '?'}`);
      { const ac = actorOf(req.user); db.auditCommand({ serverId: srv.id, serverName: srv.name || srv.host, kind: 'bmc-reset', actor: ac.actor, actorType: ac.actorType, ip: clientIp(req), meta: { mode } }); }
      return json(res, 200, { ok: true, mode, sent: true });
    } catch (e) {
      return json(res, 200, { ok: false, error: String(e.message || e) });
    }
  }
  // Жив ли BMC (для контроля возврата после mc reset).
  if (url.pathname === '/api/ipmi/bmc-status' && req.method === 'GET') {
    const serverId = new URL(req.url, 'http://x').searchParams.get('serverId');
    if (!serverId) return json(res, 400, { ok: false, error: 'serverId обязателен' });
    if (!req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const srv = await getServer(serverId);
    if (!srv) return json(res, 404, { ok: false, error: 'server не найден' });
    const creds = { host: srv.host, username: srv.username, password: srv.password || '' };
    const alive = await ipmi.mcAlive(creds);
    return json(res, 200, { ok: true, alive });
  }
  // Сетевые настройки BMC (lan print + mc info) — из БД, последний опрос.
  // MAC — часть данных (4a): в БД, в карточке, поиск по нему.
  if (url.pathname === '/api/ipmi/network' && req.method === 'GET') {
    const serverId = new URL(req.url, 'http://x').searchParams.get('serverId');
    if (serverId && !req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const list = filterServers(req.user, await listServers(false));
    if (serverId) {
      const c = db.pollCache(serverId);
      if (c) return json(res, 200, { ok: true, net: c.net || {}, ts: c.ts, up: c.up });
      return json(res, 404, { ok: false, error: 'нет данных опроса' });
    }
    const out = {};
    for (const s of list) { const c = db.pollCache(s.id); if (c) out[s.id] = c.net || {}; }
    return json(res, 200, { ok: true, network: out });
  }
  if (url.pathname === '/api/ipmi/metrics' && req.method === 'GET') {
    const serverId = new URL(req.url, 'http://x').searchParams.get('serverId');
    if (serverId && !req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const windowSec = Math.min(Number(new URL(req.url, 'http://x').searchParams.get('window')) || 86400, 30 * 86400);
    const build = (sid) => {
      const ping = db.series(sid, 'ping', windowSec);
      const up = ping.filter((r) => r[1] >= 1).length;
      return {
        temps: db.avgSeries(sid, 'temp:', windowSec),
        fans: db.avgSeries(sid, 'fan:', windowSec),
        response_ms: db.series(sid, 'response_ms', windowSec),
        ping,
        availPct: ping.length ? Math.round((100 * up) / ping.length * 10) / 10 : null,
        lastValues: db.lastValues()[sid] || {},
      };
    };
    if (serverId) return json(res, 200, { ok: true, ...build(serverId) });
    const out = {};
    const sids = Object.keys(db.lastValues()).filter((sid) => req.srvOk(sid));
    for (const sid of sids) out[sid] = build(sid);
    return json(res, 200, { ok: true, series: out });
  }
  // Примонтировать (admin): {serverId, isoId}
  if (url.pathname === '/api/mounts' && req.method === 'PUT') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    const body = await readJson(req, res);
    if (!body || !body.serverId || !body.isoId) return json(res, 400, { ok: false, error: 'serverId и isoId обязательны' });
    if (!req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const list = await listServers(false);
    const srv = list.find((s) => s.id === body.serverId);
    if (!srv) return json(res, 404, { ok: false, error: 'server не найден' });
    const img = await iso.openImage(body.isoId);
    if (!img) return json(res, 404, { ok: false, error: 'ISO не найден' });
    const stale = img.stream; try { stale.destroy(); } catch { }
    const m = await storage.setMount(body.serverId, { ...img.meta, isoId: body.isoId }, req.user?.login || null);
    const real = await realMount(srv, body.isoId).catch((e) => { console.error('[mount] редирект не удался:', e.message); return false; });
    db.addEvent(body.serverId, 'info', `Примонтирован ISO «${img.meta.name}» к ${srv.name || srv.host}` + (real ? '' : ' (ожидает открытой сессии)'));
    { const ac = actorOf(req.user); db.auditCommand({ serverId: srv.id, serverName: srv.name || srv.host, kind: 'iso', actor: ac.actor, actorType: ac.actorType, ip: clientIp(req), meta: { op: 'mount', iso: img.meta.name } }); }
    return json(res, 200, { ok: true, mount: m, real });
  }
  // Отмонтировать (admin)
  if (url.pathname.startsWith('/api/mounts/') && req.method === 'DELETE') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'права администратора' });
    const serverId = decodeURIComponent(url.pathname.slice('/api/mounts/'.length));
    if (!req.srvOk(serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    const m = await storage.getMount(serverId);
    let srv = null;
    if (m) {
      const list = await listServers(false);
      srv = list.find((s) => s.id === serverId) || null;
      if (srv) realUnmount();
    }
    const ok = await storage.clearMount(serverId);
    if (ok) {
      db.addEvent(serverId, 'info', 'Отмонтирован ISO');
      const ac = actorOf(req.user);
      db.auditCommand({ serverId, serverName: srv ? (srv.name || srv.host) : null, kind: 'iso', actor: ac.actor, actorType: ac.actorType, ip: clientIp(req), meta: { op: 'unmount', iso: (m && m.isoName) || null } });
    }
    return json(res, ok ? 200 : 404, { ok });
  }

  if (url.pathname === '/api/discover' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    let cfg;
    try { cfg = body.serverId ? await getServer(body.serverId) : body; } catch { return json(res, 400, { ok: false, error: 'local read failed' }); }
    if (!cfg) return json(res, 400, { ok: false, error: 'server not found' });
    if (body.serverId && !req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    try {
      const d = await discover(cfg);
      return json(res, 200, { ok: true, discover: d });
    } catch (e) { return json(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  // --- авторизация --------------------------------------------------------
  // Сессии в памяти: токен -> userId. Токен приходит в заголовке
  // Authorization: Bearer / X-Session (добавляет фронт). Дальше все /api/*
  // требуют входа; мутации — роли admin.
  async function authUser(req) {
    const h = req.headers['authorization'] || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : (req.headers['x-session'] || null);
    if (!token) return null;
    const uid = authSessions.get(token);
    if (uid) {
      try {
        const u = (await listUsers()).find((x) => x.id === uid);
        return u && u.enabled ? u : null;
      } catch { return null; }
    }
    // Не сессия браузера — пробуем API-токен (ic_..., см. tokens-store.js):
    // принципал {type:'token', level, servers} вместо пользователя.
    try { return await verifyToken(token, req.socket && req.socket.remoteAddress); } catch { return null; }
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    let u;
    try { u = await verifyPasswordByLogin(body.login, body.password || ''); }
    catch (e) { console.error('[login] users:', e.message); return json(res, 500, { ok: false, error: 'хранилище пользователей недоступно' }); }
    if (!u || !u.enabled) return json(res, 200, { ok: false, error: 'Неверный логин или пароль' });
    const token = randomUUID();
    authSessions.set(token, u.id);
    return json(res, 200, { ok: true, token, user: u });
  }

  if (url.pathname === '/api/me' && req.method === 'GET') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { ok: false, error: 'требуется вход' });
    return json(res, 200, { ok: true, user: u });
  }

  if (url.pathname === '/api/logout' && req.method === 'POST') {
    const h = req.headers['authorization'] || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : req.headers['x-session'];
    if (token) authSessions.delete(token);
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/me/password' && req.method === 'POST') {
    const u = await authUser(req);
    if (!u) return json(res, 401, { ok: false, error: 'требуется вход' });
    const body = await readJson(req, res);
    if (!body) return;
    const r = await updatePassword(u.id, body.current, body.next);
    return json(res, r.ok ? 200 : 400, r);
  }

  // --- пользователи и права ----------------------------------------------
  if (url.pathname === '/api/users' && req.method === 'GET') {
    try { return json(res, 200, { ok: true, users: await listUsers() }); }
    catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname === '/api/users' && req.method === 'POST') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'требуются права администратора' });
    const body = await readJson(req, res);
    if (!body) return;
    try { return json(res, 200, { ok: true, user: await saveUser(body) }); }
    catch (e) { return json(res, 400, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname.startsWith('/api/users/') && req.method === 'PUT') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'требуются права администратора' });
    const id = decodeURIComponent(url.pathname.slice('/api/users/'.length));
    const body = await readJson(req, res);
    if (!body) return;
    try {
      const u = await updateUser(id, body);
      if (!u) return json(res, 404, { ok: false, error: 'user not found' });
      return json(res, 200, { ok: true, user: u });
    } catch (e) { return json(res, 400, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname.startsWith('/api/users/') && req.method === 'DELETE') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'требуются права администратора' });
    const id = decodeURIComponent(url.pathname.slice('/api/users/'.length));
    try {
      const r = await deleteUser(id, req.user.id);
      return json(res, r.ok ? 200 : 400, r);
    } catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  // --- API-токены (вкладка «Пользователи → API») -----------------------------
  // Машинный доступ к /api/* по Bearer ic_... без логина/пароля: уровень
  // ro/rw/all, привязка к серверам, срок, отзыв, ротация. Секрет показывается
  // один раз при создании/ротации (в хранилище — только sha256-хэш).
  if (url.pathname === '/api/tokens' || url.pathname.startsWith('/api/tokens/')) {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'требуются права администратора' });
  }
  if (url.pathname === '/api/tokens' && req.method === 'GET') {
    try { return json(res, 200, { ok: true, tokens: await listTokens(), levels: LEVELS }); }
    catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }
  if (url.pathname === '/api/tokens' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    try {
      const r = await createToken({ name: body.name, level: body.level, servers: body.servers, expiresInDays: body.expiresInDays, createdBy: req.user.login });
      db.addEvent(null, 'info', `API-токен создан · ${r.token.name} · ${r.token.level}${r.token.servers.length ? ' · серверов: ' + r.token.servers.length : ' · весь парк'} · ${req.user.login}`);
      return json(res, 200, { ok: true, token: r.token, secret: r.secret });
    } catch (e) { return json(res, 400, { ok: false, error: String(e.message || e) }); }
  }
  if (url.pathname.startsWith('/api/tokens/') && req.method === 'PUT') {
    const id = decodeURIComponent(url.pathname.slice('/api/tokens/'.length));
    const body = await readJson(req, res);
    if (!body) return;
    try {
      const r = await updateToken(id, body);
      if (!r) return json(res, 404, { ok: false, error: 'токен не найден' });
      if (body.rotate) db.addEvent(null, 'info', `API-токен ротирован · ${r.token.name} · ${req.user.login}`);
      return json(res, 200, { ok: true, token: r.token, secret: r.secret || null });
    } catch (e) { return json(res, 400, { ok: false, error: String(e.message || e) }); }
  }
  if (url.pathname.startsWith('/api/tokens/') && req.method === 'DELETE') {
    const id = decodeURIComponent(url.pathname.slice('/api/tokens/'.length));
    try {
      const ok = await deleteToken(id);
      if (ok) db.addEvent(null, 'info', `API-токен удалён · ${req.user.login}`);
      return json(res, ok ? 200 : 404, { ok });
    } catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  // Наблюдаемость «универсальной консоли»: все живые сессии ядра (admin).
  if (url.pathname === '/api/sessions' && req.method === 'GET') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: 'требуются права администратора' });
    const list = [...sessions.values()].map((s) => ({
      token: s.token, serverId: s.serverId || null, name: s.name, host: s.host,
      state: s.state, width: s.width, height: s.height, engine: s.engine || null,
      actor: s.actor || null, actorType: s.actorType || null, actorIp: s.actorIp || null, startedAt: s.startedAt || null,
      clients: s.clients ? s.clients.size : 0, apiToken: s.apiToken || null,
      hidLayout: s.hidLayout || null, lastApiAt: s.lastApiAt || null, lastFrameAt: s.lastFrameAt || null,
      status: (s.status || []).slice(-4),
    }));
    return json(res, 200, { ok: true, sessions: list });
  }

  if (url.pathname === '/api/servers' && req.method === 'GET') {
    try {
      const list = filterServers(req.user, await listServers(false));
      // Аудит для дерева: живая консольная сессия (общая для всех браузеров —
      // sessionsByHost глобальна) и время последней консоли из БД.
      const last = db.auditLastConsole();
      for (const s of list) {
        const sess = [...sessions.values()].find((x) => (x.serverId && x.serverId === s.id) || (!x.serverId && x.host === s.host));
        if (sess) s.consoleActive = { actor: sess.actor || null, actorType: sess.actorType || null, ip: sess.actorIp || null, since: sess.startedAt || null };
        s.lastConsoleAt = last[s.id] || null;
      }
      return json(res, 200, { servers: list });
    }
    catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  // Журнал аудита: консольные сессии и команды (кто/когда/откуда).
  if (url.pathname === '/api/audit' && req.method === 'GET') {
    const limit = Number(url.searchParams.get('limit')) || 200;
    const serverId = url.searchParams.get('serverId') || null;
    const kind = url.searchParams.get('kind') || null;
    const rows = db.auditList({ limit, serverId, kind }).filter((r) => req.srvOk(r.serverId));
    return json(res, 200, { ok: true, audit: rows });
  }

  // Каталог модулей платформ (для вкладки «Шаблоны»): что предоставляет
  // каждый шаблон — модели/прошивки, возможности, порты/доступ, статус.
  if (url.pathname === '/api/platforms' && req.method === 'GET') {
    try { return json(res, 200, { ok: true, modules: await listPlatforms() }); }
    catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }
  // Привязка серверов к шаблонам — ТОЛЬКО из хранилища (servers.json),
  // БЕЗ сетевых проб к железу: вкладка «Шаблоны» должна открываться мгновенно.
  // id платформы записывается ядром при подборе (коннект/маунт/добавление).
  if (url.pathname === '/api/platforms/servers' && req.method === 'GET') {
    try {
      const list = await listServers(false);
      const servers = list.map((s) => ({
        id: s.id, name: s.name || s.host, host: s.host, port: s.port || 80, secure: !!s.secure,
        moduleId: s.platform || null, moduleTitle: null,
      }));
      return json(res, 200, { ok: true, servers });
    } catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  // Комбинированная проба сервера (модалка «Пробник» во вкладке «Шаблоны» и
  // при проверке добавляемого сервера). Стриминг NDJSON: стадии появляются
  // в реальном времени. Порядок: доступность (ping/порты) -> IPMI -> HTTP(S).
  // {serverId} — сохранённый сервер; либо сырые {host,port,secure,username,password}.
  if (url.pathname === '/api/platforms/probe' && req.method === 'POST') {
    const body = await readJson(req, res);
    if (!body) return;
    let cfg = null;
    try { cfg = body.serverId ? await getServer(body.serverId) : body; } catch {}
    if (!cfg || !cfg.host) return json(res, 400, { ok: false, error: 'host required' });
    if (body.serverId && !req.srvOk(body.serverId)) return json(res, 403, { ok: false, error: 'сервер вне прав токена' });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const send = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch {} };
    const t0 = Date.now();
    const ms = () => Date.now() - t0;
    const save = async (id) => { if (body.serverId && id) { try { await setServerPlatform(body.serverId, id); } catch {} } };
    try {
      // Стадия 1: доступность — ping + TCP-порты (без HTTP-запроса).
      send({ stage: 'reach', state: 'run' });
      const host = cfg.host, port = Number(cfg.port || 80);
      const [ping, tcp] = await Promise.all([
        pingChannel(host, 3000).catch(() => null),
        tcpPort(host, port, 4000).catch(() => false),
      ]);
      const tcp443 = (port === 443) ? tcp : await tcpPort(host, 443, 4000).catch(() => false);
      const reachable = !!(ping || tcp || tcp443);
      send({ stage: 'reach', state: 'done', ping, tcp, tcp443, reachable, ms: ms() });
      if (!reachable) { send({ stage: 'result', state: 'done', moduleId: null, reason: 'недоступен', ms: ms() }); res.end(); return; }

      // Стадия 2: IPMI-подпись (быстро) -> сопоставление по manifest.signatures.ipmi.
      let ipmiId = null;
      if (cfg.username) {
        send({ stage: 'ipmi', state: 'run' });
        try {
          const r = await ipmi.readNetwork(cfg);
          const n = r.net || {};
          ipmiId = { manufacturer: n.manufacturer || '', productId: parseInt(String(n.productId), 10) || null, bmcFirmware: n.bmcFirmware || '' };
          send({ stage: 'ipmi', state: 'done', ...ipmiId, ms: ms() });
        } catch (e) { send({ stage: 'ipmi', state: 'error', error: String(e.message || e), ms: ms() }); }
      } else {
        send({ stage: 'ipmi', state: 'skip', reason: 'нет учётных данных', ms: ms() });
      }
      if (ipmiId) {
        const m = await matchPlatformByIpmi(ipmiId, SDK).catch(() => null);
        if (m) { await save(m.manifest.id); send({ stage: 'result', state: 'done', moduleId: m.manifest.id, moduleTitle: m.manifest.title, via: 'ipmi', ms: ms() }); res.end(); return; }
        send({ stage: 'ipmi', state: 'nomatch', ms: ms() });
      }

      // Стадия 3: HTTP(S)-пробы модулей (последняя — веб может виснуть).
      send({ stage: 'web', state: 'run' });
      let m = null;
      try { m = await matchPlatform({ host: cfg.host, port: cfg.port || 80, secure: !!cfg.secure, username: cfg.username || '', password: cfg.password || '' }, SDK); } catch {}
      send({ stage: 'web', state: 'done', matched: !!m, ms: ms() });
      await save(m && m.manifest.id);
      send({ stage: 'result', state: 'done', moduleId: m ? m.manifest.id : null, moduleTitle: m ? m.manifest.title : null, via: m ? 'web' : null, ms: ms() });
      res.end();
      return;
    } catch (e) { send({ stage: 'result', state: 'error', error: String(e.message || e), ms: ms() }); res.end(); return; }
  }

  if (url.pathname === '/api/servers' && req.method === 'POST') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: "требуются права администратора" });
    const body = await readJson(req, res);
    if (!body) return;
    try {
      const saved = await saveServer(body);
      // Определить платформу в фоне (не блокируя ответ) и запомнить привязку,
      // чтобы «Шаблоны» сразу её показывали — без проб при открытии вкладки.
      matchPlatform({ host: body.host, port: Number(body.port || 80), secure: !!body.secure, username: body.username || '', password: body.password || '' }, SDK)
        .then((m) => { if (m) return setServerPlatform(saved.id, m.manifest.id); })
        .catch(() => {});
      return json(res, 200, { ok: true, id: saved.id, name: saved.name });
    } catch (e) { return json(res, 400, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname.startsWith('/api/servers/') && req.method === 'PUT') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: "требуются права администратора" });
    const id = decodeURIComponent(url.pathname.slice('/api/servers/'.length));
    const body = await readJson(req, res);
    if (!body) return;
    try {
      const updated = await updateServer(id, body);
      if (!updated) return json(res, 404, { ok: false, error: 'server not found' });
      return json(res, 200, { ok: true, server: updated });
    } catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname.startsWith('/api/servers/') && req.method === 'DELETE') {
    if (!isAdminPrincipal(req.user)) return json(res, 403, { ok: false, error: "требуются права администратора" });
    const id = decodeURIComponent(url.pathname.slice('/api/servers/'.length));
    try {
      const ok = await deleteServer(id);
      return json(res, ok ? 200 : 404, { ok });
    } catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  if (url.pathname === '/favicon.ico') return plain(res, '', 204);

  if (url.pathname.startsWith('/novnc/')) {
    const rel = url.pathname.slice('/novnc/'.length) || 'vnc.html';
    const fpath = path.normalize(path.join(ROOT, 'web', 'novnc', rel));
    if (!fpath.startsWith(path.join(ROOT, 'web', 'novnc'))) return plain(res, 'bad path', 403);
    // shell приложения не кэшируем — обновления должны применять сразу
    const noStore = rel === 'vnc.html' || !/\.[a-z0-9]+$/i.test(rel);
    try {
      const data = await readFile(fpath);
      // no-cache + Last-Modified для ассетов: браузер ВСЕГДА ревалидирует
      // (304 дешёвый), правки вида фикса декодера применяются без hard-refresh.
      const st = await fsStat(fpath);
      const lm = st.mtime.toUTCString();
      const cc = noStore ? { 'cache-control': 'no-store' } : { 'cache-control': 'no-cache' };
      if (req.headers['if-modified-since'] === lm) { res.writeHead(304, { ...cc, 'last-modified': lm }); return res.end(); }
      return res.writeHead(200, { 'content-type': mimeFor(fpath), 'last-modified': lm, ...cc }).end(data);
    } catch {
      // Directory/extension-less routes -> vnc.html; otherwise 404 (never return
      // HTML for a .js/.css request, that breaks ES modules).
      if (!/\.[a-z0-9]+$/i.test(rel)) {
        try {
          const html = await readFile(path.join(ROOT, 'web', 'novnc', 'vnc.html'));
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(html);
        } catch { /* fallthrough */ }
      }
      return plain(res, 'no novnc asset', 404);
    }
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    try {
      const html = await readFile(path.join(ROOT, 'web', 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(html);
    } catch {
      return plain(res, 'no web/index.html');
    }
  }

  // Статические модули фронтенда (разрез монолита index.html) — /css/* и /js/*.
  // Не кэшируем: обновления должны применять сразу.
  if (/^\/(css|js|img)\//.test(url.pathname)) {
    const rel = url.pathname.slice(1);
    const fpath = path.normalize(path.join(ROOT, 'web', rel));
    if (!fpath.startsWith(path.join(ROOT, 'web'))) return plain(res, 'bad path', 403);
    try {
      const data = await readFile(fpath);
      res.writeHead(200, { 'content-type': mimeFor(fpath), 'cache-control': 'no-store' });
      return res.end(data);
    } catch {
      return plain(res, 'no asset', 404);
    }
  }

  plain(res, 'not found', 404);
});

function readJson(req, res) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { resolve(null); json(res, 400, { ok: false, error: 'bad json' }); }
    });
    req.on('error', () => resolve(null));
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function plain(res, text, code = 200) {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};
function mimeFor(fpath) {
  const ext = path.extname(fpath).toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

function waitLive(sess, ms) {
  return new Promise((resolve) => {
    if (sess.state !== 'starting') return resolve(sess.state);
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (sess.state !== 'starting' || Date.now() - t0 > ms) { clearInterval(iv); resolve(sess.state); }
    }, 100);
  });
}

// WebSocket upgrade for the RFB/VNC console stream.
// noVNC requires the 'binary' subprotocol to allow Security None.
const wss = new WebSocketServer({
  noServer: true,
  // Сжатие WS-фреймов (permessage-deflate): RFB-idёт raw-пикселями, кадр
  // 1024x768 = 3 МБ; по VPN это десятки секунд. Дефлейт сжимает экран
  // текста в ~50-200 КБ. Браузер согласует автоматически. Порог 1КБ —
  // мелочь (кейсты) не жмём, бережём CPU.
  perMessageDeflate: { threshold: 1024 },
  handleProtocols: (set) => (set && set.has('binary') ? 'binary' : (set && set.size ? [...set][0] : undefined)),
});
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/vnc') {
    const token = url.searchParams.get('token');
    const sess = token && sessions.get(token);
    if (!sess) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
    // cli может быть временно null (движок переподключается к BMC) — НЕ 409:
    // noVNC переживёт паузу (ServerInit 0x0, затем DesktopSize+кадр когда
    // движок вернётся). 409 здесь раньше ронял reconnect-цикл noVNC.
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (ws.protocol) { /* keep negotiated subprotocol */ }
      sess.clients.add(ws);
      // Клиенты могут приходить и уходить в любом количестве — сессия iRMC
      // живёт независимо от браузерных подключений (рвётся только вручную).
      ws.on('close', () => { sess.clients.delete(ws); });
      attachVnc(ws, sess);
    });
  } else {
    socket.destroy();
  }
});

// Слушаем только локальный адрес (наружу — nginx). HOST можно переопределить.
// Прошлый процесс мог умереть с живыми сессиями — закрываем их в аудите
// с пометкой interrupted (реально на BMC консоль могла остаться занятой).
try { const nInt = db.auditInterrupted(); if (nInt) console.log(`[db] аудит: закрыто незавершённых сессий: ${nInt}`); } catch {}
const HOST = process.env.HOST || '127.0.0.1';
// Страховка: одиночная I/O-ошибка (например, недоступен data-файл) не должна
// вешать весь сервер — пишем в лог и живём дальше.
process.on('unhandledRejection', (e) => { console.error('[unhandledRejection]', e && e.stack ? e.stack : e); });
process.on('uncaughtException', (e) => { console.error('[uncaughtException]', e && e.stack ? e.stack : e); });

server.listen(PORT, HOST, () => {
  console.log(`iRMC Viewer bridge running at http://${HOST}:${PORT}`);
  console.log('Left panel: servers. Right: details + Launch console (noVNC).');
  console.log('GET /api/servers lists stored servers (credentials encrypted at rest).');
});

// === Сбор IPMI (p.5): интервальный опрос по LAN -> SQLite (data/db/) ==
// RMCP+/UDP (623/664), отдельный канал — НЕ трогает AVR/TCP-консоль, поэтому
// не блокирует и не ломает KVM-сессии вьювера.
// Три канала доступности (независимы, могут отваливаться по одному):
//   ping — ICMP-эхо; web — TCP-коннект к web-порту iRMC (БЕЗ HTTP-запроса
//   и входа — не занимаем веб-сессию BMC); ipmi — факт опроса RMCP+.
// Один опрос = одна транзакция (server/db.js recordPoll): справочники,
// состояние, история изменений, SEL-дедуп (UNIQUE в БД — переживает
// рестарты), журнал опросов. Упавший опрос не затирает прошлое состояние
// сервера — в БД видно, что успело собраться до отказа.
let sensorBusy = false;
async function pollSensors() {
  if (sensorBusy) return;
  sensorBusy = true;
  try {
    const list = await listServers(false);
    await Promise.all(list.filter((s) => s.host).map(async (s) => {
      const t0 = Date.now();
      // ping/web параллельно с IPMI: каждый канал фиксируется сам по себе
      const channelsPromise = checkChannels({ host: s.host, port: s.port, secure: s.secure })
        .catch(() => null);
      try {
        const cfg = await getServer(s.id);
        if (!cfg || !cfg.username) return;
        const r = await ipmi.readAll(cfg);
        const ch = await channelsPromise;
        db.recordPoll(s.id, r, Date.now() - t0, Date.now(), ch);
      } catch (e) {
        const ch = await channelsPromise;
        db.recordPollFailure(s.id, Date.now() - t0, String((e && e.message) || e), Date.now(), ch);
      }
    }));
  } finally { sensorBusy = false; }
}
setInterval(pollSensors, 60000);
pollSensors();
// Фоновый прогрев привязок «сервер → платформа» для вкладки «Шаблоны».
// Сама вкладка мгновенна и в сеть НЕ ходит; привязки один раз заполняются
// здесь, в фоне, для серверов, у которых platform ещё неизвестен.
(async function warmPlatforms() {
  try {
    const list = await listServers(false);
    await Promise.all(list.filter((s) => !s.platform).map(async (s) => {
      try {
        const cfg = await getServer(s.id);
        if (!cfg) return;
        const m = await matchPlatform({ host: cfg.host, port: cfg.port || 80, secure: !!cfg.secure, username: cfg.username || '', password: cfg.password || '' }, SDK);
        if (m) await setServerPlatform(s.id, m.manifest.id);
      } catch {}
    }));
  } catch {}
})();
// Ретеншн истории (п.5.5): чистка > 30 дней каждые 6 часов
setInterval(() => { try { db.prune(30); } catch {} }, 6 * 3600 * 1000);

// KVM-сессии, поднятые API-токенами: авто-закрытие по простою. Агент мог
// упасть без /api/disconnect — узел не должен оставаться «забитым» навсегда
// (одна консоль на BMC). Браузерные сессии (есть WS-клиенты) не трогаем.
// Простой = нет запросов keys/snapshot/session/disconnect. TTL: env
// IRMC_API_KVM_TTL_MIN (минут, по умолчанию 15).
const API_KVM_TTL_MS = (Number(process.env.IRMC_API_KVM_TTL_MIN) || 15) * 60000;
setInterval(() => {
  for (const s of [...sessions.values()]) {
    if (!s.apiToken || s.manualClose) continue;
    if (s.clients && s.clients.size) continue;
    if (Date.now() - (s.lastApiAt || s.startedAt) > API_KVM_TTL_MS) {
      try { db.addEvent(s.serverId || null, 'info', `API-сессия консоли закрыта по простою (${Math.round(API_KVM_TTL_MS / 60000)} мин)`); } catch {}
      s.manualClose = true;
      closeSession(s);
    }
  }
}, 60000);


// Graceful shutdown (слой A): при остановке закрываем все консольные
// сессии к iRMC (ClientDisconnect 0xd8), чтобы не оставлять висящие сессии.
// Даём 1.5 с на отправку 0xd8 (сокетные записи в очереди) — systemd бьёт
// SIGKILL по TimeoutStopSec, а без этих пакетов на BMC копятся призраки.
let shuttingDown = false;
function shutdownAllSessions() {
  if (shuttingDown) return;
  shuttingDown = true;
  // Вирт-медиа раньше консоли: media-сессия опирается на KVM-сессию,
  // штатный release (0x0220/0xd8) иначе BMC держит диск до ребута (login status 3).
  if (activeCmdir) { try { activeCmdir.close(); } catch { } activeCmdir = null; }
  for (const sess of [...sessions.values()]) {
    sess.manualClose = true; // не плодить реконнекты при остановке
    try { closeSession(sess); } catch { }
  }
  try { wss.close(); } catch { }
}
function bye() {
  const had = sessions.size || activeCmdir;
  shutdownAllSessions();
  if (!had) process.exit(0);
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
process.on('beforeExit', shutdownAllSessions);
