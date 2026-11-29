// Connect / auto-reconnect state machine of src/train.js, run against a fake
// node-poweredup (test/fixtures/fake-poweredup.js). No Bluetooth involved.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeUrl = pathToFileURL(path.join(here, "fixtures", "fake-poweredup.js")).href;

// Resolve "node-poweredup" to the fake (train.js imports it lazily).
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === "node-poweredup") return { url: ${JSON.stringify(fakeUrl)}, shortCircuit: true };
    return next(specifier, context);
  }`)}`);

const stateFile = path.join(mkdtempSync(path.join(os.tmpdir(), "duplo-rc-")), "state.json");
process.env.DUPLO_STATE_FILE = stateFile;
process.env.DUPLO_TIMEOUT_SCALE = "0.01"; // 20 s re-scan -> 200 ms, 10 s attach -> 100 ms, ...

const train = await import("../src/train.js");
await import("node-poweredup"); // creates the fake's control object
const fake = globalThis.__duploFake;

const state = () => JSON.parse(readFileSync(stateFile, "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, what, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

after(async () => { await train.disconnect(); });

test("a failed scan keeps retrying in the background and connects when the train appears", async () => {
  fake.advertising = false;
  await assert.rejects(train.connect({ timeoutMs: 50 }), /No DUPLO train found/);
  assert.equal(state().phase, "reconnecting");
  assert.match(state().lastError, /No DUPLO train found/);
  assert.equal(train.status().phase, "reconnecting");

  const scans = fake.scans;
  await until(() => fake.scans >= scans + 2, "further background scans");
  assert.equal(state().phase, "reconnecting", "phase must not flap between attempts");

  // A hook pushes a state while the train is away: remembered, shown on reconnect.
  train.rememberLight("RED");
  assert.deepEqual(fake.ledWrites, []);

  fake.advertising = true; // someone pressed the green button
  await until(() => state().phase === "connected", "automatic connect");
  assert.equal(train.isConnected(), true);
  assert.deepEqual(fake.ledWrites, ["RED"], "last requested light applied exactly once");
  assert.equal(state().light, "RED");
  assert.equal(state().lastError, null);
});

test("a lost link reconnects by itself and restores the last light", async () => {
  await train.setLight("BLUE");
  const writes = fake.ledWrites.length;
  const hub = fake.hubs.at(-1);
  hub.connected = false;
  hub.emit("disconnect");
  assert.equal(state().phase, "reconnecting");
  assert.equal(train.isConnected(), false);

  await until(() => state().phase === "connected", "automatic reconnect");
  assert.notEqual(fake.hubs.at(-1), hub);
  assert.deepEqual(fake.ledWrites.slice(writes), ["BLUE"]);
});

test("hook-path light with the same color does not write again", async () => {
  const writes = fake.ledWrites.length;
  assert.deepEqual(await train.setLight("BLUE", { retry: false, skipIfUnchanged: true }), { light: "BLUE", changed: false });
  assert.equal(fake.ledWrites.length, writes);
});

test("disconnect() cancels a running scan and stops the retry loop", async () => {
  await train.disconnect();
  fake.advertising = false;
  const scans = fake.scans;
  const pending = train.connect({ timeoutMs: 5000 });
  await until(() => fake.scans > scans, "scan start");
  await train.disconnect();
  await assert.rejects(pending, /cancelled/);
  assert.equal(state().phase, "disconnected");
  assert.deepEqual(train.status(), { connected: false });

  const after = fake.scans;
  fake.advertising = true; // even a visible train must not be grabbed now
  await sleep(400);
  assert.equal(fake.scans, after, "no background attempts after an explicit disconnect");
  assert.equal(train.isConnected(), false);
});

test("a hub that is found but never connects is released and retried", async () => {
  fake.advertising = true;
  fake.hangConnect = true;
  const released = fake.released;
  await assert.rejects(train.connect({ timeoutMs: 1000 }), /Timed out .* waiting for train connection/);
  assert.ok(fake.released > released, "half-open hub must be released");
  assert.equal(state().phase, "reconnecting");
  assert.match(state().lastError, /Timed out/);

  fake.hangConnect = false; // e.g. the other program let go of the train
  await until(() => state().phase === "connected", "automatic connect after the failure");
  assert.equal(train.isConnected(), true);
});

test("a failed hook write returns its error at once and reconnects in the background", async () => {
  fake.failLed = true; // dead link: the LED write rejects
  const hub = fake.hubs.at(-1);
  await assert.rejects(train.setLight("GREEN", { retry: false, skipIfUnchanged: true }), /dead link/);
  assert.equal(train.isConnected(), false);
  fake.failLed = false;
  await until(() => state().phase === "connected", "background reconnect");
  assert.notEqual(fake.hubs.at(-1), hub);
  assert.equal(fake.ledWrites.at(-1), "GREEN", "the color that failed is shown after the reconnect");
});
