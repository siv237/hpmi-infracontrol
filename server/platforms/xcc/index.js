// Платформа xcc: probe + KVM-консоль (Pilot4 over WS, RVAS-видео + HID USB).
// login — REST XCC (Bearer) + временные KVM-креды rp_cred.
import * as probeMod from './probe.js';
import login from './login.js';
import { XccConsole } from './console-xcc.js';

export default {
  probe: probeMod.probe,
  login,
  createConsole(sessionCfg, events, sdk) {
    return new XccConsole(sessionCfg, events);
  },
};
