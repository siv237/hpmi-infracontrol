// Хранилище API-токенов (вкладка «Пользователи → API»).
// Токен — долгоживущий ключ машинного доступа к /api/* (агенты, скрипты):
// не требует логина/пароля, живёт между рестартами сервера, отзываем.
//
// Секрет (Bearer ic_...) хранится ТОЛЬКО как sha256-хэш — токен это
// bearer-секрет с высокой энтропией, как пароль; plaintext отдаётся один раз
// при создании/ротации и больше не показывается.
//
// Уровень (level):
//   ro  — только чтение (инвентарь, метрики, состояние/снимки консоли)
//   rw  — чтение + управление (консоль/ввод, ISO, питание)
//   all — всё, включая админские операции (серверы, пользователи, токены)
// servers — список id серверов; пустой список = весь парк.
//
// Совместимость: /api/login и сессии браузера не затронуты — токен это
// отдельный тип принципала в Authorization: Bearer.

import crypto from 'node:crypto';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// INFRA_DATA_DIR — переопределение для unit-тестов (изолированный каталог).
const DATA_DIR = process.env.INFRA_DATA_DIR || path.join(__dirname, '..', 'data');
const TOKENS_FILE = path.join(DATA_DIR, 'apitokens.json');

export const SECRET_PREFIX = 'ic_';
export const LEVELS = { ro: 'Только чтение', rw: 'Чтение и управление', all: 'Полный доступ' };

function hashSecret(plain) {
  return crypto.createHash('sha256').update(String(plain), 'utf8').digest('hex');
}

function equalHex(a, b) {
  const ha = Buffer.from(String(a || ''), 'hex');
  const hb = Buffer.from(String(b || ''), 'hex');
  return ha.length === hb.length && ha.length > 0 && crypto.timingSafeEqual(ha, hb);
}

function mask(t) {
  return {
    id: t.id, name: t.name, level: t.level,
    servers: Array.isArray(t.servers) ? t.servers.slice() : [],
    prefix: t.prefix, enabled: !!t.enabled,
    createdAt: t.createdAt, createdBy: t.createdBy || null,
    expiresAt: t.expiresAt || null, lastUsedAt: t.lastUsedAt || null,
    lastUsedIp: t.lastUsedIp || null,
  };
}

async function readDb() {
  try { return JSON.parse(await readFile(TOKENS_FILE, 'utf8')); } catch { return []; }
}
async function writeDb(db) {
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = TOKENS_FILE + '.tmp';
  await writeFile(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  await rename(tmp, TOKENS_FILE);
}

function cleanServers(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => String(x).trim()).filter(Boolean))];
}

// Создание: возвращает { token: mask, secret } — secret одноразовый.
export async function createToken({ name, level, servers, expiresInDays, createdBy }) {
  const db = await readDb();
  const lvl = LEVELS[level] ? level : 'ro';
  const secret = SECRET_PREFIX + crypto.randomBytes(24).toString('hex');
  const exp = Number(expiresInDays);
  const t = {
    id: crypto.randomUUID(),
    name: String(name || '').trim() || 'token',
    level: lvl,
    servers: cleanServers(servers),
    hash: hashSecret(secret),
    prefix: secret.slice(0, SECRET_PREFIX.length + 8) + '…',
    enabled: true,
    createdAt: new Date().toISOString(),
    createdBy: createdBy || null,
    expiresAt: Number.isFinite(exp) && exp > 0
      ? new Date(Date.now() + exp * 86400000).toISOString() : null,
    lastUsedAt: null,
  };
  db.push(t);
  await writeDb(db);
  return { token: mask(t), secret };
}

// Патч: name/level/servers/enabled/expiresAt/rotate. rotate — новый секрет
// (старый перестаёт работать немедленно); secret возвращается одноразово.
export async function updateToken(id, patch) {
  const db = await readDb();
  const t = db.find((x) => x.id === id);
  if (!t) return null;
  if (patch.name !== undefined) t.name = String(patch.name).trim() || t.name;
  if (patch.level !== undefined) {
    if (!LEVELS[patch.level]) throw new Error('unknown level');
    t.level = patch.level;
  }
  if (patch.servers !== undefined) t.servers = cleanServers(patch.servers);
  if (patch.enabled !== undefined) t.enabled = !!patch.enabled;
  if (patch.expiresAt !== undefined) t.expiresAt = patch.expiresAt ? new Date(patch.expiresAt).toISOString() : null;
  let secret = null;
  if (patch.rotate) {
    secret = SECRET_PREFIX + crypto.randomBytes(24).toString('hex');
    t.hash = hashSecret(secret);
    t.prefix = secret.slice(0, SECRET_PREFIX.length + 8) + '…';
  }
  await writeDb(db);
  return secret ? { token: mask(t), secret } : { token: mask(t) };
}

export async function deleteToken(id) {
  const db = await readDb();
  const next = db.filter((x) => x.id !== id);
  if (next.length === db.length) return false;
  await writeDb(next);
  return true;
}

export async function listTokens() {
  return (await readDb()).map(mask);
}

// Проверка Bearer-токена. Возвращает mask+hash-принципал или null.
// lastUsedAt пишется не чаще раза в минуту (не долбить файл на каждый запрос).
export async function verifyToken(plain, remoteIp) {
  const s = String(plain || '');
  if (!s.startsWith(SECRET_PREFIX) || s.length < 20) return null;
  const db = await readDb();
  const h = hashSecret(s);
  const t = db.find((x) => equalHex(x.hash, h));
  if (!t || !t.enabled) return null;
  if (t.expiresAt && new Date(t.expiresAt).getTime() < Date.now()) return null;
  const last = t.lastUsedAt ? new Date(t.lastUsedAt).getTime() : 0;
  if (Date.now() - last > 60000) {
    t.lastUsedAt = new Date().toISOString();
    t.lastUsedIp = remoteIp || null;
    await writeDb(db).catch(() => {});
  }
  return {
    type: 'token', id: t.id, name: t.name,
    login: 'api:' + t.name, role: 'token',
    level: t.level, servers: Array.isArray(t.servers) ? t.servers.slice() : [],
  };
}
