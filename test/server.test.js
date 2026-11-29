// Hardware-free tests: start the MCP server over stdio and exercise it with the
// official MCP client. No Bluetooth is touched (node-poweredup is imported
// lazily and none of these calls need a train).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let client;
// Keep the real status-line state file untouched while testing.
const tmp = mkdtempSync(path.join(os.tmpdir(), "duplo-test-"));
const stateFile = path.join(tmp, "state.json");
// A private pipe, so the tests never attach to (and drive!) a live train server.
const pipe = process.platform === "win32"
  ? `\\\\.\\pipe\\duplo-test-${process.pid}-${Date.now()}`
  : path.join(tmp, "train.sock");
const testEnv = (file) => {
  const env = { ...process.env, DUPLO_STATE_FILE: file, DUPLO_SHARED_PIPE: pipe };
  delete env.DUPLO_AUTOCONNECT; // never scan for a real train from the tests
  delete env.DUPLO_SHARED;
  return env;
};

/** Start one more MCP server on a shared pipe; collects its stderr. */
async function startServer(file, sharedPipe = pipe) {
  const c = new Client({ name: "test", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "src", "server.js")],
    cwd: root,
    env: { ...testEnv(file), DUPLO_SHARED_PIPE: sharedPipe },
    stderr: "pipe",
  });
  const logs = { text: "" };
  transport.stderr?.on("data", (d) => { logs.text += d; });
  await c.connect(transport);
  return { client: c, logs };
}
const until = async (cond, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 50));
  }
};

const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { res, data, text };
};

before(async () => {
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "src", "server.js")],
    cwd: root,
    env: testEnv(stateFile),
    stderr: "pipe",
  }));
});

after(async () => { await client?.close(); });

test("server reports its name", () => {
  assert.equal(client.getServerVersion().name, "duplo-train");
});

test("lists all train tools", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "connect", "disconnect", "drive", "horn", "play_sound", "set_light", "start", "status", "stop",
  ]);
});

test("start schema limits speed to 0-100 and direction enum", async () => {
  const { tools } = await client.listTools();
  const start = tools.find((t) => t.name === "start");
  assert.equal(start.inputSchema.properties.speed.minimum, 0);
  assert.equal(start.inputSchema.properties.speed.maximum, 100);
  assert.deepEqual(start.inputSchema.properties.direction.enum, ["forward", "backward"]);
});

test("play_sound and set_light expose the library enums", async () => {
  const { tools } = await client.listTools();
  const sound = tools.find((t) => t.name === "play_sound").inputSchema.properties.sound.enum;
  const color = tools.find((t) => t.name === "set_light").inputSchema.properties.color.enum;
  assert.deepEqual(sound, ["HORN", "BRAKE", "STATION_DEPARTURE", "WATER_REFILL", "STEAM"]);
  assert.ok(color.includes("RED") && color.includes("NONE"));
});

test("status is disconnected at startup", async () => {
  const { data } = await call("status");
  assert.deepEqual(data, { connected: false });
});

test("stop without a train is a harmless no-op", async () => {
  const { res, data } = await call("stop");
  assert.notEqual(res.isError, true);
  assert.equal(data.moving, false);
});

test("disconnect without a train is a harmless no-op", async () => {
  const { res, data } = await call("disconnect");
  assert.notEqual(res.isError, true);
  assert.equal(data.connected, false);
});

test("horn with onlyIfConnected does not scan when disconnected (hook path)", async () => {
  const t0 = Date.now();
  const { res, data } = await call("horn", { onlyIfConnected: true });
  assert.notEqual(res.isError, true);
  assert.deepEqual(data, { played: false, reason: "train not connected" });
  assert.ok(Date.now() - t0 < 2000, "must return immediately");
});

test("set_light with onlyIfConnected does not scan when disconnected (hook path)", async () => {
  const t0 = Date.now();
  const { res, data } = await call("set_light", { color: "GREEN", onlyIfConnected: true });
  assert.notEqual(res.isError, true);
  assert.deepEqual(data, { changed: false, reason: "train not connected" });
  assert.ok(Date.now() - t0 < 2000, "must return immediately");
});

test("invalid speed is rejected", async () => {
  let failed = false;
  try {
    const { res } = await call("start", { speed: 150 });
    failed = res.isError === true;
  } catch {
    failed = true; // older SDKs throw on validation errors
  }
  assert.ok(failed, "speed 150 should be rejected");
});

test("invalid sound is rejected", async () => {
  let failed = false;
  try {
    const { res } = await call("play_sound", { sound: "MOO" });
    failed = res.isError === true;
  } catch {
    failed = true;
  }
  assert.ok(failed, "unknown sound should be rejected");
});

test("server publishes a state file for the status line", () => {
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(state.connected, false);
  assert.equal(state.phase, "disconnected");
  assert.equal(typeof state.pid, "number");
});

// ---- shared connection: several sessions, one train (src/shared.js)

test("a second server follows the owner: forwards calls, leaves the state file and the owner alone", async () => {
  const followerState = path.join(tmp, "follower-state.json");
  const follower = await startServer(followerState);
  try {
    await until(() => /follower of the train owner/.test(follower.logs.text));

    const parse = (res) => JSON.parse(res.content[0].text);
    const status = await follower.client.callTool({ name: "status", arguments: {} });
    assert.deepEqual(parse(status), { connected: false });

    const t0 = Date.now();
    const light = await follower.client.callTool({ name: "set_light", arguments: { color: "RED", onlyIfConnected: true } });
    assert.deepEqual(parse(light), { changed: false, reason: "train not connected" });
    assert.ok(Date.now() - t0 < 2000, "forwarded hook call must return immediately");

    assert.equal(existsSync(followerState), false, "a follower must not write the state file");

    // Proof that calls really run on the owner: it rewrites its state file.
    const before = readFileSync(stateFile, "utf8");
    await new Promise((r) => setTimeout(r, 5));
    await follower.client.callTool({ name: "disconnect", arguments: {} });
    assert.notEqual(readFileSync(stateFile, "utf8"), before, "disconnect must be executed by the owner");
    assert.equal(existsSync(followerState), false);
  } finally {
    await follower.client.close();
  }
  // The follower's exit must not shut down or disconnect the owner.
  const { data } = await call("status");
  assert.deepEqual(data, { connected: false });
  assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).phase, "disconnected");
});

test("a follower takes over when the owner exits", async () => {
  // Separate pipe: the main test server must stay the owner of the first one.
  const pipe2 = process.platform === "win32" ? `${pipe}-b` : path.join(tmp, "train-b.sock");
  const owner = await startServer(path.join(tmp, "owner2-state.json"), pipe2);
  const followerState = path.join(tmp, "follower2-state.json");
  const follower = await startServer(followerState, pipe2);
  try {
    await until(() => /follower of the train owner/.test(follower.logs.text));
    await owner.client.close();
    await until(() => /took over/.test(follower.logs.text));
    const res = await follower.client.callTool({ name: "status", arguments: {} });
    assert.deepEqual(JSON.parse(res.content[0].text), { connected: false });
    // The new owner now publishes the status-line state itself.
    await until(() => existsSync(followerState));
    assert.equal(JSON.parse(readFileSync(followerState, "utf8")).phase, "disconnected");
  } finally {
    await follower.client.close();
  }
});
