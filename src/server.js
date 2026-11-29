#!/usr/bin/env node
// MCP (stdio) server exposing LEGO DUPLO train controls to Claude Code.
//
// stdout carries JSON-RPC, so redirect every console print to stderr
// BEFORE anything else can log.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = await import("zod");
const train = await import("./train.js");
const { createShared } = await import("./shared.js");

const log = (...a) => console.error("[duplo-train]", ...a);
const off = (v) => ["0", "false", "no", "off"].includes(String(v ?? "").trim().toLowerCase());

const server = new McpServer({ name: "duplo-train", version: "1.0.0" });

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (err) => ({ content: [{ type: "text", text: `Error: ${err?.message ?? err}` }], isError: true });

// ------------------------------------------------------- shared connection
// Several Claude Code sessions (folders / agents) can share one train: the first
// server owns the Bluetooth link, the others forward their calls to it, so the
// train always shows the last state anyone pushed. See src/shared.js.
// DUPLO_SHARED=0 turns this off (each server then connects on its own).

const handlers = {};
const runLocal = async (name, args) => {
  const fn = handlers[name];
  if (!fn) return fail(new Error(`Unknown tool "${name}"`));
  try { return ok(await fn(args ?? {})); } catch (e) { return fail(e); }
};

// Optional: connect to the train as soon as this server owns it (i.e. when Claude
// Code starts, or when it takes over from a session that exited).
// DUPLO_AUTOCONNECT = "1"/"true" (scan 60 s) or a number of seconds. Runs in the
// background so it never blocks MCP startup; progress shows in the status line.
// If the first scan finds nothing, train.js keeps retrying in the background.
function autoConnect() {
  const auto = String(process.env.DUPLO_AUTOCONNECT ?? "").trim().toLowerCase();
  if (!auto || off(auto)) return;
  const secs = Number(auto);
  const timeoutSeconds = Number.isFinite(secs) && secs > 0 ? Math.min(120, Math.max(5, secs)) : 60;
  log(`auto-connect: scanning up to ${timeoutSeconds} s`);
  train.connect({ timeoutMs: timeoutSeconds * 1000 })
    .then((s) => log(`auto-connect ok (battery ${s.batteryLevel}%)`))
    .catch((e) => log(`auto-connect failed, retrying in the background: ${e.message}`));
}

const shared = createShared({
  enabled: !off(process.env.DUPLO_SHARED),
  handle: runLocal,
  log,
  onOwner: () => {
    train.publishState(); // status line: this server is up and owns the train
    autoConnect();
  },
});

async function dispatch(name, args) {
  // Follower: push the call to the session that owns the train.
  for (let attempt = 0; attempt < 2 && shared.role === "follower"; attempt++) {
    // Remember our own last light, so it is shown if we take over later.
    if (name === "set_light") train.rememberLight(args.color);
    try {
      // Hook calls must stay fast (hook budget 10 s, the owner's BLE write up to 5 s);
      // drive/connect can legitimately take minutes.
      return await shared.forward(name, args, args.onlyIfConnected ? 8000 : 150000);
    } catch (e) {
      if (!e.ownerLost) return fail(e);
      await shared.ready; // owner exited: we either took over or follow a new owner
    }
  }
  if (shared.role === "follower") return fail(new Error("The session that owns the train connection is unreachable."));
  return runLocal(name, args);
}

const tool = (name, def, fn) => {
  handlers[name] = fn;
  server.registerTool(name, def, (args) => dispatch(name, args ?? {}));
};

// -------------------------------------------------------------------- tools

tool("connect", {
  title: "Connect to DUPLO train",
  description:
    "Scan over Bluetooth LE and connect to a LEGO DUPLO train. Ask the user to press the green " +
    "button on the train first. Other tools auto-connect, so this is optional. If the scan fails, " +
    "the server keeps retrying in the background until `disconnect` is called.",
  inputSchema: {
    timeoutSeconds: z.number().int().min(5).max(120).default(30).describe("How long to scan"),
    name: z.string().optional().describe("Only connect to a hub with this Bluetooth name"),
  },
}, ({ timeoutSeconds = 30, name }) => train.connect({ timeoutMs: timeoutSeconds * 1000, name }));

tool("disconnect", {
  title: "Disconnect train",
  description:
    "Stop the motor and disconnect from the DUPLO train (the train then powers down). " +
    "Also stops automatic reconnecting.",
  inputSchema: {},
}, () => train.disconnect());

tool("status", {
  title: "Train status",
  description: "Connection state, hub name, battery level and current motor power.",
  inputSchema: {},
}, async () => train.status());

tool("horn", {
  title: "Sound the horn",
  description: "Play the train horn.",
  inputSchema: {
    onlyIfConnected: z.boolean().default(false)
      .describe("If true, do nothing when the train is not connected (no Bluetooth scan). Used by hooks."),
  },
}, ({ onlyIfConnected = false }) => {
  if (onlyIfConnected && !train.isConnected()) return { played: false, reason: "train not connected" };
  // Hook path: never reconnect/retry, so Claude never waits on Bluetooth.
  return train.horn({ retry: !onlyIfConnected });
});

tool("play_sound", {
  title: "Play train sound",
  description: "Play one of the built-in DUPLO train sounds.",
  inputSchema: { sound: z.enum(train.SOUNDS).describe("Sound to play") },
}, ({ sound }) => train.playSound(sound));

tool("start", {
  title: "Start / set speed",
  description:
    "Start the train or change its speed. Speed is percent motor power 0-100 " +
    "(below ~20 the train may not move; 0 stops). Keeps running until stop is called.",
  inputSchema: {
    speed: z.number().min(0).max(100).default(50).describe("Motor power in percent"),
    direction: z.enum(["forward", "backward"]).default("forward"),
  },
}, ({ speed = 50, direction = "forward" }) => train.start(speed, direction));

tool("drive", {
  title: "Drive for N seconds",
  description: "Drive at a speed for a number of seconds (max 60), then brake.",
  inputSchema: {
    speed: z.number().min(0).max(100).default(50),
    direction: z.enum(["forward", "backward"]).default("forward"),
    seconds: z.number().min(0.5).max(60).describe("Duration in seconds"),
  },
}, ({ speed = 50, direction = "forward", seconds }) => train.drive(speed, direction, seconds));

tool("stop", {
  title: "Stop the train",
  description: "Stop the train. brake=true (default) brakes immediately, false lets it coast.",
  inputSchema: { brake: z.boolean().default(true) },
}, ({ brake = true }) => train.stop({ brake }));

tool("set_light", {
  title: "Set headlight color",
  description: "Set the train's light color (NONE turns it off).",
  inputSchema: {
    color: z.enum(train.COLORS),
    onlyIfConnected: z.boolean().default(false)
      .describe("If true, do nothing when the train is not connected (no Bluetooth scan; the color is " +
        "remembered and shown after the next reconnect) and skip the write when the light already " +
        "has this color. Used by hooks."),
  },
}, ({ color, onlyIfConnected = false }) => {
  if (onlyIfConnected && !train.isConnected()) {
    train.rememberLight(color); // shown as soon as the train is back
    return { changed: false, reason: "train not connected" };
  }
  // Hook path: never reconnect/retry, so Claude never waits on Bluetooth.
  return train.setLight(color, onlyIfConnected ? { retry: false, skipIfUnchanged: true } : {});
});

// ----------------------------------------------------------------- lifecycle

// Make sure the train does not keep running when Claude Code exits.
let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (${reason})`);
  // A follower does not own the link or the state file: leave both alone, the
  // owner session is still using the train.
  if (shared.role === "owner") {
    try { await Promise.race([train.disconnect(), new Promise((r) => setTimeout(r, 3000))]); } catch { /* ignore */ }
    train.publishState({ phase: "offline", connected: false });
  }
  shared.close();
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.stdin.on("end", () => shutdown("stdin closed"));
process.stdin.on("close", () => shutdown("stdin closed"));

await shared.start(); // owner or follower? (owner: publishes state + auto-connects)
await server.connect(new StdioServerTransport());
log(`MCP server ready on stdio (${shared.role === "owner" ? "owns the train connection" : "shares another session's train connection"})`);
