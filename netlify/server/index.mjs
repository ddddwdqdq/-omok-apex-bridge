import analysisModule from "../functions/analyze.js";

const analyzeFunction = analysisModule?.handler;
const encoder = new TextEncoder();

if (typeof analyzeFunction !== "function") {
  throw new Error("Could not load netlify/functions/analyze.js handler");
}

// Netlify Server Early Access: one warm 1 GB instance on Free.
// Frankfurt is the nearer of Netlify's currently supported regions for Korea.
export const config = {
  path: "/api/*",
  size: "small",
  region: "fra",
  scale: { max: 1 }
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff"
};

function jsonResponse(value, status = 200, extraHeaders = {}) {
  return Response.json(value, {
    status,
    headers: { ...CORS_HEADERS, ...extraHeaders }
  });
}

function parseFunctionResult(result) {
  if (!result || typeof result.body !== "string") {
    return {
      ok: false,
      error: "INVALID_FUNCTION_RESPONSE"
    };
  }

  try {
    return JSON.parse(result.body);
  } catch (error) {
    return {
      ok: false,
      error: "FUNCTION_RESPONSE_JSON_ERROR: " + String(error)
    };
  }
}

function streamedAnalysisResponse(payload, context) {
  // Defer Rapfi execution to the next event-loop turn. The first whitespace
  // byte is a valid JSON prefix and flushes status/headers before the
  // synchronous WASM search blocks the event loop. Netlify Server requires
  // headers within 20 seconds but permits a streamed body to run much longer.
  const workPromise = new Promise((resolve, reject) => {
    setImmediate(() => {
      try {
        Promise.resolve(
          analyzeFunction({
            httpMethod: "POST",
            body: JSON.stringify(payload)
          })
        ).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });
  });

  // Keep the process alive and let the analysis finish even if the client
  // closes its connection while the synchronous WASM search is running.
  context.waitUntil(
    workPromise.then(
      () => undefined,
      () => undefined
    )
  );

  const bodyStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("\n"));

      workPromise.then(
        functionResult => {
          const data = parseFunctionResult(functionResult);
          try {
            controller.enqueue(encoder.encode(JSON.stringify(data)));
          } catch (_) {
            // The client may have disconnected. The engine result is still
            // cached in the shared warm process by analyze.js.
          }
          try { controller.close(); } catch (_) {}
        },
        error => {
          const data = {
            ok: false,
            error: "SERVER_ANALYSIS_ERROR: " +
              (error?.message || String(error))
          };
          try {
            controller.enqueue(encoder.encode(JSON.stringify(data)));
          } catch (_) {}
          try { controller.close(); } catch (_) {}
        }
      );
    },
    cancel() {
      // context.waitUntil above intentionally allows the Rapfi job to finish.
    }
  });

  return new Response(bodyStream, {
    status: 200,
    headers: CORS_HEADERS
  });
}

export default async function handler(request, context) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: CORS_HEADERS
    });
  }

  if (url.pathname === "/api/health" && request.method === "GET") {
    return jsonResponse({
      ok: true,
      service: "omok-apex-rapfi-server",
      transport: "streaming",
      runtime: process.version
    });
  }

  if (url.pathname === "/api/analyze" && request.method === "POST") {
    let payload;

    try {
      payload = await request.json();
    } catch (_) {
      return jsonResponse({
        ok: false,
        error: "INVALID_JSON"
      }, 400);
    }

    if (
      !payload ||
      typeof payload.board !== "string" ||
      payload.board.length !== 225 ||
      !/^[.bw]{225}$/.test(payload.board)
    ) {
      return jsonResponse({
        ok: false,
        error: "INVALID_BOARD"
      }, 400);
    }

    const side = Number(payload.side);
    if (side !== 1 && side !== 2) {
      return jsonResponse({
        ok: false,
        error: "INVALID_SIDE"
      }, 400);
    }

    return streamedAnalysisResponse(payload, context);
  }

  return jsonResponse({
    ok: false,
    error: "NOT_FOUND"
  }, 404);
}
