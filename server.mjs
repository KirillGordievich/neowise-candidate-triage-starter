import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";
import { isNonEmptyString, toTriageResult } from "./triage-contract.mjs";

export const MODEL_TIMEOUT_MS = 300;
export const MAX_BODY_BYTES = 64 * 1024;

const INVALID_INPUT = Object.freeze({ status: "invalid_input" });
const PAYLOAD_TOO_LARGE = Object.freeze({ status: "payload_too_large" });
const MANUAL_REVIEW = Object.freeze({ status: "manual_review", topic: null, draft: null });

const assets = new Map(
  await Promise.all(
    [
      ["/", "index.html", "text/html; charset=utf-8"],
      ["/client.mjs", "client.mjs", "text/javascript; charset=utf-8"],
      ["/triage-contract.mjs", "triage-contract.mjs", "text/javascript; charset=utf-8"],
    ].map(async ([path, file, type]) => [path, { type, body: await readFile(new URL(file, import.meta.url)) }]),
  ),
);

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

/**
 * Reads the body as UTF-8, keeping at most `MAX_BODY_BYTES` in memory.
 * Resolves `null` when the body is larger. The rest is still drained (not stored) instead of
 * destroying the stream, because destroying an unfinished request also kills the socket and the
 * 413 response would never reach the client.
 */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else chunks.length = 0;
    });
    request.on("end", () => resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
    request.on("close", () => reject(new Error("request closed before the body was fully received")));
  });
}

/** Parses `{"text": "..."}`; returns the trimmed text, or `null` for any invalid input. */
function parseText(raw) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const text = body?.text;
  return isNonEmptyString(text) ? text.trim() : null;
}

/** Parses raw model output; returns a valid result or `null`. */
function parseModelOutput(output) {
  if (typeof output !== "string") return null;
  try {
    return toTriageResult(JSON.parse(output));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * Calls the model and rejects with a TimeoutError after `timeoutMs`.
 * The signal lets a cooperative model stop its work; the race guarantees we never wait longer
 * even if the model ignores the signal.
 */
async function classifyWithTimeout(classifyImpl, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`model did not respond within ${timeoutMs} ms`);
      error.name = "TimeoutError";
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([classifyImpl(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function manualReview(logger, reason) {
  logger.warn(`[triage] falling back to manual review: ${reason}`);
  return MANUAL_REVIEW;
}

async function triage(text, { classify: classifyImpl, timeoutMs, logger }) {
  let output;
  try {
    output = await classifyWithTimeout(classifyImpl, text, timeoutMs);
  } catch (error) {
    return manualReview(logger, `model call failed (${error?.name}: ${error?.message})`);
  }
  const result = parseModelOutput(output);
  if (!result) return manualReview(logger, "model output does not match the expected format");
  return { status: "ready", ...result };
}

/**
 * @param {object} [options]
 * @param {typeof classify} [options.classify] model implementation (injectable for tests)
 * @param {number} [options.timeoutMs] max time to wait for the model
 * @param {Pick<Console, "warn" | "error">} [options.logger]
 */
export function createTriageServer({ classify: classifyImpl = classify, timeoutMs = MODEL_TIMEOUT_MS, logger = console } = {}) {
  return createServer(async (request, response) => {
    const asset = request.method === "GET" ? assets.get(request.url) : undefined;
    if (asset) {
      response.writeHead(200, { "Content-Type": asset.type });
      response.end(asset.body);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      const raw = await readBody(request);
      if (raw === null) return json(response, 413, PAYLOAD_TOO_LARGE);
      const text = parseText(raw);
      if (text === null) return json(response, 400, INVALID_INPUT);
      json(response, 200, await triage(text, { classify: classifyImpl, timeoutMs, logger }));
    } catch (error) {
      logger.error("[triage] unexpected server error", error);
      json(response, 500, { status: "server_error" });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createTriageServer().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
