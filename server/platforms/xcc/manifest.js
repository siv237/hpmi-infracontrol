// Lenovo XClarity Controller (XCC / IMM3) — поколение System x M5 / NeXtScale.
// BMC: веб на HTTPS:443 (AngularJS-UI «IMM3-Main», REST /api/*), KVM —
// Avocent Pilot4 «Remote Presence» поверх WebSocket на порту 3900
// (субпротокол lws-dvc-protocol), видео PILOT4/RVAS, HID USB (0x200/0x201).
// IPMI по сети может быть недоступен — не требуется. Если машина под
// управлением XClarity Administrator (managed auth) — локальная учётка
// переопределена LXCA, нужна рабочая учётка XCC.
export default {
  id: 'xcc',
  title: 'Lenovo XClarity Controller (XCC / IMM3)',
  vendor: 'Lenovo/IBM',
  family: 'XCC / IMM3 (Pilot4 KVM over WS)',
  sdk: 1,
  // 93: выше ibm-imm (92) — их веб-сигнатуры не пересекаются, но XCC
  // определяем раньше «дедушкиного» IMM; ниже hp-ilo (94).
  priority: 93,
  signatures: {},
  supported: [
    { model: 'System x3550 M5 (XCC, 7X21)', firmware: 'IMM3', status: 'experimental' },
  ],
  access: {
    web: { ports: [443], secure: [true] },
    ipmi: { port: 623 },
    kvm: { transport: 'pilot4-wss', target: 3900, auth: 'rp_cred (временные креды, POST /api/providers/rp_cred)' },
    media: { transport: 'avmp-wss', target: 3900, service: 'AVMP (Avocent Virtual Media Protocol), temp-креды из KVM 0x427' },
    login: 'json /api/login -> Bearer + XSRF',
  },
  capabilities: {
    kvm: true,           // wss:3900 primary+video, RVAS-декод — проверено вживую (кадр получен)
    virtualMedia: ['cd'], // AVMP-канал: map CD + отдача чтений (обкатка на живом госте)
    ipmi: { sensors: false, sel: false, chassis: false, fru: false, lanPrint: false },
    inventory: { web: false, ipmi: false },
  },
  probes: ['xcc-web-signature'],
};
