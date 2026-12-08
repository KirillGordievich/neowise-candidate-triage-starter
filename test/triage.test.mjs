import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTriageServer, MAX_BODY_BYTES, MODEL_TIMEOUT_MS } from "../server.mjs";
import { classify } from "../mock-ai.mjs";
import { createTriageView } from "../client.mjs";

const silentLogger = () => {
  const warnings = [];
  return { warnings, warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args) };
};

async function startServer(options = {}) {
  const logger = options.logger ?? silentLogger();
  const server = createTriageServer({ logger, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    logger,
    url: `http://127.0.0.1:${port}/api/triage`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

async function postRaw(url, body) {
  // A server that never answers must fail the test, not hang the run.
  const signal = AbortSignal.timeout(2_000);
  const reply = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal });
  return { status: reply.status, body: await reply.json() };
}

const post = (url, payload) => postRaw(url, JSON.stringify(payload));

/** Minimal stand-in for the page elements `createTriageView` touches (initial state matches index.html). */
function createFakePage() {
  const element = (props = {}) => ({ textContent: "", hidden: false, dataset: {}, ...props });
  let submitListener;
  const page = {
    form: { addEventListener: (type, listener) => type === "submit" && (submitListener = listener) },
    input: { value: "", focused: false, focus() { this.focused = true; } },
    status: element(),
    result: element({ hidden: true }),
    topic: element(),
    draft: element(),
    /** Types `text` into the textarea and submits the form like a user would. */
    submit(text) {
      page.input.value = text;
      return submitListener({ preventDefault() {} });
    },
    /** What the manager can actually see in the result area (null when it is hidden). */
    visibleDraft: () => (page.result.hidden ? null : page.draft.textContent),
  };
  return page;
}

describe("POST /api/triage", { timeout: 5_000 }, () => {
  let api;
  before(async () => (api = await startServer()));
  after(() => api.close());

  it("returns topic and draft for a valid request", async () => {
    const cases = [
      ["Когда будет доставка?", "delivery"],
      ["Какая цена у тарифа?", "pricing"],
      ["Здравствуйте!", "other"],
    ];
    for (const [text, topic] of cases) {
      const { status, body } = await post(api.url, { text });
      assert.equal(status, 200);
      assert.deepEqual(body, { status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки." });
    }
  });

  it("rejects empty, whitespace-only, missing, non-string input and broken JSON with 400", async () => {
    const bodies = ['{"text":""}', '{"text":"  \\n\\t "}', "{}", '{"text":42}', '{"text":null}', "null", "[1]", '"text"', "{text:", ""];
    for (const raw of bodies) {
      const { status, body } = await postRaw(api.url, raw);
      assert.equal(status, 400, `body ${JSON.stringify(raw)}`);
      assert.deepEqual(body, { status: "invalid_input" });
    }
  });

  it("rejects an oversized body with 413 without calling the model, and keeps serving", async () => {
    let modelCalls = 0;
    const limited = await startServer({ classify: async (...args) => (modelCalls++, classify(...args)) });
    try {
      const { status, body } = await post(limited.url, { text: "а".repeat(MAX_BODY_BYTES) }); // 2 bytes per char
      assert.equal(status, 413);
      assert.deepEqual(body, { status: "payload_too_large" });
      assert.equal(modelCalls, 0);

      const next = await post(limited.url, { text: "а".repeat(1_000) });
      assert.equal(next.body.status, "ready");
      assert.equal(modelCalls, 1);
    } finally {
      await limited.close();
    }
  });

  it("falls back to manual review on every simulator failure mode", async () => {
    for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
      const { status, body } = await post(api.url, { text: `Доставка ${marker}` });
      assert.equal(status, 200, marker);
      assert.deepEqual(body, { status: "manual_review", topic: null, draft: null }, marker);
    }
  });

  it("stops waiting for the model after the timeout instead of the full 1.2 s delay", async () => {
    const started = performance.now();
    const { body } = await post(api.url, { text: "[timeout] где заказ" });
    const elapsed = performance.now() - started;
    assert.equal(body.status, "manual_review");
    assert.ok(elapsed >= MODEL_TIMEOUT_MS - 20 && elapsed < 1_000, `took ${Math.round(elapsed)} ms`);
  });
});

describe("POST /api/triage with unexpected model output", { timeout: 5_000 }, () => {
  const outputs = {
    "JSON null": "null",
    "JSON array": '[{"topic":"other","draft":"Ок"}]',
    "JSON string": '"other"',
    "missing draft": '{"topic":"other"}',
    "missing topic": '{"draft":"Ок"}',
    "numeric topic": '{"topic":1,"draft":"Ок"}',
    "non-string draft": '{"topic":"other","draft":["Ок"]}',
    "empty string": "",
    "non-string output": { topic: "other", draft: "Ок" },
    undefined: undefined,
  };

  for (const [name, output] of Object.entries(outputs)) {
    it(`routes ${name} to manual review and logs why`, async () => {
      const api = await startServer({ classify: async () => output });
      try {
        const { status, body } = await post(api.url, { text: "Вопрос" });
        assert.equal(status, 200);
        assert.deepEqual(body, { status: "manual_review", topic: null, draft: null });
        assert.equal(api.logger.warnings.length, 1);
      } finally {
        await api.close();
      }
    });
  }

  it("times out even if the model ignores the abort signal", async () => {
    const api = await startServer({ classify: () => new Promise(() => {}), timeoutMs: 50 });
    try {
      const { body } = await post(api.url, { text: "Вопрос" });
      assert.equal(body.status, "manual_review");
    } finally {
      await api.close();
    }
  });

  it("drops unknown fields from a valid model result", async () => {
    const api = await startServer({ classify: async () => '{"topic":"pricing","draft":" Ответ ","secret":"x"}' });
    try {
      const { body } = await post(api.url, { text: "Вопрос" });
      assert.deepEqual(body, { status: "ready", topic: "pricing", draft: "Ответ" });
    } finally {
      await api.close();
    }
  });
});

describe("triage page", { timeout: 5_000 }, () => {
  let api;
  before(async () => (api = await startServer()));
  after(() => api.close());

  const createView = (page, options = {}) => createTriageView(page, { endpoint: api.url, logger: silentLogger(), ...options });

  for (const marker of ["[timeout]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[error]"]) {
    it(`clears the previous draft and switches to manual review when the next request fails (${marker})`, async () => {
      const page = createFakePage();
      createView(page);

      await page.submit("Когда будет доставка?");
      assert.equal(page.status.dataset.state, "ready");
      assert.equal(page.topic.textContent, "Доставка");
      assert.equal(page.visibleDraft(), "Спасибо за обращение. Уточним детали заявки.");

      await page.submit(`Где мой заказ? ${marker}`);
      assert.equal(page.status.dataset.state, "manual_review");
      assert.match(page.status.textContent, /Требуется ручной разбор/);
      assert.equal(page.result.hidden, true);
      assert.equal(page.draft.textContent, "", "stale draft must not remain in the DOM");
      assert.equal(page.topic.textContent, "");
      assert.equal(page.input.value, `Где мой заказ? ${marker}`, "the manager's text is kept so they can keep working");
    });
  }

  it("does not send empty or whitespace-only input and explains why", async () => {
    const page = createFakePage();
    let requests = 0;
    createView(page, { fetch: (...args) => (requests++, fetch(...args)) });

    await page.submit("Какая цена?");
    assert.equal(page.visibleDraft(), "Спасибо за обращение. Уточним детали заявки.");

    for (const text of ["", "   \n\t "]) {
      page.input.focused = false;
      await page.submit(text);
      assert.equal(page.status.dataset.state, "invalid_input");
      assert.match(page.status.textContent, /Введите текст заявки/);
      assert.equal(page.visibleDraft(), null);
      assert.equal(page.input.focused, true);
    }
    assert.equal(requests, 1, "only the non-empty submission reaches the API");
  });

  it("clears the previous draft as soon as a new request starts", async () => {
    const page = createFakePage();
    let release;
    let calls = 0;
    const fetchImpl = async (...args) => {
      if (calls++ === 1) await new Promise((resolve) => (release = resolve));
      return fetch(...args);
    };
    createView(page, { fetch: fetchImpl });

    await page.submit("Доставка");
    assert.ok(page.visibleDraft());

    const pending = page.submit("Цена");
    assert.equal(page.status.dataset.state, "loading");
    assert.equal(page.visibleDraft(), null);
    release();
    await pending;
    assert.equal(page.topic.textContent, "Цены и стоимость");
  });

  it("aborts a hung request after the client timeout and falls back to manual review", async () => {
    const page = createFakePage();
    let aborted = false;
    const hangingFetch = (_url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => ((aborted = true), reject(signal.reason))));
    createView(page, { fetch: hangingFetch, timeoutMs: 30 });

    await page.submit("Доставка");
    assert.equal(aborted, true);
    assert.equal(page.status.dataset.state, "manual_review");
    assert.match(page.status.textContent, /не ответил вовремя/);
    assert.equal(page.visibleDraft(), null);
  });

  const brokenReplies = {
    "HTTP 500": () => new Response('{"status":"server_error"}', { status: 500 }),
    "non-JSON body": () => new Response("<html>Bad Gateway</html>", { status: 200 }),
    "200 with invalid topic": () => Response.json({ status: "ready", topic: "refund", draft: "Ок" }),
    "200 with empty draft": () => Response.json({ status: "ready", topic: "other", draft: " " }),
    "200 with unknown status": () => Response.json({ status: "weird" }),
    "network error": () => Promise.reject(new TypeError("fetch failed")),
  };

  for (const [name, reply] of Object.entries(brokenReplies)) {
    it(`handles ${name} by switching to manual review`, async () => {
      const page = createFakePage();
      const logger = silentLogger();
      let first = true;
      createView(page, { logger, fetch: (...args) => (first ? ((first = false), fetch(...args)) : reply()) });

      await page.submit("Доставка");
      assert.ok(page.visibleDraft());
      await page.submit("Доставка снова");
      assert.equal(page.status.dataset.state, "manual_review");
      assert.equal(page.visibleDraft(), null);
      assert.equal(page.draft.textContent, "");
      assert.equal(logger.warnings.length, 1, "every fallback is logged exactly once");
      assert.match(logger.warnings[0][0], /falling back to manual review/);
    });
  }

  it("tells the manager when the request is too long instead of blaming the AI", async () => {
    const page = createFakePage();
    createView(page);

    await page.submit("Доставка");
    await page.submit("а".repeat(MAX_BODY_BYTES)); // real request to the real server → 413
    assert.equal(page.status.dataset.state, "invalid_input");
    assert.match(page.status.textContent, /слишком длинный/);
    assert.equal(page.visibleDraft(), null);
  });

  it("ignores a slow stale success that arrives after a newer failed request", async () => {
    const page = createFakePage();
    let releaseFirst;
    const fetchImpl = async (url, init) => {
      const { text } = JSON.parse(init.body);
      if (text === "медленная доставка") await new Promise((resolve) => (releaseFirst = resolve)); // ignores abort on purpose
      return fetch(url, { ...init, signal: undefined });
    };
    const logger = silentLogger();
    createView(page, { fetch: fetchImpl, logger });

    const slow = page.submit("медленная доставка");
    await page.submit("Вторая заявка [bad-json]");
    assert.equal(page.status.dataset.state, "manual_review");

    releaseFirst();
    await slow;
    assert.equal(page.status.dataset.state, "manual_review", "stale success must not overwrite the newer result");
    assert.equal(page.visibleDraft(), null);
    assert.equal(logger.warnings.length, 1, "only the current request's failure is logged");
  });
});
