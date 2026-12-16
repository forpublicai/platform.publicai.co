import test from "node:test";
import assert from "node:assert/strict";
import {
  createZuploErrorResponse,
  getConsumerByName,
  lookupConsumerBySub,
  parseRetryAfterSeconds,
  truncateBodySnippet,
  zuploControlPlaneFetch,
  type ZuploApiEnv,
} from "../modules/zuplo-consumer.ts";

const TEST_ENV: ZuploApiEnv = {
  ZP_ACCOUNT_NAME: "publicai-acct",
  ZP_API_KEY_SERVICE_BUCKET_NAME: "prod-bucket",
  ZP_DEVELOPER_API_KEY: "zpka_top_secret_token",
};

function makeContext() {
  const logs: { level: string; msg: string }[] = [];
  return {
    logs,
    log: {
      info: (msg: string) => logs.push({ level: "info", msg }),
      warn: (msg: string) => logs.push({ level: "warn", msg }),
      error: (msg: string) => logs.push({ level: "error", msg }),
    },
  } as any;
}

function makeMockResponse(opts: {
  ok: boolean;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  json?: any;
  jsonThrows?: Error;
  text?: string;
}): Response {
  const headerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v);
  }
  return {
    ok: opts.ok,
    status: opts.status ?? (opts.ok ? 200 : 500),
    statusText: opts.statusText ?? "",
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    },
    json: async () => {
      if (opts.jsonThrows) throw opts.jsonThrows;
      return opts.json;
    },
    text: async () => opts.text ?? "",
  } as unknown as Response;
}

test("parseRetryAfterSeconds handles numeric seconds, HTTP dates, and invalid values", () => {
  assert.equal(parseRetryAfterSeconds("5"), 5);
  assert.equal(parseRetryAfterSeconds("0"), 0);
  assert.equal(parseRetryAfterSeconds("1.2"), 2);
  assert.equal(parseRetryAfterSeconds("  10 "), 10);

  const now = Date.parse("2026-12-16T09:45:00Z");
  assert.equal(parseRetryAfterSeconds("Wed, 16 Dec 2026 09:45:12 GMT", now), 12);
  assert.equal(parseRetryAfterSeconds("Wed, 16 Dec 2026 09:44:00 GMT", now), 0);

  assert.equal(parseRetryAfterSeconds(""), undefined);
  assert.equal(parseRetryAfterSeconds(null), undefined);
  assert.equal(parseRetryAfterSeconds("not-a-date"), undefined);
});

test("truncateBodySnippet collapses whitespace and truncates oversized bodies", () => {
  assert.equal(truncateBodySnippet("   \n\t  "), "(empty)");
  assert.equal(truncateBodySnippet("line1\n  line2\tline3"), "line1 line2 line3");
  const long = "x".repeat(600);
  const snippet = truncateBodySnippet(long, 50);
  assert.equal(snippet, `${"x".repeat(50)}...[truncated]`);
});

test("lookupConsumerBySub retries transient 5xx and returns consumer when retry succeeds", async () => {
  const ctx = makeContext();
  const sleepCalls: number[] = [];
  let attempt = 0;

  const fetchFn = (async () => {
    attempt++;
    if (attempt < 3) {
      return makeMockResponse({
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        headers: { "cf-ray": `ray-${attempt}-HEL` },
        text: "temporary edge error",
      });
    }
    return makeMockResponse({
      ok: true,
      status: 200,
      json: { data: [{ id: "c-1", name: "uuid-1" }] },
    });
  }) as typeof fetch;

  const result = await lookupConsumerBySub("google-oauth2|107665777845922576895", ctx, {
    env: TEST_ENV,
    fetchFn,
    sleepFn: async (ms) => {
      sleepCalls.push(ms);
    },
    randomFn: () => 0,
  });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.consumer?.name, "uuid-1");
    assert.equal(result.attempts, 3);
  }
  assert.deepEqual(sleepCalls, [150, 300]);
  assert.equal(ctx.logs.filter((l: any) => l.level === "warn").length, 2);
  assert.ok(ctx.logs.some((l: any) => l.level === "info" && l.msg.includes("recovered after retry")));
});

test("lookupConsumerBySub retries short Retry-After on 429 and respects header delay", async () => {
  const ctx = makeContext();
  const sleepCalls: number[] = [];
  let attempt = 0;

  const fetchFn = (async () => {
    attempt++;
    if (attempt === 1) {
      return makeMockResponse({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: { "retry-after": "1", "cf-ray": "ray-429-HEL" },
        text: '{"error":"rate limit"}',
      });
    }
    return makeMockResponse({
      ok: true,
      status: 200,
      json: { data: [] },
    });
  }) as typeof fetch;

  const result = await lookupConsumerBySub("auth0|user", ctx, {
    env: TEST_ENV,
    fetchFn,
    sleepFn: async (ms) => {
      sleepCalls.push(ms);
    },
    randomFn: () => 0,
  });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.consumer, null);
    assert.equal(result.attempts, 2);
  }
  assert.deepEqual(sleepCalls, [1000]);
});

test("lookupConsumerBySub fails fast on 429 when Retry-After exceeds maxRetryWaitMs and clamps client header", async () => {
  const ctx = makeContext();
  const sleepCalls: number[] = [];
  let calls = 0;

  const fetchFn = (async () => {
    calls++;
    return makeMockResponse({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      headers: { "retry-after": "120" },
      text: "quota exhausted",
    });
  }) as typeof fetch;

  const result = await lookupConsumerBySub("auth0|user", ctx, {
    env: TEST_ENV,
    fetchFn,
    sleepFn: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  assert.equal(calls, 1);
  assert.deepEqual(sleepCalls, []);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.category, "upstream_rate_limited");
    assert.equal(result.error.httpStatus, 503);
    assert.equal(result.error.retryable, true);
    assert.equal(result.error.retryAfterSeconds, 60); // clamped to MAX_CLIENT_RETRY_AFTER_SECONDS
  }
});

test("lookupConsumerBySub does not retry 401/403 auth errors and maps to 502 without leaking secret", async () => {
  const ctx = makeContext();
  let calls = 0;

  const fetchFn = (async () => {
    calls++;
    return makeMockResponse({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      headers: { "x-request-id": "req-auth-1" },
      text: "Invalid bearer token",
    });
  }) as typeof fetch;

  const result = await lookupConsumerBySub("auth0|user", ctx, {
    env: TEST_ENV,
    fetchFn,
    sleepFn: async () => {},
  });

  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.category, "upstream_auth_error");
    assert.equal(result.error.httpStatus, 502);
    assert.equal(result.error.retryable, false);
    assert.equal(result.error.requestId, "req-auth-1");

    const resp = createZuploErrorResponse(result.error, "envelope");
    assert.equal(resp.status, 502);
    assert.equal(resp.headers.get("Retry-After"), null);
    const body = await resp.json();
    assert.equal(body.error.type, "upstream_error");
    assert.equal(body.error.code, "upstream_auth_error");
    assert.equal(body.error.retryable, false);
  }

  const allLogs = ctx.logs.map((l: any) => l.msg).join("\n");
  assert.ok(allLogs.includes("upstreamStatus=401"));
  assert.ok(allLogs.includes("Invalid bearer token"));
  assert.ok(allLogs.includes("req-auth-1"));
  assert.ok(!allLogs.includes("zpka_top_secret_token"));
});

test("lookupConsumerBySub does not retry 400/404 client errors and maps to 502", async () => {
  const ctx = makeContext();
  let calls = 0;

  const fetchFn = (async () => {
    calls++;
    return makeMockResponse({
      ok: false,
      status: 404,
      statusText: "Not Found",
      text: "Bucket not found",
    });
  }) as typeof fetch;

  const result = await lookupConsumerBySub("auth0|user", ctx, {
    env: TEST_ENV,
    fetchFn,
    sleepFn: async () => {},
  });

  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.category, "upstream_client_error");
    assert.equal(result.error.httpStatus, 502);
    assert.equal(result.error.retryable, false);
  }
});

test("lookupConsumerBySub retries network throws and returns retriable 503 when exhausted", async () => {
  const ctx = makeContext();
  let calls = 0;

  const fetchFn = (async () => {
    calls++;
    throw new TypeError("fetch failed: ECONNRESET");
  }) as typeof fetch;

  const result = await lookupConsumerBySub("auth0|user", ctx, {
    env: TEST_ENV,
    fetchFn,
    sleepFn: async () => {},
  });

  assert.equal(calls, 3);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.category, "network_error");
    assert.equal(result.error.httpStatus, 503);
    assert.equal(result.error.retryable, true);
    assert.equal(result.error.retryAfterSeconds, 2);
  }
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("ECONNRESET")));
});

test("zuploControlPlaneFetch aborts timed-out attempts and retries GET", async () => {
  const ctx = makeContext();
  let calls = 0;

  const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    if (calls === 1) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    return makeMockResponse({
      ok: true,
      status: 200,
      json: { data: [{ name: "after-timeout" }] },
    });
  }) as typeof fetch;

  const result = await lookupConsumerBySub("auth0|slow", ctx, {
    env: TEST_ENV,
    fetchFn,
    timeoutMs: 25,
    sleepFn: async () => {},
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.consumer?.name, "after-timeout");
  }
  assert.ok(ctx.logs.some((l: any) => l.level === "warn" && l.msg.includes("timedOut=true")));
});

test("zuploControlPlaneFetch classifies malformed 200 JSON as 502 invalid_upstream_response", async () => {
  const ctx = makeContext();
  const fetchFn = (async () =>
    makeMockResponse({
      ok: true,
      status: 200,
      jsonThrows: new SyntaxError("Unexpected token < in JSON"),
    })) as typeof fetch;

  const result = await zuploControlPlaneFetch({
    operation: "lookup_consumer_by_sub",
    path: "/consumers?tag.sub=abc",
    method: "GET",
    context: ctx,
    env: TEST_ENV,
    fetchFn,
    sleepFn: async () => {},
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.category, "invalid_upstream_response");
    assert.equal(result.error.httpStatus, 502);
    assert.equal(result.error.retryable, false);
  }
});

test("getConsumerByName fetches consumer by encoded name and retries transient errors", async () => {
  const ctx = makeContext();
  const urls: string[] = [];
  let calls = 0;

  const fetchFn = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    calls++;
    if (calls === 1) {
      return makeMockResponse({ ok: false, status: 504, statusText: "Gateway Timeout", text: "timeout" });
    }
    return makeMockResponse({
      ok: true,
      status: 200,
      json: { name: "consumer-uuid-1", tags: { sub: "auth0|1", email: "a@b.com" } },
    });
  }) as typeof fetch;

  const result = await getConsumerByName("consumer-uuid-1", ctx, {
    env: TEST_ENV,
    fetchFn,
    sleepFn: async () => {},
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.consumer.tags?.email, "a@b.com");
  }
  assert.equal(
    urls[0],
    "https://dev.zuplo.com/v1/accounts/publicai-acct/key-buckets/prod-bucket/consumers/consumer-uuid-1"
  );
});
