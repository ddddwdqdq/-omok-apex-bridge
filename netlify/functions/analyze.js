
const fs = require("node:fs");
const path = require("node:path");

const BASE = "https://ddddwdqdq.github.io/-omok-apex-bridge";
const DATA_SIZE = 40382079;

const THINK_TIME = 10000;
const MAX_DEPTH = 64;
const THREADS = 1;
const JOB_TIMEOUT = 25000;

const DATA_URL = BASE + "/rapfi-single-simd128.data";
const WASM_URL = BASE + "/rapfi-single-simd128.wasm";
const JS_URL = BASE + "/rapfi-single-simd128.js";

const CACHE_DIR = "/tmp/omok-apex";
const JS_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.js");
const WASM_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.wasm");

let engine = null;
let initPromise = null;
let assetsPromise = null;
let dataBuffer = null;
let activeJob = null;

async function download(url) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(
      "ASSET_DOWNLOAD_FAILED " + response.status
    );
  }

  return Buffer.from(await response.arrayBuffer());
}

async function ensureAssets() {
  if (
    dataBuffer &&
    fs.existsSync(JS_PATH) &&
    fs.existsSync(WASM_PATH)
  ) {
    return;
  }

  if (assetsPromise) return assetsPromise;

  assetsPromise = (async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });

    const [js, wasm, data] = await Promise.all([
      download(JS_URL),
      download(WASM_URL),
      download(DATA_URL)
    ]);

    if (data.length !== DATA_SIZE) {
      throw new Error(
        "NNUE_SIZE_MISMATCH expected=" +
        DATA_SIZE + " actual=" + data.length
      );
    }

    fs.writeFileSync(JS_PATH, js);
    fs.writeFileSync(WASM_PATH, wasm);

    dataBuffer = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength
    );
  })();

  try {
    await assetsPromise;
  } catch (error) {
    assetsPromise = null;
    throw error;
  }
}

async function initialize() {
  if (engine) return engine;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    await ensureAssets();

    const source = fs.readFileSync(JS_PATH, "utf8");

    const RapfiFactory = new Function(
      "require",
      "__dirname",
      source + "\nreturn Rapfi;"
    )(require, CACHE_DIR);

    const moduleInstance = await RapfiFactory({
      locateFile(file) {
        if (file.endsWith(".wasm")) {
          return WASM_PATH;
        }

        return path.join(CACHE_DIR, file);
      },

      getPreloadedPackage(name, size) {
        if (size && size !== DATA_SIZE) {
          throw new Error("NNUE_PRELOAD_SIZE_MISMATCH");
        }

        return dataBuffer.slice(0);
      },

      noExitRuntime: true,

      onReceiveStdout(line) {
        const value = String(line).trim();

        if (!value) return;

        const job = activeJob;

        if (job) {
          job.stdout.push(value);
        }

        const match = value.match(
          /^(\d+)\s*,\s*(\d+)(?:\s|$)/
        );

        if (!match || !job || job.done) return;

        const x = Number(match[1]);
        const y = Number(match[2]);

        if (
          !Number.isInteger(x) ||
          !Number.isInteger(y) ||
          x < 0 || x >= 15 ||
          y < 0 || y >= 15
        ) {
          return;
        }

        job.done = true;
        activeJob = null;
        clearTimeout(job.timer);

        job.resolve({
          ok: true,
          requestId: job.requestId,
          coord:
            String.fromCharCode(65 + x) +
            (y + 1),
          x,
          y
        });
      },

      onReceiveStderr(line) {
        const value = String(line).trim();

        if (!value) return;

        if (activeJob) {
          activeJob.stderr.push(value);
        }

        console.error("Rapfi stderr:", value);
      },

      print(line) {
        console.log("Rapfi:", line);
      },

      printErr(line) {
        console.error("Rapfi:", line);
      },

      onExit(code) {
        console.error("Rapfi onExit:", code);

        if (activeJob && !activeJob.done) {
          const job = activeJob;
          activeJob = null;
          clearTimeout(job.timer);

          job.reject(
            new Error("RAPFI_EXIT code=" + code)
          );
        }

        engine = null;
      },

      onAbort(reason) {
        console.error("Rapfi abort:", reason);

        if (activeJob && !activeJob.done) {
          const job = activeJob;
          activeJob = null;
          clearTimeout(job.timer);

          job.reject(
            new Error("RAPFI_ABORT " + String(reason))
          );
        }

        engine = null;
      }
    });

    engine = moduleInstance;

    return engine;
  })();

  try {
    return await initPromise;
  } catch (error) {
    engine = null;
    throw error;
  } finally {
    initPromise = null;
  }
}

/*
 * field 1 = 이번에 분석할 차례
 * field 2 = 상대 차례
 *
 * 각 색상의 좌표를 X, Y 순으로 정렬하고
 * 실제로 교대하는 순서로 재구성한다.
 */
function makeAlternatingStoneList(board, side) {
  const selfStones = [];
  const opponentStones = [];

  for (let y = 0; y < 15; y++) {
    for (let x = 0; x < 15; x++) {
      const stone = board[y * 15 + x];

      if (stone === ".") continue;

      const color = stone === "b" ? 1 : 2;
      const field = color === side ? 1 : 2;

      const item = {
        x,
        y,
        field
      };

      if (field === 1) {
        selfStones.push(item);
      } else {
        opponentStones.push(item);
      }
    }
  }

  const sortByCoordinate = (a, b) =>
    (a.x - b.x) || (a.y - b.y);

  selfStones.sort(sortByCoordinate);
  opponentStones.sort(sortByCoordinate);

  let turn;

  if (selfStones.length === opponentStones.length) {
    turn = 1;
  } else if (
    opponentStones.length === selfStones.length + 1
  ) {
    turn = 2;
  } else {
    throw new Error(
      "TURN_COUNT_MISMATCH field1=" +
      selfStones.length +
      " field2=" +
      opponentStones.length
    );
  }

  const ordered = [];

  let selfIndex = 0;
  let opponentIndex = 0;

  while (
    selfIndex < selfStones.length ||
    opponentIndex < opponentStones.length
  ) {
    if (turn === 1) {
      if (selfIndex >= selfStones.length) {
        throw new Error(
          "INVALID_BOARD_TURN_SEQUENCE"
        );
      }

      ordered.push(selfStones[selfIndex++]);
      turn = 2;
    } else {
      if (opponentIndex >= opponentStones.length) {
        throw new Error(
          "INVALID_BOARD_TURN_SEQUENCE"
        );
      }

      ordered.push(opponentStones[opponentIndex++]);
      turn = 1;
    }
  }

  return ordered;
}

function makeBoardCommand(stones) {
  const lines = ["BOARD"];

  for (const stone of stones) {
    lines.push(
      stone.x + "," +
      stone.y + "," +
      stone.field
    );
  }

  lines.push("DONE");

  // BOARD부터 DONE까지 하나의 명령으로 전달한다.
  return lines.join("\n");
}

async function analyze(job) {
  if (activeJob) {
    throw new Error("ENGINE_BUSY");
  }

  if (
    typeof job.board !== "string" ||
    job.board.length !== 225 ||
    !/^[.bw]{225}$/.test(job.board)
  ) {
    throw new Error("INVALID_BOARD");
  }

  const side = Number(job.side);

  if (side !== 1 && side !== 2) {
    throw new Error("INVALID_SIDE");
  }

  const rule = String(
    job.rule || "freestyle"
  ).toLowerCase();

  const ruleNumber =
    rule === "korean" || rule === "renju" ? 4 :
    rule === "standard" ? 1 : 0;

  const stones = makeAlternatingStoneList(
    job.board,
    side
  );

  const rapfi = await initialize();

  return await new Promise((resolve, reject) => {
    const current = {
      requestId: String(job.requestId || ""),
      resolve,
      reject,
      done: false,
      stage: "starting",
      stdout: [],
      stderr: [],
      timer: null
    };

    current.timer = setTimeout(() => {
      if (
        activeJob !== current ||
        current.done
      ) {
        return;
      }

      activeJob = null;
      engine = null;

      reject(new Error(
        "RAPFI_TIMEOUT stage=" +
        current.stage +
        " stdout=" +
        current.stdout.slice(-8).join(" | ") +
        " stderr=" +
        current.stderr.slice(-8).join(" | ")
      ));
    }, JOB_TIMEOUT);

    activeJob = current;

    function send(command, stageName) {
      current.stage = stageName;
      rapfi.sendCommand(command);
    }

    try {
      send("START 15", "START");

      send(
        "INFO rule " + ruleNumber,
        "INFO_RULE"
      );

      send(
        "INFO timeout_turn " + THINK_TIME,
        "INFO_TIMEOUT"
      );

      send(
        "INFO max_depth " + MAX_DEPTH,
        "INFO_MAX_DEPTH"
      );

      send(
        "INFO thread_num " + THREADS,
        "INFO_THREAD_NUM"
      );

      // 가장 중요한 수정:
      // BOARD + 모든 좌표 + DONE을 단 한 번에 전송한다.
      send(
        makeBoardCommand(stones),
        "BOARD_BLOCK"
      );

    } catch (error) {
      if (current.done) {
        engine = null;
        return;
      }

      if (activeJob === current) {
        activeJob = null;
        clearTimeout(current.timer);
      }

      engine = null;

      reject(new Error(
        "RAPFI_COMMAND_FAILED stage=" +
        current.stage +
        " error=" +
        (
          error && error.message
            ? error.message
            : String(error)
        ) +
        " stdout=" +
        current.stdout.slice(-8).join(" | ") +
        " stderr=" +
        current.stderr.slice(-8).join(" | ")
      ));
    }
  });
}

exports.handler = async (event) => {
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  };

  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 204,
      headers: corsHeaders,
      body: ""
    };
  }

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: corsHeaders,
      body: JSON.stringify({
        ok: false,
        error: "POST_ONLY"
      })
    };
  }

  try {
    const job = JSON.parse(event.body || "{}");
    const result = await analyze(job);

    return {
      statusCode: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(result)
    };
  } catch (error) {
    console.error(
      "Rapfi request failed:",
      error
    );

    const message =
      error && error.message
        ? error.message
        : String(error);

    const clientError =
      message.startsWith("INVALID_") ||
      message.startsWith("TURN_COUNT_MISMATCH");

    const busyError =
      message === "ENGINE_BUSY";

    return {
      statusCode:
        clientError ? 400 :
        busyError ? 429 : 500,

      headers: {
        ...corsHeaders,
        "Content-Type": "application/json"
      },

      body: JSON.stringify({
        ok: false,
        error: message
      })
    };
  }
};
