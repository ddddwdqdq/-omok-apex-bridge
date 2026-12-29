/* OMOK APEX - Rapfi Web Worker
 * Loads the official Rapfi WASM build and evaluates board snapshots.
 * Board format: 225 chars, row-major, '.' empty, 'b' black, 'w' white.
 */
const ENGINE_JS = "./rapfi-single-simd128.js";
const ENGINE_DATA = "https://github.com/brianhliou/rapfi-wasm/releases/download/v0.1.0/rapfi-single-simd128.data";

let engine = null;
let loadingPromise = null;
let pending = null;
let stdoutBuffer = [];

function send(type, extra = {}) {
  self.postMessage({ type, ...extra });
}

function mapRule(rule) {
  const r = String(rule ?? "freestyle").toLowerCase();
  if (r === "renju" || r === "korean" || r === "4" || r === "2") return 4;
  if (r === "standard" || r === "1") return 1;
  return 0;
}

function parseCoord(line) {
  const m = String(line).trim().match(/^(\d+)\s*,\s*(\d+)$/);
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  if (x < 0 || x > 14 || y < 0 || y > 14) return null;
  // Rapfi/Gomocup coordinates use bottom-left origin; app uses top-left.
  return String.fromCharCode(65 + x) + String(15 - y);
}

function initialize() {
  if (engine) return Promise.resolve(engine);
  if (loadingPromise) return loadingPromise;

  loadingPromise = new Promise((resolve, reject) => {
    try {
      importScripts(ENGINE_JS);
      if (typeof Rapfi !== "function") {
        throw new Error("Rapfi loader did not expose Rapfi()");
      }
      Rapfi({
        locateFile: (file) => {
          if (file.endsWith(".data")) return ENGINE_DATA;
          return "./" + file;
        },
        onReceiveStdout: (line) => {
          const value = String(line).trim();
          if (!value) return;
          stdoutBuffer.push(value);
          const coord = parseCoord(value);
          if (coord && pending) {
            const p = pending;
            pending = null;
            send("result", {
              requestId: p.requestId,
              coord,
              x: coord.charCodeAt(0) - 65,
              y: Number(coord.slice(1)) - 1
            });
          }
        },
        onReceiveStderr: (line) => send("log", { message: String(line) })
      }).then((instance) => {
        engine = instance;
        engine.sendCommand("START 15");
        engine.sendCommand("INFO timeout_turn 8000");
        send("ready");
        resolve(engine);
      }).catch(reject);
    } catch (e) {
      reject(e);
    }
  }).catch((e) => {
    loadingPromise = null;
    throw e;
  });

  return loadingPromise;
}

function makeBoardCommands(board, side, rule) {
  if (typeof board !== "string" || board.length !== 225) {
    throw new Error("Board must be a 225-character string");
  }
  const me = Number(side) === 2 ? "w" : "b";
  const opponent = me === "b" ? "w" : "b";
  const moves = [];
  for (let row = 0; row < 15; row++) {
    for (let col = 0; col < 15; col++) {
      const cell = board[row * 15 + col].toLowerCase();
      if (cell === "b" || cell === "w") {
        moves.push({ x: col, y: 14 - row, field: cell === me ? 1 : 2 });
      }
    }
  }

  // Alternate fields to give the engine a deterministic board input order.
  // This is NOT a reconstruction of actual move chronology for Renju.
  moves.sort((a, b) => a.field - b.field || a.y - b.y || a.x - b.x);

  const commands = ["START 15", `INFO rule ${mapRule(rule)}`];
  for (const m of moves) commands.push(`BOARD ${m.x},${m.y},${m.field}`);
  commands.push("DONE");
  return commands;
}

async function analyze(msg) {
  await initialize();
  const requestId = msg.requestId ?? "";
  pending = { requestId };
  stdoutBuffer = [];
  send("thinking", { requestId });

  for (const command of makeBoardCommands(msg.board, msg.side, msg.rule)) {
    engine.sendCommand(command);
  }

  // Some builds may report the move after the command loop returns.
  setTimeout(() => {
    if (pending && pending.requestId === requestId) {
      pending = null;
      send("error", {
        requestId,
        message: "Rapfi did not return a coordinate. Check engine/data loading and board input."
      });
    }
  }, 12000);
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  try {
    if (msg.type === "board") {
      await analyze(msg);
    } else if (msg.type === "init") {
      send("loading");
      await initialize();
    }
  } catch (e) {
    send("error", {
      requestId: msg.requestId ?? "",
      message: e && e.message ? e.message : String(e)
    });
  }
};

send("loading");
initialize().catch((e) => {
  send("error", { message: e && e.message ? e.message : String(e) });
});
