
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  Worker,
  isMainThread,
  parentPort,
  workerData
} = require("node:worker_threads");

const BASE = "https://ddddwdqdq.github.io/-omok-apex-bridge";
const DATA_SIZE = 40382079;
const DATA_URL = BASE + "/rapfi-single-simd128.data";
const WASM_URL = BASE + "/rapfi-single-simd128.wasm";
const JS_URL = BASE + "/rapfi-single-simd128.js";

const CACHE_DIR = "/tmp/omok-apex-rapfi";
const JS_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.js");
const WASM_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.wasm");
const DATA_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.data");
const ASSET_MANIFEST_PATH = path.join(CACHE_DIR, "assets.manifest.json");

// Rapfi MAX_MEMORY accepts bytes and converts internally to KiB.
const ENGINE_MEMORY_BYTES = 512 * 1024 * 1024;
const MAX_DEPTH = 255;

// Rapfi mapping:
// 2=SQUARE3, 3=SQUARE3_LINE4, 4=SQUARE4, 5=FULL_BOARD.
const CANDIDATE_FACTOR = 3;

const ENGINE_VERSION = "rapfi-single-simd128-squares3-line4-v1";

// Search ceiling: 24.5s. Parent watchdog: 24.9s.
const MAX_THINK_MS = 24500;
const SEARCH_WATCHDOG_MS = 24900;
const TOTAL_REQUEST_TIMEOUT_MS = 55000;
const ASSET_DOWNLOAD_TIMEOUT_MS = 20000;

// Original successful-result cache lifetime retained.
const CACHE_TTL_MS = 240000;
const CACHE_MAX_ENTRIES = 128;

const PHI = (1 + Math.sqrt(5)) / 2;
const THINK_TIMES = Object.freeze([
  Math.round(MAX_THINK_MS / (PHI * PHI)),
  Math.round(MAX_THINK_MS / PHI),
  MAX_THINK_MS
]);

function chooseThinkTime(stoneCount, force) {
  let tier = stoneCount <= 6 ? 0 : stoneCount <= 24 ? 1 : 2;
  if (force) tier = Math.min(tier + 1, 2);
  return THINK_TIMES[tier];
}

function makeStoneList(board, side, moves) {
  const boardStones = [];

  for (let y = 0; y < 15; y++) {
    for (let x = 0; x < 15; x++) {
      const ch = board[y * 15 + x];
      if (ch !== ".") {
        boardStones.push({
          x,
          y,
          color: ch === "b" ? 1 : 2
        });
      }
    }
  }

  const blackCount = boardStones.filter(s => s.color === 1).length;
  const whiteCount = boardStones.length - blackCount;

  if (boardStones.length === 0 && side !== 1) {
    throw new Error("EMPTY_BOARD_EXPECTS_BLACK_TO_MOVE");
  }

  if (side === 1 && blackCount !== whiteCount) {
    throw new Error(
      "TURN_COUNT_MISMATCH_BLACK_TO_MOVE black=" +
      blackCount + " white=" + whiteCount
    );
  }

  if (side === 2 && blackCount !== whiteCount + 1) {
    throw new Error(
      "TURN_COUNT_MISMATCH_WHITE_TO_MOVE black=" +
      blackCount + " white=" + whiteCount
    );
  }

  // If the caller provides the actual chronological game history,
  // validate it and preserve it for Rapfi's BOARD reconstruction.
  if (moves !== undefined && moves !== null) {
    if (!Array.isArray(moves) || moves.length !== boardStones.length) {
      throw new Error(
        "INVALID_HISTORY_LENGTH expected=" + boardStones.length
      );
    }

    const seen = new Uint8Array(225);
    const ordered = [];

    for (let i = 0; i < moves.length; i++) {
      const item = moves[i];

      if (!item || typeof item !== "object") {
        throw new Error("INVALID_HISTORY_ENTRY index=" + i);
      }

      const x = Number(Array.isArray(item) ? item[0] : item.x);
      const y = Number(Array.isArray(item) ? item[1] : item.y);
      const rawColor = Array.isArray(item) ? item[2] : item.color;
      const colorText = String(rawColor).toLowerCase();

      const color =
        colorText === "b" ||
        colorText === "black" ||
        colorText === "1"
          ? 1
          : colorText === "w" ||
            colorText === "white" ||
            colorText === "2"
              ? 2
              : 0;

      if (
        !Number.isInteger(x) ||
        !Number.isInteger(y) ||
        x < 0 || x >= 15 ||
        y < 0 || y >= 15
      ) {
        throw new Error("INVALID_HISTORY_COORD index=" + i);
      }

      if (color !== (i % 2 === 0 ? 1 : 2)) {
        throw new Error("INVALID_HISTORY_TURN index=" + i);
      }

      const cell = y * 15 + x;
      const expected = color === 1 ? "b" : "w";

      if (seen[cell] || board[cell] !== expected) {
        throw new Error("INVALID_HISTORY_BOARD_MISMATCH index=" + i);
      }

      seen[cell] = 1;

      ordered.push({
        x,
        y,
        field: color === side ? 1 : 2
      });
    }

    return {
      stones: ordered,
      historyMode: "provided"
    };
  }

  // Legacy compatibility: if no history is supplied, reconstruct a
  // deterministic alternating sequence from the visible board.
  const selfStones = [];
  const opponentStones = [];

  for (const stone of boardStones) {
    const field = stone.color === side ? 1 : 2;
    const item = {
      x: stone.x,
      y: stone.y,
      field
    };

    if (field === 1) selfStones.push(item);
    else opponentStones.push(item);
  }

  if (boardStones.length === 0) {
    return {
      stones: [],
      historyMode: "canonical"
    };
  }

  const sortXY = (a, b) => (a.x - b.x) || (a.y - b.y);

  selfStones.sort(sortXY);
  opponentStones.sort(sortXY);

  const firstField = side === 1 ? 1 : 2;

  let selfIndex = 0;
  let opponentIndex = 0;
  let turn = firstField;

  const ordered = [];

  while (
    selfIndex < selfStones.length ||
    opponentIndex < opponentStones.length
  ) {
    if (turn === 1) {
      if (selfIndex >= selfStones.length) {
        throw new Error("INVALID_BOARD_TURN_SEQUENCE_SELF");
      }

      ordered.push(selfStones[selfIndex++]);
      turn = 2;
    } else {
      if (opponentIndex >= opponentStones.length) {
        throw new Error("INVALID_BOARD_TURN_SEQUENCE_OPPONENT");
      }

      ordered.push(opponentStones[opponentIndex++]);
      turn = 1;
    }
  }

  return {
    stones: ordered,
    historyMode: "canonical"
  };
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
  return lines.join("\n");
}

function resolveRule(ruleValue) {
  const rule = String(
    ruleValue === undefined || ruleValue === null
      ? "freestyle"
      : ruleValue
  ).toLowerCase();

  if (
    rule === "freestyle" ||
    rule === "gomoku" ||
    rule === "0"
  ) return 0;

  if (rule === "standard" || rule === "1") return 1;

  if (
    rule === "korean" ||
    rule === "renju" ||
    rule === "4"
  ) return 4;

  throw new Error("INVALID_RULE " + rule);
}

function buildProfile(stoneCount, force, thinkMs) {
  const baseTier =
    stoneCount <= 6
      ? "opening"
      : stoneCount <= 24
        ? "middlegame"
        : "complex";

  return (force ? "forced-" : "") +
    baseTier + "-" + thinkMs + "ms";
}

function makeCacheKey(board, side, rule, thinkMs, stones) {
  const historySignature = stones
    .map(s => `${s.x},${s.y},${s.field}`)
    .join(";");

  return crypto
    .createHash("sha256")
    .update([
      ENGINE_VERSION,
      rule,
      side,
      thinkMs,
      MAX_DEPTH,
      ENGINE_MEMORY_BYTES,
      CANDIDATE_FACTOR,
      board,
      historySignature
    ].join("|"))
    .digest("hex");
}

function parseRequestId(value) {
  const candidate = String(
    value === undefined || value === null ? "" : value
  );

  if (/^[A-Za-z0-9._:-]{1,80}$/.test(candidate)) {
    return candidate;
  }

  return crypto.randomUUID();
}

// ---------------------------------------------------------------------------
// Rapfi worker runtime.
//
// Rapfi's Emscripten sendCommand() is synchronous. The parent thread cannot
// interrupt a search running on the same thread. This worker can be terminated
// independently by the request thread's watchdog.
// ---------------------------------------------------------------------------

async function startRapfiWorkerRuntime() {
  let engine = null;
  let engineFactory = null;
  let initPromise = null;
  let assetsPromise = null;
  let dataArrayBuffer = null;
  let activeWorkerJob = null;
  let lastRule = null;
  let initialized = false;

  function appendLog(target, value, max) {
    target.push(String(value).slice(0, 400));
    if (target.length > max) target.shift();
  }

  function sendWorkerError(job, error, fatal) {
    if (!job || job.done) return;

    job.done = true;

    if (activeWorkerJob === job) {
      activeWorkerJob = null;
    }

    parentPort.postMessage({
      type: "job-error",
      jobId: job.jobId,
      fatal: Boolean(fatal),
      error: String(
        error && error.message ? error.message : error
      ).slice(0, 900),
      stdout: job.stdout.slice(-8),
      stderr: job.stderr.slice(-8)
    });
  }

  function validateOptionalHash(label, buffer) {
    const envName = "RAPFI_" + label + "_SHA256";
    const expected = String(process.env[envName] || "")
      .trim()
      .toLowerCase();

    if (!expected) return;

    if (!/^[a-f0-9]{64}$/.test(expected)) {
      throw new Error("INVALID_" + envName);
    }

    const actual = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex");

    const actualBuffer = Buffer.from(actual, "hex");
    const expectedBuffer = Buffer.from(expected, "hex");

    if (!crypto.timingSafeEqual(actualBuffer, expectedBuffer)) {
      throw new Error("ASSET_HASH_MISMATCH " + label);
    }
  }

  async function download(url, expectedLabel) {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(ASSET_DOWNLOAD_TIMEOUT_MS),
      headers: {
        "User-Agent": "OmokApex-Rapfi-Function/1.0"
      }
    });

    if (!response.ok) {
      throw new Error(
        "ASSET_DOWNLOAD_FAILED " +
        expectedLabel + " " +
        response.status
      );
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (buffer.length === 0) {
      throw new Error("ASSET_EMPTY " + expectedLabel);
    }

    if (
      expectedLabel === "DATA" &&
      buffer.length !== DATA_SIZE
    ) {
      throw new Error(
        "NNUE_SIZE_MISMATCH expected=" +
        DATA_SIZE + " actual=" + buffer.length
      );
    }

    if (
      expectedLabel === "JS" &&
      buffer.length > 10 * 1024 * 1024
    ) {
      throw new Error("ASSET_TOO_LARGE JS");
    }

    if (
      expectedLabel === "WASM" &&
      buffer.length > 64 * 1024 * 1024
    ) {
      throw new Error("ASSET_TOO_LARGE WASM");
    }

    validateOptionalHash(expectedLabel, buffer);
    return buffer;
  }

  function atomicWrite(filePath, buffer) {
    const tempPath = filePath + "." + process.pid + ".tmp";

    try {
      fs.writeFileSync(tempPath, buffer);
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch (_) {}

      throw error;
    }
  }

  function sha256File(filePath) {
    return crypto
      .createHash("sha256")
      .update(fs.readFileSync(filePath))
      .digest("hex");
  }

  function cachedAssetsAreConsistent() {
    try {
      const manifest = JSON.parse(
        fs.readFileSync(ASSET_MANIFEST_PATH, "utf8")
      );

      return Boolean(
        manifest &&
        manifest.js === sha256File(JS_PATH) &&
        manifest.wasm === sha256File(WASM_PATH) &&
        manifest.data === sha256File(DATA_PATH)
      );
    } catch (_) {
      return false;
    }
  }

  async function ensureAssets() {
    if (dataArrayBuffer && engineFactory) return;
    if (assetsPromise) return assetsPromise;

    assetsPromise = (async () => {
      fs.mkdirSync(CACHE_DIR, { recursive: true });

      const filesValid =
        fs.existsSync(JS_PATH) &&
        fs.statSync(JS_PATH).size > 0 &&
        fs.statSync(JS_PATH).size <= 10 * 1024 * 1024 &&
        fs.existsSync(WASM_PATH) &&
        fs.statSync(WASM_PATH).size > 0 &&
        fs.statSync(WASM_PATH).size <= 64 * 1024 * 1024 &&
        fs.existsSync(DATA_PATH) &&
        fs.statSync(DATA_PATH).size === DATA_SIZE &&
        cachedAssetsAreConsistent();

      if (!filesValid) {
        const [js, wasm, data] = await Promise.all([
          download(JS_URL, "JS"),
          download(WASM_URL, "WASM"),
          download(DATA_URL, "DATA")
        ]);

        atomicWrite(JS_PATH, js);
        atomicWrite(WASM_PATH, wasm);
        atomicWrite(DATA_PATH, data);

        const manifest = {
          js: crypto.createHash("sha256").update(js).digest("hex"),
          wasm: crypto.createHash("sha256").update(wasm).digest("hex"),
          data: crypto.createHash("sha256").update(data).digest("hex")
        };

        atomicWrite(
          ASSET_MANIFEST_PATH,
          Buffer.from(JSON.stringify(manifest), "utf8")
        );
      } else {
        validateOptionalHash("JS", fs.readFileSync(JS_PATH));
        validateOptionalHash("WASM", fs.readFileSync(WASM_PATH));
        validateOptionalHash("DATA", fs.readFileSync(DATA_PATH));
      }

      const jsSource = fs.readFileSync(JS_PATH, "utf8");
      const wasmStat = fs.statSync(WASM_PATH);
      const dataBuffer = fs.readFileSync(DATA_PATH);

      if (
        !jsSource ||
        !wasmStat.size ||
        dataBuffer.length !== DATA_SIZE
      ) {
        throw new Error("RAPFI_ASSET_CACHE_INVALID");
      }

      dataArrayBuffer = dataBuffer.buffer.slice(
        dataBuffer.byteOffset,
        dataBuffer.byteOffset + dataBuffer.byteLength
      );

      // Emscripten-generated loader.
      engineFactory = new Function(
        "require",
        "__dirname",
        jsSource + "\nreturn Rapfi;"
      )(require, CACHE_DIR);

      if (typeof engineFactory !== "function") {
        throw new Error("RAPFI_FACTORY_NOT_FOUND");
      }
    })();

    try {
      await assetsPromise;
    } catch (error) {
      assetsPromise = null;
      dataArrayBuffer = null;
      engineFactory = null;
      throw error;
    }
  }

  async function initialize() {
    if (engine) return engine;
    if (initPromise) return initPromise;

    initPromise = (async () => {
      await ensureAssets();

      const moduleInstance = await engineFactory({
        locateFile(file) {
          if (file.endsWith(".wasm")) return WASM_PATH;
          return path.join(CACHE_DIR, file);
        },

        getPreloadedPackage(name, size) {
          if (size && size !== DATA_SIZE) {
            throw new Error(
              "NNUE_PRELOAD_SIZE_MISMATCH expected=" +
              DATA_SIZE + " requested=" + size
            );
          }

          return dataArrayBuffer.slice(0);
        },

        noExitRuntime: true,

        onReceiveStdout(line) {
          const value = String(line).trim();
          if (!value) return;

          const job = activeWorkerJob;
          if (!job || job.done || job.result) return;

          appendLog(job.stdout, value, 24);

          const match = value.match(/^(\d+)\s*,\s*(\d+)$/);
          if (!match) return;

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

          if (job.board[y * 15 + x] !== ".") {
            sendWorkerError(
              job,
              new Error(
                "ENGINE_RETURNED_OCCUPIED x=" +
                x + " y=" + y
              ),
              true
            );

            return;
          }

          // Send the result only after sendCommand() returns.
          // This keeps the parent lock aligned with worker availability.
          job.result = { x, y };
        },

        onReceiveStderr(line) {
          const value = String(line).trim();
          if (!value) return;

          if (activeWorkerJob) {
            appendLog(activeWorkerJob.stderr, value, 16);
          }

          parentPort.postMessage({
            type: "log",
            level: "error",
            message: value.slice(0, 500)
          });
        },

        print(line) {
          parentPort.postMessage({
            type: "log",
            level: "info",
            message: String(line).slice(0, 500)
          });
        },

        printErr(line) {
          parentPort.postMessage({
            type: "log",
            level: "error",
            message: String(line).slice(0, 500)
          });
        },

        onExit(code) {
          engine = null;
          lastRule = null;

          if (activeWorkerJob) {
            sendWorkerError(
              activeWorkerJob,
              new Error("RAPFI_EXIT code=" + code),
              true
            );
          }
        },

        onAbort(reason) {
          engine = null;
          lastRule = null;

          if (activeWorkerJob) {
            sendWorkerError(
              activeWorkerJob,
              new Error("RAPFI_ABORT " + String(reason)),
              true
            );
          }
        }
      });

      engine = moduleInstance;

      engine.sendCommand("START 15");
      engine.sendCommand("INFO max_depth " + MAX_DEPTH);
      engine.sendCommand("INFO max_memory " + ENGINE_MEMORY_BYTES);
      engine.sendCommand("INFO caution_factor " + CANDIDATE_FACTOR);
      engine.sendCommand("INFO show_detail 0");
      engine.sendCommand("INFO pondering 0");
      engine.sendCommand("INFO rule 0");

      lastRule = 0;
      return engine;
    })();

    try {
      return await initPromise;
    } catch (error) {
      engine = null;
      lastRule = null;
      throw error;
    } finally {
      initPromise = null;
    }
  }

  async function handleAnalyze(message) {
    if (activeWorkerJob) {
      parentPort.postMessage({
        type: "job-error",
        jobId: message.jobId,
        fatal: false,
        error: "WORKER_ENGINE_BUSY"
      });

      return;
    }

    const job = {
      jobId: message.jobId,
      requestId: message.requestId,
      board: message.board,
      side: message.side,
      ruleNumber: message.ruleNumber,
      stones: message.stones,
      stoneCount: message.stones.length,
      thinkMs: message.thinkMs,
      profile: message.profile,
      historyMode: message.historyMode,
      historyWarning: message.historyWarning,
      startedAt: 0,
      stdout: [],
      stderr: [],
      done: false,
      result: null
    };

    activeWorkerJob = job;

    try {
      const rapfi = await initialize();

      if (activeWorkerJob !== job || job.done) return;

      if (lastRule !== job.ruleNumber) {
        rapfi.sendCommand("INFO rule " + job.ruleNumber);
        lastRule = job.ruleNumber;
      }

      rapfi.sendCommand("INFO timeout_turn " + job.thinkMs);

      job.startedAt = Date.now();

      parentPort.postMessage({
        type: "started",
        jobId: job.jobId
      });

      // Synchronous search. Parent watchdog can terminate this worker.
      rapfi.sendCommand(makeBoardCommand(job.stones));

      if (job.result && !job.done) {
        job.done = true;

        if (activeWorkerJob === job) {
          activeWorkerJob = null;
        }

        const { x, y } = job.result;

        parentPort.postMessage({
          type: "result",
          jobId: job.jobId,
          requestId: job.requestId,
          ok: true,
          coord: String.fromCharCode(65 + x) + (y + 1),
          x,
          y,
          elapsedMs: Date.now() - job.startedAt,
          thinkingMs: job.thinkMs,
          stones: job.stoneCount,
          profile: job.profile,
          historyMode: job.historyMode,
          historyWarning: job.historyWarning,
          cacheHit: false
        });
      } else if (!job.done) {
        sendWorkerError(
          job,
          new Error(
            "ENGINE_NO_COORDINATE stdout=" +
            job.stdout.slice(-8).join(" | ") +
            " stderr=" +
            job.stderr.slice(-8).join(" | ")
          ),
          true
        );

        engine = null;
        lastRule = null;
      }
    } catch (error) {
      if (!job.done) {
        sendWorkerError(
          job,
          new Error(
            "RAPFI_COMMAND_FAILED " +
            String(error && error.message ? error.message : error) +
            " stdout=" +
            job.stdout.slice(-8).join(" | ") +
            " stderr=" +
            job.stderr.slice(-8).join(" | ")
          ),
          true
        );
      }

      engine = null;
      lastRule = null;
    }
  }

  parentPort.on("message", message => {
    if (!message || typeof message !== "object") return;

    if (message.type === "init" && !initialized) {
      initialized = true;

      initialize()
        .then(() => {
          parentPort.postMessage({ type: "ready" });
        })
        .catch(error => {
          parentPort.postMessage({
            type: "init-error",
            error: String(
              error && error.message ? error.message : error
            ).slice(0, 900)
          });
        });
    } else if (message.type === "analyze") {
      void handleAnalyze(message);
    }
  });
}

// ---------------------------------------------------------------------------
// Main Netlify Function thread.
// ---------------------------------------------------------------------------

if (!isMainThread && workerData && workerData.omokRapfiWorker === true) {
  void startRapfiWorkerRuntime();
} else {
  const resultCache = new Map();

  let engineWorker = null;
  let workerReadyPromise = null;
  let activeJob = null;
  let nextJobId = 1;

  const API_KEY = String(process.env.OMOK_API_KEY || "");

  const ALLOWED_ORIGINS = String(
    process.env.OMOK_ALLOWED_ORIGINS || ""
  )
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);

  function cacheGet(key) {
    const entry = resultCache.get(key);
    if (!entry) return null;

    if (entry.expiresAt <= Date.now()) {
      resultCache.delete(key);
      return null;
    }

    resultCache.delete(key);
    resultCache.set(key, entry);

    return entry.result;
  }

  function cacheSet(key, result) {
    resultCache.delete(key);

    resultCache.set(key, {
      result,
      expiresAt: Date.now() + CACHE_TTL_MS
    });

    while (resultCache.size > CACHE_MAX_ENTRIES) {
      resultCache.delete(
        resultCache.keys().next().value
      );
    }
  }

  function buildCorsHeaders(event) {
    const origin = event && event.headers
      ? (event.headers.origin || event.headers.Origin || "")
      : "";

    const headers = {
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-API-Key",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
      "Cache-Control": "no-store"
    };

    if (ALLOWED_ORIGINS.length === 0) {
      headers["Access-Control-Allow-Origin"] = "*";
    } else if (origin && ALLOWED_ORIGINS.includes(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
    }

    return {
      headers,
      origin,
      originAllowed:
        !origin ||
        ALLOWED_ORIGINS.length === 0 ||
        ALLOWED_ORIGINS.includes(origin)
    };
  }

  function isAuthorized(event) {
    if (!API_KEY) return true;

    const headers = event && event.headers
      ? event.headers
      : {};

    const supplied = String(
      headers["x-api-key"] ||
      headers["X-API-Key"] ||
      ""
    );

    const expectedBuffer = Buffer.from(API_KEY);
    const suppliedBuffer = Buffer.from(supplied);

    return (
      suppliedBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(
        suppliedBuffer,
        expectedBuffer
      )
    );
  }

  function response(statusCode, headers, payload) {
    return {
      statusCode,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        ...headers
      },
      body: payload === null ? "" : JSON.stringify(payload)
    };
  }

  function resetEngineWorker(worker) {
    const target = worker || engineWorker;
    if (!target) return;

    if (engineWorker === target) {
      engineWorker = null;
      workerReadyPromise = null;
    }

    try {
      const termination = target.terminate();

      if (
        termination &&
        typeof termination.catch === "function"
      ) {
        termination.catch(() => {});
      }
    } catch (_) {}
  }

  function releaseWorker(worker) {
    if (worker && worker === engineWorker) {
      try {
        worker.unref();
      } catch (_) {}
    }
  }

  function clearJobTimers(job) {
    if (job.totalTimer) clearTimeout(job.totalTimer);
    if (job.searchTimer) clearTimeout(job.searchTimer);

    job.totalTimer = null;
    job.searchTimer = null;
  }

  function finishSuccess(job, result) {
    if (!job || job.done) return;

    job.done = true;
    clearJobTimers(job);

    if (activeJob === job) {
      activeJob = null;
    }

    const cacheable = {
      ok: true,
      coord: result.coord,
      x: result.x,
      y: result.y,
      elapsedMs: result.elapsedMs,
      thinkingMs: result.thinkingMs,
      stones: result.stones,
      profile: result.profile,
      historyMode: result.historyMode,
      historyWarning: result.historyWarning || null,
      engineVersion: ENGINE_VERSION,
      candidateFactor: CANDIDATE_FACTOR
    };

    cacheSet(job.cacheKey, cacheable);

    job.resolve({
      ...cacheable,
      requestId: job.requestId,
      cacheHit: false
    });

    for (const waiter of job.waiters.splice(0)) {
      waiter.resolve({
        ...cacheable,
        requestId: waiter.requestId,
        cacheHit: false,
        shared: true
      });
    }

    releaseWorker(job.worker);
  }

  function finishError(job, error) {
    if (!job || job.done) return;

    job.done = true;
    clearJobTimers(job);

    if (activeJob === job) {
      activeJob = null;
    }

    job.reject(error);

    for (const waiter of job.waiters.splice(0)) {
      waiter.reject(error);
    }

    releaseWorker(job.worker);
  }

  function timeoutJob(job, message) {
    if (!job || job.done) return;

    const worker = job.worker || engineWorker;

    finishError(job, new Error(message));

    // A terminated worker cannot leave a blocked WASM search behind.
    resetEngineWorker(worker);
  }

  function ensureEngineWorker() {
    if (engineWorker && workerReadyPromise) {
      return workerReadyPromise.then(() => engineWorker);
    }

    const worker = new Worker(__filename, {
      workerData: {
        omokRapfiWorker: true
      }
    });

    engineWorker = worker;
    worker.ref();

    let resolveReady;
    let rejectReady;
    let readySettled = false;

    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    workerReadyPromise = readyPromise;

    worker.on("message", message => {
      if (!message || typeof message !== "object") return;

      if (message.type === "ready") {
        if (!readySettled) {
          readySettled = true;
          resolveReady();
        }

        return;
      }

      if (message.type === "init-error") {
        const error = new Error(
          "RAPFI_INIT_FAILED " +
          String(message.error || "unknown")
        );

        if (!readySettled) {
          readySettled = true;
          rejectReady(error);
        }

        resetEngineWorker(worker);
        return;
      }

      if (message.type === "log") {
        const line = String(message.message || "").slice(0, 500);

        if (message.level === "error") {
          console.error("Rapfi:", line);
        } else {
          console.log("Rapfi:", line);
        }

        return;
      }

      const job = activeJob;

      if (
        !job ||
        job.done ||
        message.jobId !== job.jobId
      ) {
        return;
      }

      job.worker = worker;

      if (message.type === "started") {
        if (!job.searchTimer) {
          job.searchTimer = setTimeout(() => {
            timeoutJob(
              job,
              "RAPFI_TIMEOUT profile=" +
              job.profile +
              " watchdog=" +
              SEARCH_WATCHDOG_MS +
              "ms"
            );
          }, SEARCH_WATCHDOG_MS);
        }

        return;
      }

      if (message.type === "result") {
        finishSuccess(job, message);
        return;
      }

      if (message.type === "job-error") {
        const details = [
          String(message.error || "RAPFI_WORKER_ERROR"),
          message.stdout && message.stdout.length
            ? "stdout=" + message.stdout.join(" | ")
            : "",
          message.stderr && message.stderr.length
            ? "stderr=" + message.stderr.join(" | ")
            : ""
        ]
          .filter(Boolean)
          .join(" ");

        finishError(job, new Error(details));

        if (message.fatal) {
          resetEngineWorker(worker);
        }
      }
    });

    worker.on("error", error => {
      const wrapped = new Error(
        "RAPFI_WORKER_CRASH " +
        String(error && error.message ? error.message : error)
      );

      if (!readySettled) {
        readySettled = true;
        rejectReady(wrapped);
      }

      if (
        activeJob &&
        activeJob.worker === worker
      ) {
        finishError(activeJob, wrapped);
      }

      resetEngineWorker(worker);
    });

    worker.on("exit", code => {
      if (engineWorker === worker) {
        engineWorker = null;
        workerReadyPromise = null;
      }

      if (!readySettled) {
        readySettled = true;

        rejectReady(
          new Error(
            "RAPFI_WORKER_EXIT_BEFORE_READY code=" + code
          )
        );
      }

      if (
        activeJob &&
        activeJob.worker === worker &&
        !activeJob.done
      ) {
        finishError(
          activeJob,
          new Error("RAPFI_WORKER_EXIT code=" + code)
        );
      }
    });

    worker.postMessage({ type: "init" });

    return readyPromise.then(() => worker);
  }

  async function analyze(job) {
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

    const ruleNumber = resolveRule(job.rule);
    const position = makeStoneList(
      job.board,
      side,
      job.moves
    );

    const stones = position.stones;
    const stoneCount = stones.length;
    const historyMode = position.historyMode;

    const historyWarning =
      ruleNumber === 4 &&
      historyMode === "canonical"
        ? "RENJU_HISTORY_NOT_SUPPLIED: canonical ordering is not a substitute for the actual move sequence"
        : null;

    const force = job.force === true;
    const thinkMs = chooseThinkTime(stoneCount, force);
    const profile = buildProfile(
      stoneCount,
      force,
      thinkMs
    );

    const requestId = parseRequestId(job.requestId);

    const cacheKey = makeCacheKey(
      job.board,
      side,
      ruleNumber,
      thinkMs,
      stones
    );

    if (!force) {
      const cached = cacheGet(cacheKey);

      if (cached) {
        return {
          ...cached,
          requestId,
          cacheHit: true,
          cached: true,
          elapsedMs: 0
        };
      }
    }

    if (activeJob) {
      if (activeJob.cacheKey !== cacheKey) {
        throw new Error("ENGINE_BUSY");
      }

      return await new Promise((resolve, reject) => {
        activeJob.waiters.push({
          requestId,
          resolve,
          reject
        });
      });
    }

    return await new Promise((resolve, reject) => {
      const current = {
        jobId: nextJobId++,
        requestId,
        cacheKey,
        board: job.board,
        side,
        ruleNumber,
        stones,
        stoneCount,
        historyMode,
        historyWarning,
        thinkMs,
        profile,
        force,
        worker: null,
        startedAt: Date.now(),
        waiters: [],
        done: false,
        totalTimer: null,
        searchTimer: null,
        resolve,
        reject
      };

      activeJob = current;

      current.totalTimer = setTimeout(() => {
        timeoutJob(
          current,
          "RAPFI_REQUEST_TIMEOUT total=" +
          TOTAL_REQUEST_TIMEOUT_MS + "ms"
        );
      }, TOTAL_REQUEST_TIMEOUT_MS);

      (async () => {
        try {
          const worker = await ensureEngineWorker();

          if (
            current.done ||
            activeJob !== current
          ) {
            return;
          }

          current.worker = worker;
          worker.ref();

          worker.postMessage({
            type: "analyze",
            jobId: current.jobId,
            requestId: current.requestId,
            board: current.board,
            side: current.side,
            ruleNumber: current.ruleNumber,
            stones: current.stones,
            historyMode: current.historyMode,
            historyWarning: current.historyWarning,
            thinkMs: current.thinkMs,
            profile: current.profile
          });
        } catch (error) {
          if (!current.done) {
            finishError(
              current,
              new Error(
                "RAPFI_WORKER_START_FAILED " +
                String(
                  error && error.message
                    ? error.message
                    : error
                )
              )
            );
          }

          resetEngineWorker(
            current.worker || engineWorker
          );
        }
      })();
    });
  }

  exports.handler = async event => {
    const cors = buildCorsHeaders(event || {});
    const headers = cors.headers;

    if (!cors.originAllowed) {
      return response(
        403,
        headers,
        {
          ok: false,
          error: "ORIGIN_NOT_ALLOWED"
        }
      );
    }

    if (event && event.httpMethod === "OPTIONS") {
      return {
        statusCode: 204,
        headers,
        body: ""
      };
    }

    if (!event || event.httpMethod !== "POST") {
      return response(
        405,
        headers,
        {
          ok: false,
          error: "POST_ONLY"
        }
      );
    }

    if (!isAuthorized(event)) {
      return response(
        401,
        headers,
        {
          ok: false,
          error: "UNAUTHORIZED"
        }
      );
    }

    const contentType = String(
      (
        event.headers &&
        (
          event.headers["content-type"] ||
          event.headers["Content-Type"]
        )
      ) || ""
    );

    if (
      contentType &&
      !contentType.toLowerCase().includes("application/json")
    ) {
      return response(
        415,
        headers,
        {
          ok: false,
          error: "JSON_REQUIRED"
        }
      );
    }

    let rawBody = event.body || "";

    if (event.isBase64Encoded) {
      try {
        rawBody = Buffer
          .from(rawBody, "base64")
          .toString("utf8");
      } catch (_) {
        return response(
          400,
          headers,
          {
            ok: false,
            error: "INVALID_BODY_ENCODING"
          }
        );
      }
    }

    if (Buffer.byteLength(rawBody, "utf8") > 16 * 1024) {
      return response(
        413,
        headers,
        {
          ok: false,
          error: "BODY_TOO_LARGE"
        }
      );
    }

    let job;

    try {
      job = JSON.parse(rawBody || "{}");

      if (
        !job ||
        typeof job !== "object" ||
        Array.isArray(job)
      ) {
        throw new Error("BODY_MUST_BE_OBJECT");
      }
    } catch (error) {
      return response(
        400,
        headers,
        {
          ok: false,
          error:
            "INVALID_JSON " +
            String(
              error && error.message
                ? error.message
                : error
            ).slice(0, 200)
        }
      );
    }

    try {
      const result = await analyze(job);

      return response(
        200,
        headers,
        result
      );
    } catch (error) {
      const message = String(
        error && error.message
          ? error.message
          : error
      ).slice(0, 900);

      console.error("Rapfi request failed:", message);

      const invalidRequest =
        message.startsWith("INVALID_") ||
        message.startsWith("TURN_COUNT_MISMATCH") ||
        message.startsWith("EMPTY_BOARD_") ||
        message.startsWith("INVALID_BOARD_TURN_SEQUENCE") ||
        message.startsWith("INVALID_HISTORY");

      const busy = message === "ENGINE_BUSY";

      const timeout =
        message.startsWith("RAPFI_TIMEOUT") ||
        message.startsWith("RAPFI_REQUEST_TIMEOUT");

      const statusCode =
        invalidRequest ? 400 :
        busy ? 429 :
        timeout ? 504 :
        500;

      const responseHeaders = busy
        ? { ...headers, "Retry-After": "1" }
        : headers;

      return response(
        statusCode,
        responseHeaders,
        {
          ok: false,
          error: message,
          requestId: parseRequestId(job.requestId)
        }
      );
    }
  };
}
