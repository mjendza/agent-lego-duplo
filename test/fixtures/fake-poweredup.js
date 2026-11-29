// Stand-in for node-poweredup, so test/reconnect.test.js can exercise the
// connect / reconnect state machine in src/train.js without Bluetooth.
// The test steers it through globalThis.__duploFake.
import { EventEmitter } from "node:events";

const COLORS = [
  "BLACK", "PINK", "PURPLE", "BLUE", "LIGHT_BLUE", "CYAN",
  "GREEN", "YELLOW", "ORANGE", "RED", "WHITE", "NONE",
];

const ctl = globalThis.__duploFake = {
  advertising: false, // is a train visible to a scan?
  hangConnect: false, // hub is found but connect() never resolves
  failLed: false,     // LED writes reject, like on a dead link
  scans: 0,
  released: 0,        // hub.disconnect() calls
  ledWrites: [],      // color names written to the LED
  hubs: [],           // every hub handed to train.js
};

export const Consts = {
  HubType: { DUPLO_TRAIN_BASE: 7 },
  DeviceType: { DUPLO_TRAIN_BASE_SPEAKER: 1, HUB_LED: 2 },
  Color: Object.fromEntries(COLORS.map((c, i) => [c, i])),
  DuploTrainBaseSound: { HORN: 9, BRAKE: 3, STATION_DEPARTURE: 5, WATER_REFILL: 7, STEAM: 10 },
};

class FakeHub extends EventEmitter {
  name = "Train Base";
  type = Consts.HubType.DUPLO_TRAIN_BASE;
  uuid = "fake-uuid";
  batteryLevel = 90;
  connected = false;
  async connect() {
    if (ctl.hangConnect) return new Promise(() => {});
    this.connected = true;
  }
  async disconnect() { this.connected = false; ctl.released++; }
  async waitForDeviceAtPort() { return { setPower: async () => {}, brake: async () => {} }; }
  async waitForDeviceByType(type) {
    return type === Consts.DeviceType.HUB_LED
      ? { setColor: async (c) => { if (ctl.failLed) throw new Error("dead link"); ctl.ledWrites.push(COLORS[c]); } }
      : { playSound: async () => {} };
  }
}

export class PoweredUP extends EventEmitter {
  async scan() {
    ctl.scans++;
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (!ctl.advertising) return;
      const hub = new FakeHub();
      ctl.hubs.push(hub);
      this.emit("discover", hub);
    }, 5);
  }
  stop() { clearInterval(this.timer); }
}
