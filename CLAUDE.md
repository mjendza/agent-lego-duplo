# CLAUDE.md

This repo controls a LEGO DUPLO train over Bluetooth LE via the `duplo-train` MCP server (`src/server.js`, built on node-poweredup).

## Driving the train
- Use the `mcp__duplo-train__*` tools: `connect`, `horn`, `play_sound`, `start`, `drive`, `stop`, `set_light`, `status`, `disconnect`.
- Before the first connect, tell the user to press the green button on the train (light blinks). Action tools auto-connect.
- Speed is percent power 0–100; below ~20 the train may not move. Prefer `drive` (timed) over `start` when the user gives a duration.
- Safety: if the user says stop/halt/"wait", call `stop` immediately.

## Code rules
- ESM (`"type": "module"`). Never write to stdout in `src/` — stdout is the MCP JSON-RPC channel; log with `console.error`.
- `node-poweredup` is imported lazily in `src/train.js` so the server starts without Bluetooth.
- `src/train.js` mirrors connection state to `%TEMP%/duplo-train-status.json` (`DUPLO_STATE_FILE` overrides; tests set it) for `scripts/statusline.js`. Wrap BLE calls in `run()` so they get timeout + reconnect/retry.
- Reconnect is automatic: after any failed connect or lost link `src/train.js` retries in the background until `disconnect()`, then re-applies the last requested light. Don't tell the user to re-run `/train-connect`; at most ask them to press the green button.
- `src/shared.js`: the first MCP server owns the BLE link; servers of other sessions are followers that forward tool calls to it over a local pipe (`DUPLO_SHARED_PIPE` overrides; tests set it; `DUPLO_SHARED=0` disables). Followers must not touch BLE or the state file. Register tools with `tool()` in `src/server.js` so they are forwarded.
- Standalone scripts must end with `process.exit()` (noble keeps the event loop alive).
- Hardware test: `npm run smoke`. BLE check: `npm run check:ble`.
