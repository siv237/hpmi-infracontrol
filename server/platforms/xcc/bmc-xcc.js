// Сброс BMC на XCC: IPMI (lanplus) на этих машинах выключен, штатный путь —
// Redfish Manager.Reset (Basic auth, self-signed). Инфраструктурный вызов
// управления, консольный слот BMC не занимает.
import https from 'node:https';

export function bmcReset({ host, username, password }, mode = 'cold') {
  const resetType = mode === 'warm' ? 'GracefulRestart' : 'ForceRestart';
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ ResetType: resetType });
    const req = https.request({
      host, port: 443,
      path: '/redfish/v1/Managers/1/Actions/Manager.Reset',
      method: 'POST',
      rejectUnauthorized: false,
      auth: `${username}:${password || ''}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000,
    }, (r) => {
      r.resume();
      resolve({ sent: r.statusCode === 200 || r.statusCode === 202 || r.statusCode === 204, status: r.statusCode });
    });
    req.on('timeout', () => { req.destroy(new Error('redfish timeout')); });
    req.on('error', (e) => reject(new Error('redfish: ' + String(e.message || e).slice(0, 120))));
    req.end(body);
  });
}
