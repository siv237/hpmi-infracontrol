import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Изолированное хранилище токенов: INFRA_DATA_DIR должен быть задан ДО импорта
// tokens-store (каталог вычисляется при загрузке модуля).
process.env.INFRA_DATA_DIR = mkdtempSync(join(tmpdir(), 'infra-tokens-'));

const acl = await import('../server/acl.js');
const store = await import('../server/tokens-store.js');

// --- acl: зоны маршрутов ----------------------------------------------------
test('routeArea: ключевые маршруты по зонам', () => {
  assert.equal(acl.routeArea('GET', '/api/servers'), 'read');
  assert.equal(acl.routeArea('GET', '/api/overview'), 'read');
  assert.equal(acl.routeArea('GET', '/api/ipmi/sensors'), 'read');
  assert.equal(acl.routeArea('GET', '/api/snapshot/abc'), 'read');
  assert.equal(acl.routeArea('GET', '/api/session/abc'), 'read');
  assert.equal(acl.routeArea('GET', '/api/iso'), 'read');
  assert.equal(acl.routeArea('POST', '/api/connect'), 'manage');
  assert.equal(acl.routeArea('POST', '/api/keys'), 'manage');
  assert.equal(acl.routeArea('POST', '/api/disconnect'), 'manage');
  assert.equal(acl.routeArea('POST', '/api/ipmi/power'), 'manage');
  assert.equal(acl.routeArea('PUT', '/api/mounts'), 'manage');
  assert.equal(acl.routeArea('DELETE', '/api/mounts/srv1'), 'manage');
  assert.equal(acl.routeArea('POST', '/api/servers'), 'admin');
  assert.equal(acl.routeArea('POST', '/api/users'), 'admin');
  assert.equal(acl.routeArea('POST', '/api/tokens'), 'admin');
  assert.equal(acl.routeArea('DELETE', '/api/tokens/xyz'), 'admin');
  assert.equal(acl.routeArea('GET', '/api/me'), null); // самообслуживание
});

test('levelAllows: ro/rw/all по зонам', () => {
  assert.equal(acl.levelAllows('ro', 'read'), true);
  assert.equal(acl.levelAllows('ro', 'manage'), false);
  assert.equal(acl.levelAllows('ro', 'admin'), false);
  assert.equal(acl.levelAllows('rw', 'read'), true);
  assert.equal(acl.levelAllows('rw', 'manage'), true);
  assert.equal(acl.levelAllows('rw', 'admin'), false);
  assert.equal(acl.levelAllows('all', 'read'), true);
  assert.equal(acl.levelAllows('all', 'manage'), true);
  assert.equal(acl.levelAllows('all', 'admin'), true);
  assert.equal(acl.levelAllows('bogus', 'read'), false);
  assert.equal(acl.levelAllows('ro', null), true); // зона не определена — не мешает
});

test('tokenAllows: принципал vs маршрут', () => {
  const ro = { type: 'token', level: 'ro', servers: [] };
  const rw = { type: 'token', level: 'rw', servers: [] };
  assert.equal(acl.tokenAllows(ro, 'GET', '/api/servers'), true);
  assert.equal(acl.tokenAllows(ro, 'POST', '/api/keys'), false);
  assert.equal(acl.tokenAllows(rw, 'POST', '/api/keys'), true);
  assert.equal(acl.tokenAllows(rw, 'POST', '/api/users'), false);
});

test('serverAllowed/filterServers: привязка токена к машинам', () => {
  const all = { type: 'token', level: 'rw', servers: [] };
  const one = { type: 'token', level: 'rw', servers: ['s1'] };
  const human = { role: 'user' };
  assert.equal(acl.serverAllowed(all, 's9'), true);
  assert.equal(acl.serverAllowed(one, 's1'), true);
  assert.equal(acl.serverAllowed(one, 's2'), false);
  assert.equal(acl.serverAllowed(human, 'что угодно'), true);
  const list = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];
  assert.deepEqual(acl.filterServers(one, list), [{ id: 's1' }]);
  assert.deepEqual(acl.filterServers(all, list), list);
  assert.deepEqual(acl.filterServers(human, list), list);
});

test('isAdminPrincipal: человек-admin и токен all', () => {
  assert.equal(acl.isAdminPrincipal({ role: 'admin' }), true);
  assert.equal(acl.isAdminPrincipal({ role: 'user' }), false);
  assert.equal(acl.isAdminPrincipal({ type: 'token', level: 'all' }), true);
  assert.equal(acl.isAdminPrincipal({ type: 'token', level: 'rw' }), false);
});

// --- tokens-store: жизненный цикл -------------------------------------------
let created;
before(async () => { created = null; });

test('createToken: секрет одноразовый, в списке — только префикс', async () => {
  const r = await store.createToken({ name: 'агент тестовый', level: 'ro', servers: ['s1'], createdBy: 'admin' });
  created = r;
  assert.ok(r.secret.startsWith(store.SECRET_PREFIX));
  assert.equal(r.token.prefix.includes('…'), true);
  const list = await store.listTokens();
  const t = list.find((x) => x.id === r.token.id);
  assert.ok(t);
  assert.equal(t.hash, undefined, 'хэш не должен попадать в mask');
  assert.equal(t.secret, undefined, 'секрет не должен попадать в mask');
});

test('verifyToken: верный секрет — принципал, неверный — null', async () => {
  const p = await store.verifyToken(created.secret, '127.0.0.1');
  assert.ok(p);
  assert.equal(p.type, 'token');
  assert.equal(p.level, 'ro');
  assert.deepEqual(p.servers, ['s1']);
  assert.equal(p.login, 'api:агент тестовый');
  assert.equal(await store.verifyToken('ic_000000000000000000000000000000000000000000000000'), null);
  assert.equal(await store.verifyToken('не наш формат'), null);
  assert.equal(await store.verifyToken(''), null);
});

test('updateToken: отключение блокирует, включение отпускает', async () => {
  await store.updateToken(created.token.id, { enabled: false });
  assert.equal(await store.verifyToken(created.secret), null);
  await store.updateToken(created.token.id, { enabled: true, level: 'rw', servers: [] });
  const p = await store.verifyToken(created.secret);
  assert.equal(p.level, 'rw');
  assert.deepEqual(p.servers, []);
});

test('updateToken: rotate — старый секрет мертв, новый живёт', async () => {
  const r = await store.updateToken(created.token.id, { rotate: true });
  assert.ok(r.secret && r.secret !== created.secret);
  assert.equal(await store.verifyToken(created.secret), null);
  assert.ok(await store.verifyToken(r.secret));
  created = r;
});

test('expiresAt в прошлом — токен не проходит', async () => {
  await store.updateToken(created.token.id, { expiresAt: new Date(Date.now() - 1000).toISOString() });
  assert.equal(await store.verifyToken(created.secret), null);
  await store.updateToken(created.token.id, { expiresAt: null });
  assert.ok(await store.verifyToken(created.secret));
});

test('deleteToken: удаление и отсутствие — false', async () => {
  assert.equal(await store.deleteToken(created.token.id), true);
  assert.equal(await store.deleteToken(created.token.id), false);
  assert.equal(await store.verifyToken(created.secret), null);
});
