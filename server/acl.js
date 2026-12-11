// ACL для API-токенов: зоны маршрутов и правила уровней.
// Чистые функции — юнит-тестуются без сервера (test/tokens-acl.test.js).
//
// Зоны (area):
//   read   — просмотр: инвентарь, статусы, метрики, снимки консоли
//   manage — управление: консоль/ввод, ISO/монтирования, питание
//   admin  — конфигурация: серверы, пользователи, токены, дерево
// Уровни токена: ro ⊃ read; rw ⊃ read+manage; all ⊃ всё.
//
// Пользовательские сессии (login) живут своей ролевой моделью (admin/user) —
// эта таблица к ним не применяется, только к токенам.

export const AREAS = { read: 'Чтение', manage: 'Управление', admin: 'Администрирование' };

// Точные соответствия «METHOD путь» -> зона.
const EXACT = {
  'GET /api/servers': 'read',
  'GET /api/sessions': 'admin',
  'GET /api/overview': 'read',
  'GET /api/hardware': 'read',
  'POST /api/info': 'read',
  'POST /api/check': 'read',
  'POST /api/test': 'read',
  'POST /api/discover': 'read',
  'GET /api/platforms': 'read',
  'GET /api/platforms/servers': 'read',
  'POST /api/platforms/probe': 'read',
  'GET /api/changes': 'read',
  'GET /api/events': 'read',
  'GET /api/audit': 'read',
  'GET /api/versions': 'read',
  'GET /api/ipmi/sensors': 'read',
  'GET /api/ipmi/sel': 'read',
  'GET /api/ipmi/chassis': 'read',
  'GET /api/ipmi/network': 'read',
  'GET /api/ipmi/metrics': 'read',
  'GET /api/sel/unread': 'read',
  'POST /api/sel/read': 'read',
  'POST /api/connect': 'manage',
  'POST /api/disconnect': 'manage',
  'POST /api/keys': 'manage',
  'POST /api/text': 'manage',
  'GET /api/iso': 'read',
  'GET /api/mounts': 'read',
  'GET /api/mounts/stats': 'read',
  'POST /api/iso': 'manage',
  'PUT /api/mounts': 'manage',
  'POST /api/mounts/recover': 'manage',
  'POST /api/ipmi/power': 'manage',
  'POST /api/ipmi/bmc-reset': 'manage',
  'GET /api/ipmi/bmc-status': 'read',
  'POST /api/servers': 'admin',
  'POST /api/users': 'admin',
  'POST /api/tokens': 'admin',
  'PUT /api/ui': 'admin',
};

// Префиксные правила (проверяются, если точного совпадения нет).
const PREFIX = [
  ['GET', '/api/snapshot/', 'read'],
  ['GET', '/api/session/', 'read'],
  ['GET', '/api/last-known/', 'read'],
  ['GET', '/api/iso/', 'read'],       // раздача байтов образа
  ['PATCH', '/api/iso/', 'manage'],
  ['DELETE', '/api/iso/', 'manage'],
  ['DELETE', '/api/mounts/', 'manage'],
  ['PUT', '/api/servers/', 'admin'],
  ['DELETE', '/api/servers/', 'admin'],
  ['PUT', '/api/users/', 'admin'],
  ['DELETE', '/api/users/', 'admin'],
  ['GET', '/api/tokens', 'admin'],
  ['PUT', '/api/tokens/', 'admin'],
  ['DELETE', '/api/tokens/', 'admin'],
];

// Зона маршрута; null — зона не определена (например, /api/me — самообслуживание).
export function routeArea(method, pathname) {
  const exact = EXACT[method + ' ' + pathname];
  if (exact) return exact;
  for (const [m, p, area] of PREFIX) {
    if (method === m && pathname.startsWith(p)) return area;
  }
  return null;
}

// Уровень токена vs зона маршрута.
export function levelAllows(level, area) {
  if (!area) return true;
  if (level === 'all') return true;
  if (level === 'rw') return area === 'read' || area === 'manage';
  if (level === 'ro') return area === 'read';
  return false;
}

// Разрешён ли токену маршрут целиком (принципал из verifyToken).
export function tokenAllows(principal, method, pathname) {
  return levelAllows(principal.level, routeArea(method, pathname));
}

// Привязка токена к машинам: пустой список серверов = весь парк.
export function serverAllowed(principal, serverId) {
  if (!principal || principal.type !== 'token') return true;
  if (!Array.isArray(principal.servers) || !principal.servers.length) return true;
  return !!serverId && principal.servers.includes(serverId);
}

// Фильтрация списка серверов для токена (GET /api/servers, overview).
export function filterServers(principal, list) {
  if (!principal || principal.type !== 'token') return list;
  if (!Array.isArray(principal.servers) || !principal.servers.length) return list;
  const set = new Set(principal.servers);
  return list.filter((s) => set.has(s.id));
}

// Административное право: человек-админ или токен уровня all.
export function isAdminPrincipal(u) {
  return !!(u && (u.role === 'admin' || (u.type === 'token' && u.level === 'all')));
}
