import { toTriageResult } from "./triage-contract.mjs";

// The server caps the model at 300 ms; this guards against a hung network or server.
export const REQUEST_TIMEOUT_MS = 5_000;

const TOPIC_LABELS = { delivery: "Доставка", pricing: "Цены и стоимость", other: "Другое" };

const FAILURE_DETAILS = {
  model: "AI не смог разобрать заявку.",
  timeout: "Сервер не ответил вовремя.",
  invalidReply: "Сервер вернул некорректный ответ.",
  network: "Не удалось связаться с сервером.",
};

const MANUAL_REVIEW_HINT = "Требуется ручной разбор: определите тему и подготовьте ответ клиенту самостоятельно.";

const INVALID_INPUT_DETAILS = {
  empty: "Введите текст заявки: пустую заявку нельзя отправить на разбор.",
  tooLarge: "Текст заявки слишком длинный. Сократите его и отправьте снова.",
};

/**
 * @typedef {{ kind: "loading" }
 *   | { kind: "invalid_input", reason: keyof typeof INVALID_INPUT_DETAILS }
 *   | { kind: "ready", topic: string, draft: string }
 *   | { kind: "manual_review", reason: keyof typeof FAILURE_DETAILS, cause: unknown }} ViewState
 */

/** `cause` is what went wrong (an error or the unexpected reply); it is logged, never shown. */
const manualReview = (reason, cause) => ({ kind: "manual_review", reason, cause });

/** @param {ViewState} state */
function describe(state) {
  switch (state.kind) {
    case "loading":
      return "Разбираем заявку…";
    case "invalid_input":
      return INVALID_INPUT_DETAILS[state.reason];
    case "ready":
      return "Черновик готов. Проверьте его перед отправкой клиенту.";
    case "manual_review":
      return `${FAILURE_DETAILS[state.reason]} ${MANUAL_REVIEW_HINT}`;
  }
}

/**
 * Maps an HTTP reply to a view state. Anything outside the API contract — including a 200 with
 * a malformed body — is treated as a failure and routed to manual review.
 *
 * @returns {ViewState}
 */
function interpretReply(httpStatus, body) {
  const reply = { httpStatus, body };
  if (httpStatus === 200 && body?.status === "ready") {
    const result = toTriageResult(body);
    return result ? { kind: "ready", ...result } : manualReview("invalidReply", reply);
  }
  if (httpStatus === 200 && body?.status === "manual_review") return manualReview("model", reply);
  if (httpStatus === 400 && body?.status === "invalid_input") return { kind: "invalid_input", reason: "empty" };
  if (httpStatus === 413) return { kind: "invalid_input", reason: "tooLarge" };
  return manualReview("invalidReply", reply);
}

/**
 * Wires the triage form to the API.
 *
 * @param {{ form: HTMLFormElement, input: HTMLTextAreaElement, status: HTMLElement,
 *           result: HTMLElement, topic: HTMLElement, draft: HTMLElement }} elements
 * @param {{ endpoint?: string, timeoutMs?: number, fetch?: typeof fetch,
 *           logger?: Pick<Console, "warn"> }} [options]
 */
export function createTriageView(
  { form, input, status, result, topic, draft },
  {
    endpoint = "/api/triage",
    timeoutMs = REQUEST_TIMEOUT_MS,
    // Wrapped rather than `= globalThis.fetch`: a detached browser fetch can throw "Illegal invocation".
    fetch: fetchImpl = (...args) => globalThis.fetch(...args),
    logger = console,
  } = {},
) {
  /** Controller of the request that currently owns the UI; responses from any other are stale. */
  let activeRequest = null;

  /** Rewrites every output on each call, so no draft can survive into a non-ready state. */
  function render(/** @type {ViewState} */ state) {
    const ready = state.kind === "ready";
    topic.textContent = ready ? TOPIC_LABELS[state.topic] : "";
    draft.textContent = ready ? state.draft : "";
    result.hidden = !ready;
    status.dataset.state = state.kind;
    status.textContent = describe(state);
  }

  /** @returns {Promise<ViewState>} never rejects */
  async function requestTriage(text, controller) {
    const timer = setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), timeoutMs);
    try {
      const reply = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
      return interpretReply(reply.status, await reply.json());
    } catch (error) {
      const timedOut = controller.signal.aborted && controller.signal.reason?.name === "TimeoutError";
      if (timedOut) return manualReview("timeout", error);
      return manualReview(error instanceof SyntaxError ? "invalidReply" : "network", error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function submit() {
    // A new submission supersedes any request still in flight.
    activeRequest?.abort();
    activeRequest = null;

    const text = input.value.trim();
    if (!text) {
      render({ kind: "invalid_input", reason: "empty" });
      input.focus();
      return;
    }

    const controller = new AbortController();
    activeRequest = controller;
    render({ kind: "loading" }); // clears the previous draft immediately
    const state = await requestTriage(text, controller);
    if (controller !== activeRequest) return; // stale: a newer submission owns the UI
    activeRequest = null;
    // Single place where every fallback is logged, whatever caused it; stale requests never get here.
    if (state.kind === "manual_review") logger.warn(`[triage] falling back to manual review: ${state.reason}`, state.cause);
    render(state);
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    return submit();
  });

  return { submit };
}
