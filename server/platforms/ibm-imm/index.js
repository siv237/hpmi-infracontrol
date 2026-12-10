// Платформа ibm-imm: probe + полноценная KVM-консоль (видео DVC15 + HID).
// login — веб-вход и одноразовый токен; createConsole — ProtocolAPCP (порт 3900).
import * as probeMod from './probe.js';
import login from './login.js';
import { ApcpConsole } from './console-apcp.js';

export default {
  probe: probeMod.probe,
  login,
  // sessionCfg — результат login() ({ host, token, kvmPort, ... }).
  createConsole(sessionCfg, events, sdk) {
    return new ApcpConsole(sessionCfg, events);
  },
};
