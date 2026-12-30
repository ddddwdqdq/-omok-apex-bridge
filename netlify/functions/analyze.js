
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

let engine = null;
let initPromise = null;
let activeJob = null;
let dataBuffer = null;
let wasmPath = null;

async function download(url) {
  const r = await fetch(url);

  if (!r.ok) {
    throw new Error("Download failed: " + r.status);
  }

  return Buffer.from(await r.arrayBuffer());
}

async function initialize() {
  if (engine) return engine;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const dir = "/tmp/omok-apex";

    fs.mkdirSync(dir, { recursive: true });

    const jsPath = path.join(dir, "rapfi.js");
    wasmPath = path.join(dir, "rapfi.wasm");

    const [js, wasm, data] = await Promise.all([
      download(JS_URL),
      download(WASM_URL),
      download(DATA_URL)
    ]);

    if (data.length !== DATA_SIZE) {
      throw new Error("NNUE size mismatch: " + data.length);
    }

    fs.writeFileSync(jsPath, js);
    fs.writeFileSync(wasmPath, wasm);

    dataBuffer = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength
    );

    const source = fs.readFileSync(jsPath, "utf8");

    const RapfiFactory = new Function(
      "require",
      "__dirname",
      source + "\nreturn Rapfi;"
    )(require, dir);

    engine = await RapfiFactory({
      locateFile(file) {
        if (file.endsWith(".wasm")) {
          return wasmPath;
        }

        return path.join(dir, file);
      },

      getPreloadedPackage() {
        return dataBuffer;
      },

      onReceiveStdout(line) {
        const text = String(line).trim();
        const match = text.match(/^(\d+)\s*,\s*(\d+)$/);

        if (!match || !activeJob) return;

        const x = Number(match[1]);
        const y = Number(match[2]);

        if (
          x < 0 || x >= 15 ||
          y < 0 || y >= 15
        ) {
          return;
        }

        const job = activeJob;

        activeJob = null;
        clearTimeout(job.timer);

        job.resolve({
          ok: true,
          requestId: job.requestId,
          coord: String.fromCharCode(65 + x) + (y + 1),
          x,
          y
        });
      },

      onReceiveStderr(line) {
        console.error("Rapfi:", line);
      },

      print(line) {
        console.log(line);
      },

      printErr(line) {
        console.error(line);
      },

      onAbort(reason) {
        console.error("Rapfi abort:", reason);

        if (activeJob) {
          const job = activeJob;
          activeJob = null;
          clearTimeout(job.timer);
          job.reject(
            new Error("RAPFI_ABORT: " + String(reason))
          );
        }
      }
    });

    return engine;
  })();

  try {
    return await initPromise;
  } catch (e) {
    engine = null;
    throw e;
  } finally {
    initPromise = null;
  }
}

function parseAndSortStones(board, side) {
  const stones = [];

  for (let y = 0; y < 15; y++) {
    for (let x = 0; x < 15; x++) {
      const ch = board[y * 15 + x];

      if (ch === ".") continue;

      const color = ch === "b" ? 1 : 2;

      stones.push({
        x,
        y,
        field: color === side ? 1 : 2
      });
    }
  }

  // X 오름차순, 같은 X에서는 Y 오름차순
  stones.sort((a, b) =>
    (a.x - b.x) || (a.y - b.y)
  );

  return stones;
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

  const stones = parseAndSortStones(
    job.board,
    side
  );

  const rapfi = await initialize();

  return await new Promise((resolve, reject) => {
    const current = {
      requestId: job.requestId || "",
      resolve,
      reject,
      timer: null
    };

    current.timer = setTimeout(() => {
      if (activeJob !== current) return;

      activeJob = null;
      reject(new Error("RAPFI_TIMEOUT"));
    }, JOB_TIMEOUT);

    activeJob = current;

    try {
      rapfi.sendCommand("START 15");
      rapfi.sendCommand("INFO rule " + ruleNumber);
      rapfi.sendCommand("INFO timeout_turn " + THINK_TIME);
      rapfi.sendCommand("INFO max_depth " + MAX_DEPTH);
      rapfi.sendCommand("INFO thread_num " + THREADS);

      rapfi.sendCommand("BOARD");

      // 정렬된 좌표 순서로 모든 돌 전달
      for (const stone of stones) {
        rapfi.sendCommand(
          `${stone.x},${stone.y},${stone.field}`
        );
      }

      rapfi.sendCommand("DONE");

    } catch (e) {
      if (activeJob === current) {
        activeJob = null;
        clearTimeout(current.timer);
        reject(e);
      }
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

  } catch (e) {
    console.error(e);

    return {
      statusCode: 500,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        ok: false,
        error: e.message || String(e)
      })
    };
  }
};
