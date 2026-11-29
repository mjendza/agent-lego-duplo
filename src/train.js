// LEGO DUPLO train controller built on node-poweredup.
// Holds a single connection to one DUPLO Train Base (hub) and exposes
// high-level actions: connect, horn, sounds, start, stop, light, status.
//
// Reliability:
//  - every BLE command has a timeout, so a dead link never hangs the MCP call;
//  - a failed command drops the stale connection, re-scans for the same train
//    and retries the command once;
//  - once a connection is wanted (connect / auto-connect / any action), a
//    background loop keeps re-scanning until the train is back: after a lost
//    link, a failed connect, or a train that powered off and was woken up
//    again. Only an explicit disconnect() stops it;
//  - the last requested light color is remembered and re-applied after every
//    (re)connect, so the train always shows the latest state;
//  - the current state is mirrored to a small JSON file that the Claude Code
//    status line reads (see scripts/statusline.js).
//
// IMPORTANT: this module never writes to stdout (stdout is the MCP wire).

import { writeFileSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const log = (...args) => console.error("[duplo-train]", ...args);

export const SOUNDS = ["HORN", "BRAKE", "STATION_DEPARTURE", "WATER_REFILL", "STEAM"];
export const COLORS = [
  "BLACK", "PINK", "PURPLE", "BLUE", "LIGHT_BLUE", "CYAN",
  "GREEN", "YELLOW", "ORANGE", "RED", "WHITE", "NONE",
];

export const STATE_FILE =
  process.env.DUPLO_STATE_FILE || path.join(os.tmpdir(), "duplo-train-status.json");

const CONNECT_HINT =
  "Press the green button on top of the DUPLO train (its light should blink), " +
  "make sure Windows Bluetooth is ON, the train is NOT paired in Windows Settings, " +
  "and it is not connected to the LEGO DUPLO app on a phone/tablet.";

// DUPLO_TIMEOUT_SCALE shrinks every timing below; only the tests set it.
const SCALE = Number(process.env.DUPLO_TIMEOUT_SCALE) || 1;
const COMMAND_TIMEOUT_MS = 5000 * SCALE;    // a single BLE write
const DEVICE_TIMEOUT_MS = 10000 * SCALE;    // waiting for motor/speaker/LED after connect
const RECONNECT_TIMEOUT_MS = 20000 * SCALE; // one background re-scan attempt
const RETRY_DELAY_MS = [2000, 5000, 10000, 15000].map((ms) => ms * SCALE); // pause between background attempts
const SETTLE_MS = 500 * SCALE;              // quiet time after the devices attach

let lib = null;        // lazily imported node-poweredup module
let poweredUP = null;  // PoweredUP scanner instance
let hub = null;        // connected DuploTrainBase
let devices = {};      // { motor, speaker, led }
let currentPower = 0;
let currentLight = null; // last color written to the LED (null = unknown)
let desiredLight = null; // last color anyone asked for; re-applied after (re)connect
let connecting = null; // in-flight connect promise (dedupe concurrent calls)
let abortScan = null;  // cancels an in-flight scan (used by disconnect)
let lastUuid = null;   // remembered so a reconnect finds the same train
let lastError = null;
let phase = "disconnected"; // disconnected | scanning | connected | reconnecting
let wantConnected = false;  // set by connect()/actions, cleared by disconnect()
let reconnectLoop = null;   // background retry loop (while wantConnected && !connected)

async function loadLib() {
  if (!lib) {
    // Imported lazily: importing node-poweredup initialises the Bluetooth stack,
    // so we only do it when the user actually wants to talk to the train.
    lib = await import("node-poweredup");
  }
  return lib;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms waiting for train ${what}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- state file

export function publishState(extra = {}) {
  const s = {
    pid: process.pid,
    updatedAt: new Date().toISOString(),
    phase,
    connected: isConnected(),
    name: hub?.name ?? null,
    uuid: hub?.uuid ?? lastUuid,
    batteryLevel: hub?.batteryLevel ?? null,
    power: currentPower,
    light: currentLight ?? desiredLight,
    lastError,
    ...extra,
  };
  try {
    const tmp = `${STATE_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, STATE_FILE);
  } catch (e) {
    log("could not write state file:", e.message);
  }
}

function setPhase(p, error = null) {
  phase = p;
  lastError = error;
  publishState();
}

/** Forget the current hub (link is dead or was closed). */
function dropConnection() {
  const h = hub;
  hub = null; devices = {}; currentPower = 0;
  if (h) { try { h.removeAllListeners("disconnect"); h.disconnect().catch(() => {}); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------- connection

export function isConnected() {
  return Boolean(hub && hub.connected && devices.motor);
}

/**
 * Connect to the train. Marks the connection as wanted: if this attempt fails
 * (or the link drops later) a background loop keeps retrying until disconnect().
 */
export async function connect(opts = {}) {
  wantConnected = true;
  try {
    return await connectOnce(opts);
  } catch (e) {
    connectFailed(e);
    throw e;
  }
}

/** One scan + connect attempt. Concurrent calls share the in-flight promise. */
async function connectOnce({ timeoutMs = 30000, name, uuid } = {}) {
  if (isConnected()) return status();
  if (connecting) return connecting;

  connecting = (async () => {
    // The retry loop owns the "reconnecting" phase (and its lastError), so the
    // status line does not flap between attempts.
    if (phase !== "reconnecting") setPhase("scanning");
    const { PoweredUP, Consts } = await loadLib();
    if (!poweredUP) poweredUP = new PoweredUP();

    log(`Scanning for a DUPLO train${name ? ` named "${name}"` : ""}${uuid ? ` uuid=${uuid}` : ""} (timeout ${timeoutMs} ms)...`);

    const found = await new Promise((resolve, reject) => {
      const onDiscover = (h) => {
        log(`Discovered hub "${h.name}" type=${h.type} uuid=${h.uuid}`);
        if (h.type !== Consts.HubType.DUPLO_TRAIN_BASE) return;
        if (name && h.name !== name) return;
        if (uuid && h.uuid !== uuid) return;
        cleanup();
        resolve(h);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`No DUPLO train found within ${Math.round(timeoutMs / 1000)} s. ${CONNECT_HINT}`));
      }, timeoutMs);
      function cleanup() {
        clearTimeout(timer);
        abortScan = null;
        poweredUP.removeListener("discover", onDiscover);
        try { poweredUP.stop(); } catch { /* ignore */ }
      }
      abortScan = () => { cleanup(); reject(new Error("Connect cancelled (disconnect requested).")); };
      poweredUP.on("discover", onDiscover);
      poweredUP.scan().catch((e) => { cleanup(); reject(e); });
    });

    log(`Connecting to "${found.name}"...`);
    let motor, speaker, led;
    try {
      await withTimeout(found.connect(), DEVICE_TIMEOUT_MS, "connection");
      motor = await withTimeout(found.waitForDeviceAtPort("MOTOR"), DEVICE_TIMEOUT_MS, "motor");
      speaker = await withTimeout(
        found.waitForDeviceByType(Consts.DeviceType.DUPLO_TRAIN_BASE_SPEAKER), DEVICE_TIMEOUT_MS, "speaker");
      led = await withTimeout(
        found.waitForDeviceByType(Consts.DeviceType.HUB_LED), DEVICE_TIMEOUT_MS, "LED")
        .catch((e) => { log(e.message); return null; });

      // Give the hub a moment after attaching devices; the very first command
      // right after connect is otherwise sometimes dropped.
      await sleep(SETTLE_MS);
      if (!wantConnected) throw new Error("Connect cancelled (disconnect requested).");
    } catch (e) {
      // Half-open connection: the hub stops advertising while it is connected,
      // so release it or every later scan would fail until it powers off.
      try { await withTimeout(found.disconnect(), 3000, "disconnect"); } catch { /* ignore */ }
      throw e;
    }

    hub = found;
    devices = { motor, speaker, led };
    currentPower = 0; currentLight = null;
    lastUuid = found.uuid;

    found.on("disconnect", () => {
      if (hub !== found) return; // we dropped it on purpose
      log("Train disconnected unexpectedly.");
      hub = null; devices = {}; currentPower = 0;
      linkLost("Lost connection to the train.");
    });
    found.on("batteryLevel", () => publishState());

    log(`Connected to "${hub.name ?? hub.uuid}" (battery ${hub.batteryLevel}%).`);

    // Show the latest requested state again (hooks may have changed it while
    // the train was away). Best effort: a failure here is not a connect failure.
    if (desiredLight && led) {
      try {
        await withTimeout(led.setColor(Consts.Color[desiredLight]), COMMAND_TIMEOUT_MS, "light");
        currentLight = desiredLight;
      } catch (e) { log("could not restore the light:", e.message); }
    }
    setPhase("connected");
    return status();
  })();

  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

/** A connect attempt failed: keep trying in the background while a connection is wanted. */
function connectFailed(e) {
  if (!wantConnected) return; // cancelled by disconnect(), which already set the phase
  setPhase("reconnecting", e.message);
  ensureReconnectLoop();
}

/** The link to a connected train died. */
function linkLost(message) {
  if (!wantConnected) { setPhase("disconnected", message); return; }
  setPhase("reconnecting", message);
  ensureReconnectLoop();
}

/**
 * Background loop: re-scan (for the same train when known) until connected or
 * until disconnect() clears wantConnected. A powered-off train is picked up as
 * soon as someone presses its green button.
 */
function ensureReconnectLoop() {
  if (reconnectLoop || !wantConnected) return;
  reconnectLoop = (async () => {
    for (let attempt = 0; wantConnected && !isConnected(); attempt++) {
      try {
        await connectOnce({ timeoutMs: RECONNECT_TIMEOUT_MS, uuid: lastUuid ?? undefined });
        log("Reconnected to the train.");
        return;
      } catch (e) {
        if (!wantConnected) return;
        log(`Background reconnect attempt ${attempt + 1} failed: ${e.message}`);
        setPhase("reconnecting", e.message);
      }
      await sleep(RETRY_DELAY_MS[Math.min(attempt, RETRY_DELAY_MS.length - 1)]);
    }
  })().finally(() => { reconnectLoop = null; });
}

/** An error that is not caused by the Bluetooth link (no reconnect/retry). */
class UsageError extends Error {}

/**
 * Run a BLE command on a connected train. On timeout/error the stale link is
 * dropped, the same train is re-scanned and the command is retried once. If
 * that fails too, the background loop keeps reconnecting.
 */
async function run(what, fn, { retry = true } = {}) {
  if (!isConnected()) await connect();
  try {
    return await withTimeout(Promise.resolve().then(fn), COMMAND_TIMEOUT_MS, what);
  } catch (e) {
    if (e instanceof UsageError) throw e; // not a link problem
    log(`${what} failed (${e.message})${retry ? ", reconnecting and retrying once" : ""}`);
    dropConnection();
    if (!retry) { linkLost(e.message); throw e; } // fast path: reconnect in the background only
    setPhase("reconnecting", e.message);
    try {
      await connectOnce({ uuid: lastUuid ?? undefined, timeoutMs: RECONNECT_TIMEOUT_MS });
    } catch (e2) {
      connectFailed(e2);
      throw e2;
    }
    return withTimeout(Promise.resolve().then(fn), COMMAND_TIMEOUT_MS, what);
  }
}

export async function disconnect() {
  // Explicit disconnect: forget the train and stop all automatic reconnecting.
  wantConnected = false;
  desiredLight = null;
  abortScan?.();
  if (!hub) {
    lastUuid = null;
    setPhase("disconnected");
    return { connected: false, message: "Train was not connected." };
  }
  const h = hub;
  hub = null; // mark as intentional before the "disconnect" event fires
  try { await withTimeout(devices.motor?.setPower(0) ?? Promise.resolve(), 2000, "motor stop"); } catch { /* ignore */ }
  try { await withTimeout(h.disconnect(), 3000, "disconnect"); } catch (e) { log("disconnect error:", e.message); }
  devices = {}; currentPower = 0; currentLight = null; lastUuid = null;
  setPhase("disconnected");
  return { connected: false, message: "Disconnected from the train." };
}

// ---------------------------------------------------------------- actions

export async function playSound(soundName = "HORN", opts = {}) {
  const { Consts } = await loadLib();
  const key = String(soundName).toUpperCase();
  const sound = Consts.DuploTrainBaseSound[key];
  if (sound === undefined) throw new Error(`Unknown sound "${soundName}". Use one of: ${SOUNDS.join(", ")}`);
  await run(`sound ${key}`, () => devices.speaker.playSound(sound), opts);
  return { played: key };
}

export const horn = (opts) => playSound("HORN", opts);

/**
 * Start (or change speed of) the train.
 * @param {number} speed 0..100 (percent power)
 * @param {"forward"|"backward"} direction
 */
export async function start(speed = 50, direction = "forward") {
  const s = Math.max(0, Math.min(100, Math.round(Number(speed))));
  const power = direction === "backward" ? -s : s;
  await run("motor", () => devices.motor.setPower(power));
  currentPower = power;
  publishState();
  return { moving: power !== 0, power, direction: power === 0 ? "stopped" : direction };
}

export async function stop({ brake = true } = {}) {
  if (!isConnected()) return { moving: false, message: "Train is not connected (nothing to stop)." };
  try {
    // No reconnect here: stopping must be fast, and a hub that lost its link stops its motor anyway.
    await run("stop", () => (brake ? devices.motor.brake() : devices.motor.setPower(0)), { retry: false });
  } catch (e) {
    return { moving: false, braked: false, message: `Lost connection while stopping (${e.message}); the train stops when the link drops.` };
  }
  currentPower = 0;
  publishState();
  return { moving: false, braked: brake };
}

/** Run for a fixed time, then stop. */
export async function drive(speed, direction, seconds) {
  const started = await start(speed, direction);
  await sleep(Math.max(0, Math.min(60, Number(seconds))) * 1000);
  await stop();
  return { ...started, ranSeconds: seconds, moving: false };
}

/**
 * @param {string} colorName one of COLORS
 * @param {{ retry?: boolean, skipIfUnchanged?: boolean }} opts hooks pass
 *   retry=false (never wait on a reconnect) and skipIfUnchanged=true (no BLE write
 *   when the light already has this color, so frequent hooks stay cheap).
 */
export async function setLight(colorName = "WHITE", { retry = true, skipIfUnchanged = false } = {}) {
  const { Consts } = await loadLib();
  const key = String(colorName).toUpperCase();
  const color = Consts.Color[key];
  if (color === undefined) throw new Error(`Unknown color "${colorName}". Use one of: ${COLORS.join(", ")}`);
  desiredLight = key; // re-applied after a reconnect, even if this write fails
  if (skipIfUnchanged && isConnected() && currentLight === key) return { light: key, changed: false };
  await run("light", () => {
    if (!devices.led) throw new UsageError("Train LED not available.");
    return devices.led.setColor(color);
  }, { retry });
  currentLight = key;
  return { light: key };
}

/**
 * Remember a light color without touching Bluetooth (hook path while the train
 * is away). It is applied on the next (re)connect. Never waits; only nudges
 * the background loop if a connection is wanted.
 */
export function rememberLight(colorName) {
  const key = String(colorName).toUpperCase();
  if (!COLORS.includes(key)) return;
  desiredLight = key;
  if (!isConnected()) ensureReconnectLoop();
}

export function status() {
  if (!isConnected()) {
    const s = { connected: false };
    if (phase !== "disconnected") s.phase = phase;
    if (lastError) s.lastError = lastError;
    return s;
  }
  return {
    connected: true,
    name: hub.name,
    uuid: hub.uuid,
    batteryLevel: hub.batteryLevel,
    power: currentPower,
    moving: currentPower !== 0,
  };
}
