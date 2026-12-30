const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/*
 * OMOK APEX Rapfi server — optimized for Netlify Functions.
 *
 * This build of Rapfi is single-threaded WASM + SIMD128. THREAD_NUM > 1
 * cannot add CPU parallelism because the WASM was compiled with
 * NO_MULTI_THREADING=ON.
 *
 * Optimizations:
 * - retain engine + NNUE in warm function instances;
 * - issue START 15 only once, preserving the transposition table between
 *   BOARD searches in the same warm instance;
 * - cache successful position results in a small in-memory LRU;
 * - download assets once per warm instance and keep a /tmp copy;
 * - use deterministic coordinate ordering with the requested side-to-move
 *   anchored correctly for Rapfi's BOARD reconstruction;
 * - use a larger hash-memory limit and adaptive search times.
 */

const BASE = "https://ddddwdqdq.github.io/-omok-apex-bridge";

const DATA_SIZE = 40382079;
const DATA_URL = BASE + "/rapfi-single-simd128.data";
const WASM_URL = BASE + "/rapfi-single-simd128.wasm";
const JS_URL = BASE + "/rapfi-single-simd128.js";

const CACHE_DIR = "/tmp/omok-apex-rapfi";
const JS_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.js");
const WASM_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.wasm");
const DATA_PATH = path.join(CACHE_DIR, "rapfi-single-simd128.data");

// Netlify Functions default: 1 GB memory and 60-second synchronous limit.
// 512 MiB is the engine's total MAX_MEMORY budget, not the whole Lambda RAM.
const ENGINE_MEMORY_BYTES = 512 * 1024 * 1024;
const MAX_DEPTH = 255;
const CANDIDATE_FACTOR = 2; // SQUARE3 candidate range
const JOB_TIMEOUT_MS = 45000;

// Spend less time on forced book-like opening positions and progressively
// more on middlegame/tactical positions. The Netlify hard ceiling is 60s.
function chooseThinkTime(stoneCount, force) {
  if (force) {
    if (stoneCount <= 6) return 18000;
    if (stoneCount <= 24) return 28000;
    return 30000;
  }
  if (stoneCount <= 6) return 15000;
  if (stoneCount <= 24) return 25000;
  return 30000;
}

const CACHE_TTL_MS = 240000;
const CACHE_MAX_ENTRIES = 128;
const ENGINE_VERSION = "rapfi-wasm-v0.1.0-optimized-4";

let engine = null;
let engineFactory = null;
let initPromise = null;
let assetsPromise = null;
let dataArrayBuffer = null;
let activeJob = null;
let lastRule = null;

const resultCache = new Map();

function cacheGet(key) {
  const entry = resultCache.get(key);
  if (!entry) return null;

  if (entry.expiresAt <= Date.now()) {
    resultCache.delete(key);
    return null;
  }

  // LRU: promote to newest.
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
    const oldestKey = resultCache.keys().next().value;
    resultCache.delete(oldestKey);
  }
}

function makeCacheKey(board, side, rule, thinkMs) {
  return crypto
    .createHash("sha256")
    .update(
      ENGINE_VERSION + "|" +
      rule + "|" +
      side + "|" +
      thinkMs + "|" +
      MAX_DEPTH + "|" +
      ENGINE_MEMORY_BYTES + "|" +
      CANDIDATE_FACTOR + "|" +
      board
    )
    .digest("hex");
}

async function download(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(25000)
  });

  if (!response.ok) {
    throw new Error(
      "ASSET_DOWNLOAD_FAILED " + response.status
    );
  }

  return Buffer.from(await response.arrayBuffer());
}

async function ensureAssets() {
  if (dataArrayBuffer && engineFactory) return;
  if (assetsPromise) return assetsPromise;

  assetsPromise = (async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });

    const cachedFilesExist =
      fs.existsSync(JS_PATH) &&
      fs.existsSync(WASM_PATH) &&
      fs.existsSync(DATA_PATH) &&
      fs.statSync(DATA_PATH).size === DATA_SIZE;

    if (!cachedFilesExist) {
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
      fs.writeFileSync(DATA_PATH, data);
    }

    const dataBuffer = fs.readFileSync(DATA_PATH);

    if (dataBuffer.length !== DATA_SIZE) {
      throw new Error("NNUE_CACHE_CORRUPT");
    }

    // The Emscripten preloader consumes an ArrayBuffer. Retain one copy
    // for the lifetime of this warm instance instead of cloning 40 MB
    // every time the engine is initialized.
    dataArrayBuffer = dataBuffer.buffer.slice(
      dataBuffer.byteOffset,
      dataBuffer.byteOffset + dataBuffer.byteLength
    );

    if (!engineFactory) {
      const source = fs.readFileSync(JS_PATH, "utf8");

      engineFactory = new Function(
        "require",
        "__dirname",
        source + "\nreturn Rapfi;"
      )(require, CACHE_DIR);
    }
  })();

  try {
    await assetsPromise;
  } catch (error) {
    assetsPromise = null;
    dataArrayBuffer = null;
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
        // Give Emscripten its own view so an aborted runtime cannot detach
        // or mutate the warm instance's retained 40 MB source buffer.
        return dataArrayBuffer.slice(0);
      },

      noExitRuntime: true,

      onReceiveStdout(line) {
        const value = String(line).trim();
        if (!value) return;

        const job = activeJob;
        if (job) {
          job.stdout.push(value);
          if (job.stdout.length > 24) job.stdout.shift();
        }

        // Rapfi's Gomocup move output is "x,y" (zero-based).
        const match = value.match(/^(\d+)\s*,\s*(\d+)$/);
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

        const cellIndex = y * 15 + x;
        if (job.board[cellIndex] !== ".") {
          job.reject(
            new Error("ENGINE_RETURNED_OCCUPIED x=" + x + " y=" + y)
          );
          return;
        }

        job.resolve({
          ok: true,
          requestId: job.requestId,
          coord: String.fromCharCode(65 + x) + (y + 1),
          x,
          y,
          elapsedMs: Date.now() - job.startedAt,
          thinkingMs: job.thinkMs,
          stones: job.stoneCount,
          profile: job.profile,
          cacheHit: false
        });
      },

      onReceiveStderr(line) {
        const value = String(line).trim();
        if (!value) return;

        if (activeJob) {
          activeJob.stderr.push(value);
          if (activeJob.stderr.length > 16) {
            activeJob.stderr.shift();
          }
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
        console.error("Rapfi exited:", code);

        if (activeJob && !activeJob.done) {
          const job = activeJob;
          activeJob = null;
          clearTimeout(job.timer);
          job.reject(new Error("RAPFI_EXIT code=" + code));
        }

        // An exited Emscripten runtime cannot be reused.
        engine = null;
        lastRule = null;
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
        lastRule = null;
      }
    });

    engine = moduleInstance;

    // START resets the board and clears the search table. Do it only once
    // per engine instance; BOARD later reconstructs positions without
    // explicitly clearing the transposition table.
    engine.sendCommand("START 15");

    // The current WebAssembly target is single-threaded SIMD128.
    // Extra THREAD_NUM values cannot create more worker threads.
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

/*
 * Build a deterministic BOARD sequence.
 *
 * Rapfi's current BOARD parser infers its physical self color from the first
 * field. We reconstruct a legal alternating sequence relative to the requested
 * side, sort each color's coordinates by X then Y, and finish with the opponent
 * field so the requested side is to move after the final stone.
 */
function makeCanonicalStoneList(board, side) {
  const selfStones = [];
  const opponentStones = [];

  for (let y = 0; y < 15; y++) {
    for (let x = 0; x < 15; x++) {
      const ch = board[y * 15 + x];
      if (ch === ".") continue;

      const color = ch === "b" ? 1 : 2;
      const field = color === side ? 1 : 2;
      const stone = { x, y, field };

      if (field === 1) selfStones.push(stone);
      else opponentStones.push(stone);
    }
  }

  const selfCount = selfStones.length;
  const opponentCount = opponentStones.length;

  if (selfCount + opponentCount === 0) {
    if (side !== 1) {
      throw new Error("EMPTY_BOARD_EXPECTS_BLACK_TO_MOVE");
    }
    return [];
  }

  // Validate the actual physical side-to-move against Gomoku's normal
  // black-first turn parity. This prevents a wrong side value from silently
  // making Rapfi analyze as the opponent.
  if (side === 1 && selfCount !== opponentCount) {
    throw new Error(
      "TURN_COUNT_MISMATCH_BLACK_TO_MOVE self=" + selfCount +
      " opponent=" + opponentCount
    );
  }

  if (side === 2 && opponentCount !== selfCount + 1) {
    throw new Error(
      "TURN_COUNT_MISMATCH_WHITE_TO_MOVE self=" + selfCount +
      " opponent=" + opponentCount
    );
  }

  // Rapfi's BOARD parser chooses the engine's physical color from the first
  // non-wall field. Put the current side's first move (black to move) or the
  // opponent's first move (white to move) first, then alternate fields. This
  // keeps Rapfi's self color and final side-to-move aligned with the request.
  // Sort each color's coordinates X first, then Y, so ordering is stable and
  // consistent with the coordinate-order workaround reported in Rapfi #39.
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

  return ordered;
}

function makeBoardCommand(stones) {
  const lines = ["BOARD"];

  for (const stone of stones) {
    lines.push(
      stone.x + "," + stone.y + "," + stone.field
    );
  }

  lines.push("DONE");

  // BOARD is one multi-line Gomocup command block.
  return lines.join("\n");
}

function resolveRule(ruleValue) {
  const rule = String(ruleValue || "freestyle").toLowerCase();

  if (rule === "freestyle" || rule === "gomoku") return 0;
  if (rule === "standard") return 1;
  if (rule === "korean" || rule === "renju") return 4;

  throw new Error("INVALID_RULE " + rule);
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
  const stones = makeCanonicalStoneList(job.board, side);
  const stoneCount = stones.length;
  const force = job.force === true;
  const thinkMs = chooseThinkTime(stoneCount, force);
  const profile = force
    ? (stoneCount <= 6 ? "forced-opening-18s" :
       stoneCount <= 24 ? "forced-middlegame-28s" :
       "forced-complex-30s")
    : (stoneCount <= 6 ? "opening-15s" :
       stoneCount <= 24 ? "middlegame-25s" :
       "complex-30s");

  const requestId = String(job.requestId || "");
  const cacheKey = makeCacheKey(
    job.board,
    side,
    ruleNumber,
    thinkMs
  );

  const cached = force ? null : cacheGet(cacheKey);
  if (cached) {
    return {
      ...cached,
      requestId,
      cached: true,
      cacheHit: true,
      elapsedMs: 0
    };
  }

  // The lock is acquired before awaiting engine initialization. This closes
  // the race where two simultaneous POSTs both passed the old lock check
  // while the WASM module was still downloading/starting.
  if (activeJob) {
    if (activeJob.cacheKey === cacheKey) {
      return await new Promise((resolve, reject) => {
        activeJob.waiters.push({ requestId, resolve, reject });
      });
    }
    throw new Error("ENGINE_BUSY");
  }

  return await new Promise((resolve, reject) => {
    const current = {
      requestId,
      cacheKey,
      board: job.board,
      stoneCount,
      thinkMs,
      profile,
      startedAt: Date.now(),
      stdout: [],
      stderr: [],
      waiters: [],
      done: false,
      timer: null,
      resolve: null,
      reject: null
    };

    current.resolve = result => {
      if (current.done) return;
      current.done = true;

      cacheSet(cacheKey, {
        ok: true,
        coord: result.coord,
        x: result.x,
        y: result.y,
        thinkingMs: result.thinkingMs,
        stones: result.stones,
        profile: result.profile
      });

      clearTimeout(current.timer);
      if (activeJob === current) activeJob = null;
      resolve(result);

      for (const waiter of current.waiters.splice(0)) {
        waiter.resolve({
          ...result,
          requestId: waiter.requestId,
          shared: true
        });
      }
    };

    current.reject = error => {
      if (current.done) return;
      current.done = true;
      clearTimeout(current.timer);
      if (activeJob === current) activeJob = null;
      reject(error);

      for (const waiter of current.waiters.splice(0)) {
        waiter.reject(error);
      }
    };

    activeJob = current;

    current.timer = setTimeout(() => {
      if (activeJob !== current || current.done) return;

      current.reject(new Error(
        "RAPFI_TIMEOUT profile=" + profile +
        " stdout=" + current.stdout.slice(-8).join(" | ") +
        " stderr=" + current.stderr.slice(-8).join(" | ")
      ));

      engine = null;
      lastRule = null;
    }, JOB_TIMEOUT_MS);

    (async () => {
      try {
        const rapfi = await initialize();

        if (activeJob !== current || current.done) return;

        if (lastRule !== ruleNumber) {
          rapfi.sendCommand("INFO rule " + ruleNumber);
          lastRule = ruleNumber;
        }

        rapfi.sendCommand("INFO timeout_turn " + thinkMs);

        // No START here: START clears Rapfi's search table. BOARD rebuilds
        // the position while preserving the warm engine's allocated TT.
        rapfi.sendCommand(makeBoardCommand(stones));

      } catch (error) {
        if (current.done) return;

        current.reject(new Error(
          "RAPFI_COMMAND_FAILED " +
          (error && error.message ? error.message : String(error)) +
          " stdout=" + current.stdout.slice(-8).join(" | ") +
          " stderr=" + current.stderr.slice(-8).join(" | ")
        ));

        engine = null;
        lastRule = null;
      }
    })();
  });
}

exports.handler = async event => {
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
    console.error("Rapfi request failed:", error);

    const message = error && error.message
      ? error.message
      : String(error);

    const invalidRequest =
      message.startsWith("INVALID_") ||
      message.startsWith("TURN_COUNT_MISMATCH") ||
      message.startsWith("EMPTY_BOARD_") ||
      message.startsWith("BOARD_HAS_");

    const busy = message === "ENGINE_BUSY";

    return {
      statusCode: invalidRequest ? 400 : busy ? 429 : 500,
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
