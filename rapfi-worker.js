
const ENGINE_JS = "./rapfi-single-simd128.js";
const ENGINE_DATA =
  "https://github.com/brianhliou/rapfi-wasm/releases/download/v0.1.0/rapfi-single-simd128.data";

let engine = null;
let initPromise = null;
let pending = null;

function emit(type, extra = {}) {
  self.postMessage({ type, ...extra });
}

function ruleCode(rule) {
  const s = String(rule ?? "freestyle").toLowerCase();
  if (["renju", "korean", "4", "2"].includes(s)) return 4;
  if (["standard", "1"].includes(s)) return 1;
  return 0;
}

function initialize() {
  if (engine) return Promise.resolve(engine);
  if (initPromise) return initPromise;

  emit("loading", { message: "Rapfi WASM/NNUE 초기화 시작" });

  initPromise = (async () => {
    importScripts(ENGINE_JS);

    if (typeof Rapfi !== "function") {
      throw new Error("Rapfi() 로더를 찾지 못했습니다.");
    }

    const instance = await Rapfi({
      locateFile: file => {
        if (file.endsWith(".data")) return ENGINE_DATA;
        return new URL(file, self.location.href).href;
      },

      onReceiveStdout: line => {
        const m = String(line).trim().match(/^(\d+)\s*,\s*(\d+)$/);
        if (!m || !pending) return;

        const x = Number(m[1]);
        const y = Number(m[2]);

        if (x < 0 || x > 14 || y < 0 || y > 14) return;

        const job = pending;
        pending = null;

        const coord =
          String.fromCharCode(65 + x) + String(15 - y);

        emit("result", {
          requestId: job.requestId,
          coord,
          x,
          y,
          side: job.side
        });
      },

      onReceiveStderr: line => {
        emit("log", { message: String(line) });
      }
    });

    engine = instance;
    engine.sendCommand("START 15");
    engine.sendCommand("INFO timeout_turn 8000");

    emit("ready", { message: "Rapfi 엔진 초기화 완료" });
    return engine;
  })().catch(error => {
    initPromise = null;
    emit("error", {
      message: error?.message || String(error)
    });
    throw error;
  });

  return initPromise;
}

function boardCommands(board, side, rule) {
  if (
    typeof board !== "string" ||
    board.length !== 225 ||
    !/^[.bw]{225}$/.test(board)
  ) {
    throw new Error("잘못된 보드 데이터입니다.");
  }

  const own = Number(side) === 2 ? "w" : "b";
  const stones = [];

  for (let row = 0; row < 15; row++) {
    for (let col = 0; col < 15; col++) {
      const cell = board[row * 15 + col];

      if (cell === "b" || cell === "w") {
        stones.push({
          x: col,
          y: 14 - row,
          field: cell === own ? 1 : 2
        });
      }
    }
  }

  stones.sort(
    (a, b) =>
      a.field - b.field ||
      a.y - b.y ||
      a.x - b.x
  );

  return [
    "START 15",
    `INFO rule ${ruleCode(rule)}`,
    ...stones.map(
      s => `BOARD ${s.x},${s.y},${s.field}`
    ),
    "DONE"
  ];
}

self.onmessage = async event => {
  const msg = event.data || {};

  if (msg.type === "init") {
    try {
      await initialize();
    } catch (_) {}
    return;
  }

  if (msg.type !== "board") return;

  try {
    const rapfi = await initialize();

    pending = {
      requestId: msg.requestId,
      side: msg.side
    };

    emit("thinking", {
      requestId: msg.requestId
    });

    for (const command of boardCommands(
      msg.board,
      msg.side,
      msg.rule
    )) {
      rapfi.sendCommand(command);
    }

    setTimeout(() => {
      if (
        pending &&
        pending.requestId === msg.requestId
      ) {
        pending = null;
        emit("error", {
          requestId: msg.requestId,
          message: "분석 좌표 응답 시간 초과"
        });
      }
    }, 15000);

  } catch (error) {
    pending = null;
    emit("error", {
      requestId: msg.requestId,
      message: error?.message || String(error)
    });
  }
};

initialize().catch(() => {});
