// One train, many Claude Code sessions.
//
// The hub accepts a single Bluetooth connection, but every Claude Code session
// (folder / agent) starts its own MCP server. To stop them fighting over the
// train, the servers elect one OWNER through a local named pipe / unix socket:
//
//  - the first server to listen on the endpoint is the owner. Only the owner
//    touches Bluetooth and writes the status-line state file;
//  - every other server is a FOLLOWER: it forwards its tool calls (including
//    the hook-driven light/horn "state" pushes) to the owner. The train shows
//    whatever was pushed last, no matter which session pushed it;
//  - when the owner exits, its pipe closes and a follower takes over.
//
// Wire format: one JSON object per line. Owner greets with {hello: pid};
// follower sends {id, tool, args}; owner answers {id, result}.
//
// IMPORTANT: this module never writes to stdout (stdout is the MCP wire).

import net from "node:net";
import os from "node:os";
import path from "node:path";
import { unlinkSync } from "node:fs";

const isWin = process.platform === "win32";

export const SHARED_ENDPOINT =
  process.env.DUPLO_SHARED_PIPE ||
  (isWin ? "\\\\.\\pipe\\duplo-train" : path.join(os.tmpdir(), "duplo-train.sock"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Call onMessage for every complete JSON line received on the socket. */
function readLines(sock, onMessage) {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      onMessage(msg);
    }
  });
}

/**
 * @param {object} o
 * @param {boolean} o.enabled false = always owner, no pipe (one server per train, as before)
 * @param {(tool: string, args: object) => Promise<object>} o.handle runs a tool locally (owner side)
 * @param {(takeover: boolean) => void} o.onOwner called whenever this process becomes the owner
 * @param {(...a: any[]) => void} o.log
 */
export function createShared({ endpoint = SHARED_ENDPOINT, enabled = true, handle, onOwner, log = () => {} }) {
  let listener = null;
  let socket = null;
  let closed = false;
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject, timer }

  const self = {
    role: "owner",   // "owner" | "follower"
    ownerPid: null,
    ready: Promise.resolve(), // settles when the current election is over
    start() { self.ready = enabled ? elect(false) : becomeOwner(false); return self.ready; },
    forward,
    close,
  };

  async function becomeOwner(takeover) {
    self.role = "owner";
    self.ownerPid = process.pid;
    onOwner?.(takeover);
  }

  function listen() {
    return new Promise((resolve, reject) => {
      const srv = net.createServer(serve);
      srv.once("error", reject);
      srv.listen(endpoint, () => {
        srv.removeListener("error", reject);
        srv.on("error", (e) => log("shared: listener error:", e.message));
        resolve(srv);
      });
    });
  }

  /** Owner side: answer one follower. */
  function serve(sock) {
    sock.on("error", () => { /* follower went away */ });
    sock.write(JSON.stringify({ hello: process.pid }) + "\n");
    readLines(sock, (msg) => {
      if (msg?.id == null || typeof msg.tool !== "string") return;
      Promise.resolve()
        .then(() => handle(msg.tool, msg.args ?? {}))
        .catch((e) => ({ content: [{ type: "text", text: `Error: ${e?.message ?? e}` }], isError: true }))
        .then((result) => { if (!sock.destroyed) sock.write(JSON.stringify({ id: msg.id, result }) + "\n"); });
    });
  }

  function attach() {
    return new Promise((resolve, reject) => {
      const s = net.connect(endpoint);
      s.once("error", reject);
      s.once("connect", () => { s.removeListener("error", reject); resolve(s); });
    });
  }

  /** Follower side: route answers, and take over when the owner disappears. */
  function follow(s) {
    socket = s;
    self.role = "follower";
    self.ownerPid = null;
    s.on("error", () => { /* handled by "close" */ });
    readLines(s, (msg) => {
      if (msg?.hello) { self.ownerPid = msg.hello; log(`shared: follower of the train owner (pid ${msg.hello})`); return; }
      const p = pending.get(msg?.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg.result);
    });
    s.on("close", () => {
      if (socket === s) socket = null;
      for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(ownerLost()); pending.delete(id); }
      if (closed) return;
      log("shared: the train owner went away, trying to take over");
      self.ready = elect(true);
    });
  }

  /** Become the owner if the endpoint is free, otherwise follow whoever has it. */
  async function elect(takeover) {
    // Jitter so several followers do not all grab a dead owner's endpoint at once.
    if (takeover) await sleep(Math.random() * 300);
    for (let i = 0; i < 20 && !closed; i++) {
      try {
        listener = await listen();
        log(`shared: this session owns the train connection${takeover ? " (took over)" : ""}`);
        return becomeOwner(takeover);
      } catch (e) {
        if (e.code !== "EADDRINUSE") {
          log(`shared: cannot listen on ${endpoint} (${e.message}); running standalone`);
          return becomeOwner(takeover);
        }
      }
      try {
        follow(await attach());
        return;
      } catch (e) {
        // Unix: a crashed owner leaves its socket file behind. (Windows pipes vanish with the process.)
        if (!isWin && e.code === "ECONNREFUSED") { try { unlinkSync(endpoint); } catch { /* ignore */ } }
        await sleep(100 + Math.random() * 200);
      }
    }
    if (closed) return;
    log("shared: could not join the shared train connection; running standalone");
    return becomeOwner(takeover);
  }

  function ownerLost() {
    const e = new Error("The session that owns the train connection went away.");
    e.ownerLost = true;
    return e;
  }

  /** Follower: run a tool on the owner. Rejects with .ownerLost when the pipe is gone. */
  function forward(tool, args, timeoutMs) {
    if (!socket || socket.destroyed) return Promise.reject(ownerLost());
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`The session that owns the train did not answer within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      socket.write(JSON.stringify({ id, tool, args }) + "\n");
    });
  }

  function close() {
    closed = true;
    try { socket?.destroy(); } catch { /* ignore */ }
    try { listener?.close(); } catch { /* ignore */ }
  }

  return self;
}
