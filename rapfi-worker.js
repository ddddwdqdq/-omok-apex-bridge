
importScripts("./rapfi-single-simd128.js");

const DATA_URL = "./rapfi-single-simd128.data";
const WASM_URL = "./rapfi-single-simd128.wasm";
const DATA_SIZE = 40382079;

let engine = null;
let initPromise = null;
let busy = false;
let currentJob = null;

function log(message) {
  postMessage({
    type: "log",
    message: String(message)
  });
}

function error(message) {
  postMessage({
    type: "error",
    message: String(message)
  });
}

async function downloadData() {
  log("GitHub Pages NNUE 다운로드 시작");

  const response = await fetch(DATA_URL, {
    method: "GET",
    cache: "force-cache"
  });

  if (!response.ok) {
    throw new Error("NNUE HTTP 오류: " + response.status);
  }

  const buffer = await response.arrayBuffer();

  log("NNUE 수신: " + buffer.byteLength + " bytes");

  if (buffer.byteLength !== DATA_SIZE) {
    throw new Error(
      "NNUE 크기 불일치: " + buffer.byteLength
    );
  }

  return buffer;
}

async function initialize() {
  if (engine) return engine;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    postMessage({ type: "loading" });

    try {
      const dataBuffer = await downloadData();

      log("Rapfi WASM / NNUE 초기화");

      engine = await Rapfi({
        locateFile(path, prefix) {
          if (path.endsWith(".wasm")) {
            return WASM_URL;
          }

          if (path.endsWith(".data")) {
            return DATA_URL;
          }

          return prefix + path;
        },

        getPreloadedPackage(name, size) {
          log("NNUE 패키지 전달: " + size);
          return dataBuffer;
        },

        onReceiveStdout(line) {
          const text = String(line).trim();

          if (!text) return;

          log("Rapfi: " + text);

          const match = text.match(/^(\d+)\s*,\s*(\d+)$/);

          if (match && currentJob) {
            const x = Number(match[1]);
            const y = Number(match[2]);

            if (
              x >= 0 && x < 15 &&
              y >= 0 && y < 15
            ) {
              const coord =
                String.fromCharCode(65 + x) + (y + 1);

              postMessage({
                type: "result",
                requestId: currentJob.requestId,
                coord: coord,
                x: x,
                y: y
              });

              currentJob = null;
              busy = false;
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
          log("Rapfi error: " + line);
        },

        onAbort(reason) {
          error("WASM Abort: " + reason);
        }
      });

      postMessage({ type: "ready" });
      log("Rapfi 초기화 완료");

      return engine;

    } catch (e) {
      engine = null;

      error(
        "초기화 실패: " +
        (e.message || String(e))
      );

      throw e;

    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

function analyze(job) {
  if (!engine) {
    throw new Error("엔진 미준비");
  }

  if (busy) {
    throw new Error("이전 분석 진행 중");
  }

  busy = true;
  currentJob = job;

  try {
    if (
      typeof job.board !== "string" ||
      job.board.length !== 225
    ) {
      throw new Error("잘못된 보드 데이터");
    }

    const side = Number(job.side) === 2 ? 2 : 1;

    const rule = String(
      job.rule || "freestyle"
    ).toLowerCase();

    const ruleNumber =
      rule === "korean" || rule === "renju" ? 4 :
      rule === "standard" ? 1 : 0;

    engine.sendCommand("START 15");
    engine.sendCommand("INFO rule " + ruleNumber);
    engine.sendCommand("INFO timeout_turn 3000");
    engine.sendCommand("BOARD");

    for (let y = 0; y < 15; y++) {
      for (let x = 0; x < 15; x++) {
        const stone = job.board[y * 15 + x];

        if (stone === ".") continue;

        if (stone !== "b" && stone !== "w") {
          throw new Error("잘못된 돌 데이터");
        }

        const color = stone === "b" ? 1 : 2;
        const field = color === side ? 1 : 2;

        engine.sendCommand(
          `${x},${y},${field}`
        );
      }
    }

    engine.sendCommand("DONE");

    log("보드 전달 완료. 분석 응답 대기");

  } catch (e) {
    currentJob = null;
    busy = false;
    throw e;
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

    } catch (e) {
      error(
        "분석 실패: " +
        (e.message || String(e))
      );
    }
  }
};
