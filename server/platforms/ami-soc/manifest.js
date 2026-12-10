// Fujitsu iRMC S4 — AMI/SOC (IVTP).
// ЗАГОТОВКА: код будет перенесён сюда по живому железу (console-ivtp.js,
// s4cmdir.js). Пока manifest описывает известные факты.
export default {
  id: 'ami-soc',
  title: 'Fujitsu iRMC S4 (AMI/SOC, IVTP)',
  vendor: 'Fujitsu',
  family: 'iRMC S4',
  sdk: 1,
  priority: 95,
  // Быстрая IPMI-подпись: Fujitsu Siemens iRMC S4 (productId 853, живой S4;
  // BMC fw у S4 отдаётся как 1.00, поэтому опираемся на productId).
  signatures: { ipmi: { manufacturer: 'Fujitsu Siemens', productIds: [853] } },
  supported: [
    { model: 'iRMC S4', firmware: '7.69F', status: 'verified' },
    { model: 'iRMC S4', firmware: '7.*',   status: 'experimental' },
    // 8.05F: Java-точка avr.jnlp отсутствует — AVR заменён HTML5-вьюером
    // «PILOT 3 KVM», тот же IVTP поверх WebSocket на TCP 9666 (subprotocols
    // binary/base64). Авторизация — KVM_TOKEN из /kvm_session_token?sid=.
    { model: 'iRMC S4', firmware: '8.05F', status: 'experimental' },
  ],
  quirks: [
    '8.05F: HTML5-only — avr.jnlp нет, KVM через WebSocket :9666 (IVTP)',
    '8.05F: HTTPS на 443 может не отвечать — держать карточку на 80/HTTP',
    '8.05F: ipmitool mc info всегда отдаёт fw «1.00» — реальная версия в web.title',
    'SCCI ConfigSpace OE=1633 (переключатель Java/HTML5) на этих BMC отсутствует',
  ],
  access: {
    web:   { ports: [80, 443], secure: [false, true] },
    ipmi:  { port: 623 },
    kvm:   { transport: 'http-connect-tunnel', target: 443, auth: 'webcookie+kvmtoken' },
    kvmWs: { transport: 'websocket', port: 9666, subprotocols: ['binary', 'base64'], auth: 'kvm_token(/kvm_session_token?sid=)', fw: '>=8.05F' },
    media: { transport: 'http-connect-tunnel', service: 'CDMEDIA' },
    login: 'digest-post-form',
  },
  capabilities: {
    kvm: true,
    virtualMedia: ['cd', 'dvd'],
    ipmi: { sensors: true, sel: true, chassis: true, fru: 'basic', lanPrint: true },
    inventory: { web: false, ipmi: true },
  },
  probes: ['web-signature', 'jnlp-args'],
};
