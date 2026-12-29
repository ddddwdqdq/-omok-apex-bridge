importScripts("./rapfi-single-simd128.js");

const DATA_URL =
  "https://github.com/brianhliou/rapfi-wasm/releases/download/v0.1.0/rapfi-single-simd128.data";

let engine = null;
let initializing = null;
let pending = null;
let currentRule = -1;

function sendResultLine(line) {
  const text = String(line || "").trim();
  if (!pending) return;
  const match = text.match(/^(\d+)\s*,\s*(\d+)$/);
  if (!match) return;

  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || x >= 15 || y < 0 || y >= 15) return;

  const job = pending;
  pending = null;
  // Gomocup coordinates use y=0 at the bottom; board UI uses row 0 at the top.
  const coord = String.fromCharCode(65 + x) + String(y + 1);
  postMessage({
    type: "result",
    requestId: job.requestId,
    coord,
    x,
    y,
    side: job.side
  });
}

async function getEngine() {
  if (engine) return engine;
  if (initializing) return initializing;

  initializing = (async () => {
    const instance = await Rapfi({
      locateFile: (file) => {
        if (file.endsWith(".data")) return DATA_URL;
        return new URL(file, self.location.href).href;
      },
      onReceiveStdout: sendResultLine,
      onReceiveStderr: (line) => postMessage({ type: "log", text: String(line) })
    });
    engine = instance;
    engine.sendCommand("START 15");
    engine.sendCommand("INFO timeout_turn 8000");
    postMessage({ type: "ready" });
    return engine;
  })();

  try {
    return await initializing;
  } catch (error) {
    initializing = null;
    throw error;
  }
}

function ruleNumber(rule) {
  const value = String(rule ?? "").toLowerCase();
  if (value.includes("renju") || value === "4") return 4;
  if (value.includes("standard") || value.includes("exact") || value === "1") return 1;
  return 0;
}

onmessage = async (event) => {
  const job = event.data;
  if (!job || job.type !== "board") return;
  try {
    if (typeof job.board !== "string" || job.board.length !== 225 ||
        !/^[.bw]{225}$/.test(job.board)) {
      throw new Error("보드 데이터가 225칸 형식이 아닙니다");
    }

    const rapfi = await getEngine();
    const rule = ruleNumber(job.rule);
    if (rule !== currentRule) {
      rapfi.sendCommand("INFO rule " + rule);
      currentRule = rule;
    }

    pending = {
      requestId: job.requestId,
      side: job.side
    };

    rapfi.sendCommand("BOARD");
    for (let i = 0; i < 225; i++) {
      const stone = job.board[i];
      if (stone === ".") continue;
      const row = Math.floor(i / 15);
      const col = i % 15;
      const y = 14 - row;
      const player = stone === "b" ? 1 : 2;
      rapfi.sendCommand(`${col},${y},${player}`);
    }
    rapfi.sendCommand("DONE");
    postMessage({ type: "thinking", requestId: job.requestId });
  } catch (error) {
    pending = null;
    postMessage({
      type: "error",
      requestId: job.requestId,
      message: String(error && error.message || error)
    });
  }
};
