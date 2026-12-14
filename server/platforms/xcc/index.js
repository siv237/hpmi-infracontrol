// Платформа xcc: probe + KVM-консоль (Pilot4 over WS, RVAS-видео + HID USB)
// + вирт-медиа AVMP. login — REST XCC (Bearer) + временные KVM-креды rp_cred.
import * as probeMod from './probe.js';
import login from './login.js';
import { XccConsole } from './console-xcc.js';
import { XccMedia } from './media-xcc.js';
import { bmcReset } from './bmc-xcc.js';

// Живые консоли по хосту: media берёт temp-креды у них, не открывая вторую
// KVM-сессию на BMC (слот один).
const consolesByHost = new Map();

export default {
  probe: probeMod.probe,
  login,
  createConsole(sessionCfg, events, sdk) {
    const c = new XccConsole(sessionCfg, events);
    const host = sessionCfg.host;
    consolesByHost.set(host, c);
    const origStop = c.stop.bind(c);
    c.stop = () => {
      if (consolesByHost.get(host) === c) consolesByHost.delete(host);
      origStop();
    };
    return c;
  },
  createMedia(sessionCfg, { isoPath }, sdk) {
    return new XccMedia({
      ...sessionCfg,
      isoPath,
      liveConsole: consolesByHost.get(sessionCfg.host) || null,
    }, sdk);
  },
  bmcReset,
};
