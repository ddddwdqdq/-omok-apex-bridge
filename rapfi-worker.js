
importScripts("./rapfi-single-simd128.js");

const DATA_URL = "./rapfi-single-simd128.data";
const WASM_URL = "./rapfi-single-simd128.wasm";
const DATA_SIZE = 40382079;

const THINK_TIME = 10000;
const MAX_DEPTH = 64;
const THREADS = 1;

let engine = null;
let initPromise = null;
let dataBuffer = null;

let busy = false;
let currentJob = null;
let resultSent = false;

function log(message) {
  postMessage({ type: "log", message: String(message) });
}

function error(message) {
  postMessage({ type: "error", message: String(message) });
}

async function downloadData() {
  if (dataBuffer) return dataBuffer;

  log("Mix9 NNUE 다운로드 시작");

  const response = await fetch(DATA_URL, {
    cache: "force-cache"
  });

  if (!response.ok) {
    throw new Error("NNUE HTTP " + response.status);
  }

  const buffer = await response.arrayBuffer();

  if (buffer.byteLength !== DATA_SIZE) {
    throw new Error("NNUE 크기 오류: " + buffer.byteLength);
  }

  dataBuffer = buffer;
  log("NNUE 수신: " + buffer.byteLength + " bytes");

  return dataBuffer;
}

async function initialize() {
  if (engine) return engine;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    postMessage({ type: "loading" });

    try {
      const data = await downloadData();

      log("Rapfi WASM / NNUE 초기화");

      engine = await Rapfi({
        locateFile(path, prefix) {
          if (path.endsWith(".wasm")) return WASM_URL;
          if (path.endsWith(".data")) return DATA_URL;
          return prefix + path;
        },

        getPreloadedPackage(name, size) {
          log("NNUE 패키지 전달");
          return data;
        },

        onReceiveStdout(line) {
          const text = String(line).trim();
          if (!text) return;

          log("Rapfi: " + text);

          const match = text.match(/^(\d+)\s*,\s*(\d+)$/);

          if (!match || !currentJob) return;

          const x = Number(match[1]);
          const y = Number(match[2]);

          if (x < 0 || x >= 15 || y < 0 || y >= 15) {
            return;
          }

          const job = currentJob;
          resultSent = true;

          currentJob = null;
          busy = false;

          postMessage({
            type: "result",
            requestId: job.requestId,
            coord: String.fromCharCode(65 + x) + (y + 1),
            x,
            y
          });

          log("추천 좌표 전달 완료");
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
        },

        onExit(status) {
          log("Rapfi 종료 코드: " + status);
        }
      });

      postMessage({ type: "ready" });
      log("Rapfi 초기화 완료");

      return engine;

    } catch (e) {
      engine = null;
      error("초기화 실패: " + (e.message || String(e)));
      throw e;

    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

function analyze(job) {
  if (!engine) throw new Error("엔진 미준비");
  if (busy) throw new Error("이전 분석 진행 중");

  if (
    typeof job.board !== "string" ||
    job.board.length !== 225 ||
    !/^[.bw]{225}$/.test(job.board)
  ) {
    throw new Error("잘못된 보드 데이터");
  }

  const side = Number(job.side) === 2 ? 2 : 1;
  const rule = String(job.rule || "freestyle").toLowerCase();

  const ruleNumber =
    rule === "korean" || rule === "renju" ? 4 :
    rule === "standard" ? 1 : 0;

  busy = true;
  currentJob = job;
  resultSent = false;

  try {
    engine.sendCommand("START 15");

    engine.sendCommand("INFO rule " + ruleNumber);

    // 10초까지 탐색
    engine.sendCommand("INFO timeout_turn " + THINK_TIME);

    // 최대 탐색 깊이
    engine.sendCommand("INFO max_depth " + MAX_DEPTH);

    // iPhone 단일 스레드 WASM에 맞춤
    engine.sendCommand("INFO thread_num " + THREADS);

    engine.sendCommand("BOARD");

    for (let y = 0; y < 15; y++) {
      for (let x = 0; x < 15; x++) {
        const stone = job.board[y * 15 + x];

        if (stone === ".") continue;

        const color = stone === "b" ? 1 : 2;
        const field = color === side ? 1 : 2;

        engine.sendCommand(`${x},${y},${field}`);
      }
    }

    engine.sendCommand("DONE");

    log("분석 명령 전송 완료");

  } catch (e) {
    const message = e && e.message
      ? e.message
      : String(e);

    // 추천 결과를 이미 전달한 뒤의 exit(0)은 정상 종료
    if (
      resultSent &&
      message.includes("Program terminated with exit(0)")
    ) {
      engine = null;
      currentJob = null;
      busy = false;

      log("분석 완료: 정상 종료");
      return;
    }

    engine = null;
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
      error("분석 실패: " + (e.message || String(e)));
    }
  }
};
