import test from "node:test";
import assert from "node:assert/strict";
import handler from "../modules/api-keys.ts";

function makeContext() {
  const logs: { level: string; msg: string }[] = [];
  return {
    logs,
    log: {
      info: (msg: string) => logs.push({ level: "info", msg }),
      error: (msg: string) => logs.push({ level: "error", msg }),
      warn: (msg: string) => logs.push({ level: "warn", msg }),
    },
  } as any;
}

function makeRequest(body: any, sub: string | null = "auth0|abc") {
  return {
    user: sub === null ? undefined : { sub, data: {} },
    json: async () => body,
  } as any;
}

function withZuploEnv(t: test.TestContext, overrides: Record<string, string | undefined> = {}) {
  const defaults: Record<string, string | undefined> = {
    ZP_ACCOUNT_NAME: "test-account",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "test-bucket",
    ZP_DEVELOPER_API_KEY: "zpka_secret_dev_key_12345",
    ...overrides,
  };
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(defaults)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

type MockResponse = {
  ok: boolean;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  json?: any;
  text?: string;
};

function makeResponse(r: MockResponse) {
  const headerMap = new Map<string, string>();
  if (r.headers) {
    for (const [k, v] of Object.entries(r.headers)) {
      headerMap.set(k.toLowerCase(), v);
    }
  }
  return {
    ok: r.ok,
    status: r.status ?? (r.ok ? 200 : 500),
    statusText: r.statusText ?? "",
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    },
    json: async () => r.json,
    text: async () => r.text ?? "",
  } as any;
}

function mockFetchRecording(responses: Array<MockResponse | Error>) {
  const calls: { url: string; method?: string; body: any }[] = [];
  const fetchImpl = async (url: string, opts: any) => {
    calls.push({
      url,
      method: opts?.method,
      body: opts?.body ? JSON.parse(opts.body) : undefined,
    });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) {
      throw next;
    }
    return makeResponse(next);
  };
  return { calls, fetch: fetchImpl };
}

test("rejects unauthenticated requests missing user.sub with 401", async (t) => {
  withZuploEnv(t);
  const response = await handler(makeRequest({ email: "user@example.com" }, null), makeContext());
  assert.equal(response.status, 401);
  const data = await response.json();
  assert.equal(data.type, "unauthorized");
});

test("rejects malformed JSON request body with 400", async (t) => {
  withZuploEnv(t);
  const req = {
    user: { sub: "auth0|abc", data: {} },
    json: async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    },
  } as any;
  const response = await handler(req, makeContext());
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.type, "invalid_request");
});

test("rejects non-object JSON request body with 400", async (t) => {
  withZuploEnv(t);
  const response = await handler(makeRequest(["not-an-object"]), makeContext());
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.type, "invalid_request");
});

test("rejects requests missing an email", async (t) => {
  withZuploEnv(t);
  const response = await handler(makeRequest({}), makeContext());
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.error, "Email is required");
});

test("looks the consumer up by the URL-encoded user sub", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [] } },
    { ok: true, json: { id: "key-1" } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  await handler(makeRequest({ email: "user@example.com" }, "google-oauth2|123"), makeContext());

  assert.ok(calls[0].url.includes(`tag.sub=${encodeURIComponent("google-oauth2|123")}`));
});

test("issues a new key for an existing consumer", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [{ name: "existing-consumer" }] } },
    { ok: true, json: { id: "key-123" } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ email: "user@example.com" }), makeContext());

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "key-123");
  assert.ok(calls[1].url.includes("/consumers/existing-consumer/keys"));
});

test("retries transient 503 on consumer lookup and succeeds on recovery", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: false, status: 503, statusText: "Service Unavailable", text: "edge blip", headers: { "cf-ray": "ray-1-HEL" } },
    { ok: true, json: { data: [{ name: "existing-consumer" }] } },
    { ok: true, json: { id: "key-recovered" } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(
    makeRequest({ email: "user@example.com" }, "google-oauth2|107665777845922576895"),
    ctx
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, "key-recovered");
  assert.equal(calls.length, 3);
  assert.ok(ctx.logs.some((l: any) => l.level === "warn" && l.msg.includes("upstreamStatus=503") && l.msg.includes("ray-1-HEL")));
  assert.ok(ctx.logs.some((l: any) => l.level === "info" && l.msg.includes("recovered after retry")));
});

test("returns retriable 503 with Retry-After and logs upstream details when consumer lookup exhausts retries on 5xx", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: false, status: 502, statusText: "Bad Gateway", text: "upstream 502 html", headers: { "cf-ray": "ray-502-HEL" } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest({ email: "user@example.com" }), ctx);

  assert.equal(calls.length, 3);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "2");
  const data = await response.json();
  assert.equal(data.type, "service_unavailable");
  assert.equal(data.code, "upstream_unavailable");
  assert.equal(data.retryable, true);
  assert.ok(typeof data.error === "string" && data.error.includes("temporarily unavailable"));

  const errLog = ctx.logs.find((l: any) => l.level === "error");
  assert.ok(errLog, "expected error log");
  assert.ok(errLog.msg.includes("upstreamStatus=502"));
  assert.ok(errLog.msg.includes("upstream 502 html"));
  assert.ok(errLog.msg.includes("ray-502-HEL"));
  assert.ok(!errLog.msg.includes("zpka_secret_dev_key_12345"), "must never log API secret");
});

test("returns 503 with Retry-After on upstream 429 and fails fast when Retry-After exceeds worker budget", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: false, status: 429, statusText: "Too Many Requests", text: "rate limit exceeded", headers: { "retry-after": "15" } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest({ email: "user@example.com" }), ctx);

  // Should NOT sleep 15s or hammer upstream when Retry-After > worker retry budget
  assert.equal(calls.length, 1);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "15");
  const data = await response.json();
  assert.equal(data.type, "service_unavailable");
  assert.equal(data.code, "upstream_rate_limited");
  assert.equal(data.retryable, true);
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("upstream_rate_limited") && l.msg.includes("upstreamStatus=429")));
});

test("returns 502 without retrying when consumer lookup receives 401/403 credential error", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: false, status: 403, statusText: "Forbidden", text: "invalid developer key" },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest({ email: "user@example.com" }), ctx);

  assert.equal(calls.length, 1);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("Retry-After"), null);
  const data = await response.json();
  assert.equal(data.type, "upstream_error");
  assert.equal(data.code, "upstream_auth_error");
  assert.equal(data.retryable, false);
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("upstream_auth_error") && l.msg.includes("upstreamStatus=403")));
});

test("does not retry non-idempotent POST key creation and returns 503 on upstream 5xx", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [{ name: "existing-consumer" }] } },
    { ok: false, status: 500, statusText: "Internal Server Error", text: "zuplo down" },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest({ email: "user@example.com" }), ctx);

  // 1 GET lookup + 1 POST create key (no retry on non-idempotent POST)
  assert.equal(calls.length, 2);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "2");
  const data = await response.json();
  assert.equal(data.code, "upstream_unavailable");
  assert.equal(data.retryable, true);
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("create_consumer_api_key") && l.msg.includes("zuplo down")));
});

test("creates a new consumer with an API key when none exists", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [] } },
    { ok: true, json: { id: "key-new", key: "zpka_new" } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(
    makeRequest({ email: "new@example.com", description: "My key" }, "auth0|new"),
    makeContext()
  );

  // This branch returns the parsed Zuplo response body directly (implicit 200)
  // rather than wrapping it in a Response, so assert on the body shape.
  const data = await response;
  assert.deepEqual(data, { id: "key-new", key: "zpka_new" });

  const createCall = calls[1];
  assert.ok(createCall.url.includes("with-api-key=true"));
  assert.equal(createCall.method, "POST");
  assert.equal(createCall.body.description, "My key");
  assert.deepEqual(createCall.body.managers, [{ email: "new@example.com", sub: "auth0|new" }]);
  assert.deepEqual(createCall.body.tags, { sub: "auth0|new", email: "new@example.com" });
  assert.deepEqual(createCall.body.metadata, { plan: "free" });
});

test("does not retry non-idempotent POST consumer creation and returns 503 on upstream 5xx", async (t) => {
  withZuploEnv(t);
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [] } },
    { ok: false, status: 500, statusText: "Internal Server Error", text: "zuplo down" },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest({ email: "new@example.com" }), ctx);

  assert.equal(calls.length, 2);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "2");
  const data = await response.json();
  assert.equal(data.code, "upstream_unavailable");
  assert.equal(data.retryable, true);
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("create_consumer_with_api_key")));
});

test("returns 500 misconfigured without calling fetch when required Zuplo env vars are missing", async (t) => {
  withZuploEnv(t, { ZP_DEVELOPER_API_KEY: undefined });
  const originalFetch = global.fetch;
  let fetchCalled = false;
  global.fetch = (async () => {
    fetchCalled = true;
    throw new Error("should not be called");
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest({ email: "user@example.com" }), ctx);

  assert.equal(fetchCalled, false);
  assert.equal(response.status, 500);
  const data = await response.json();
  assert.equal(data.code, "misconfigured");
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("ZP_DEVELOPER_API_KEY")));
});
