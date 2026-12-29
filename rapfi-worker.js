
importScripts("./rapfi-single-simd128.js");

const DATA_URL =
  "https://github.com/brianhliou/rapfi-wasm/releases/download/v0.1.0/rapfi-single-simd128.data";

let engine = null;
let initializing = null;
let busy = false;
let currentJob = null;
let lastStdout = "";

function log(message) {
  postMessage({ type: "log", message: String(message) });
}

function fail(message) {
  postMessage({ type: "error", message: String(message) });
}

async function initialize() {
  if (engine) return engine;
  if (initializing) return initializing;

  initializing = (async () => {
    postMessage({ type: "loading" });
    log("Rapfi WASM 초기화 시작");

    try {
      engine = await Rapfi({
        locateFile(path, prefix) {
          if (path.endsWith(".data")) return DATA_URL;
          if (path.endsWith(".wasm")) {
            return "./rapfi-single-simd128.wasm";
          }
          return prefix + path;
        },

        onReceiveStdout(line) {
          const s = String(line).trim();
          if (!s) return;

          lastStdout = s;
          log("Rapfi: " + s);

          const match = s.match(/^(\d+)\s*,\s*(\d+)$/);
          if (match && currentJob) {
            const x = Number(match[1]);
            const y = Number(match[2]);

            if (
              Number.isInteger(x) &&
              Number.isInteger(y) &&
              x >= 0 && x < 15 &&
              y >= 0 && y < 15
            ) {
              const coord =
                String.fromCharCode(65 + x) + (y + 1);

              postMessage({
                type: "result",
                requestId: currentJob.requestId,
                coord,
                x,
                y
              });
            }
          }
        },

        onReceiveStderr(line) {
          log("Rapfi stderr: " + line);
        },

        print(line) {
          log(line);
        },

        printErr(line) {
          log("ERROR: " + line);
        },

        onAbort(reason) {
          fail("Rapfi abort: " + reason);
        }
      });

      log("Rapfi 엔진 초기화 완료");
      postMessage({ type: "ready" });
      return engine;
    } catch (e) {
      engine = null;
      fail("엔진 초기화 실패: " + (e?.message || String(e)));
      throw e;
    } finally {
      initializing = null;
    }
  })();

  return initializing;
}

function parseBoard(text) {
  if (typeof text !== "string" || text.length !== 225) {
    throw new Error("보드 데이터는 225자여야 합니다.");
  }

  const stones = [];

  for (let y = 0; y < 15; y++) {
    for (let x = 0; x < 15; x++) {
      const stone = text[y * 15 + x];

      if (stone === "b") stones.push({ x, y, stone: 1 });
      else if (stone === "w") stones.push({ x, y, stone: 2 });
      else if (stone !== ".") {
        throw new Error("잘못된 보드 문자: " + stone);
      }
    }
  }

  return stones;
}

function analyze(job) {
  if (!engine) throw new Error("엔진이 준비되지 않았습니다.");
  if (busy) throw new Error("이전 분석이 아직 진행 중입니다.");

  busy = true;
  currentJob = job;
  lastStdout = "";

  try {
    const stones = parseBoard(job.board);
    const side = Number(job.side) === 2 ? 2 : 1;

    // 현재 차례의 돌을 field 1, 상대 돌을 field 2로 변환
    engine.sendCommand("START 15");

    const rule = String(job.rule || "freestyle").toLowerCase();
    const ruleNumber =
      rule === "korean" || rule === "renju" ? 4 :
      rule === "standard" ? 1 : 0;

    engine.sendCommand("INFO rule " + ruleNumber);
    engine.sendCommand("INFO timeout_turn 3000");

    engine.sendCommand("BOARD");

    for (const s of stones) {
      const field = s.stone === side ? 1 : 2;
      engine.sendCommand(`${s.x},${s.y},${field}`);
    }

    engine.sendCommand("DONE");

    if (!lastStdout.match(/^\d+\s*,\s*\d+$/)) {
      log("분석 응답 대기 또는 응답 형식 확인 필요");
    }
  } catch (e) {
    fail("분석 오류: " + (e?.message || String(e)));
    currentJob = null;
    busy = false;
  }
}

self.onmessage = async (event) => {
  const msg = event.data || {};

  if (msg.type === "init") {
    try {
      await initialize();
    } catch (_) {}
    return;
  }

  if (msg.type === "board") {
    try {
      await initialize();
      analyze(msg);
    } catch (_) {}
  }
};
