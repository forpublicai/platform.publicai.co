import test from "node:test";
import assert from "node:assert/strict";
import handler from "../modules/wallet-balance-handler.ts";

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

function makeRequest(sub?: string, headers: Record<string, string> = {}) {
  const h = new Headers(headers);
  return {
    url: "https://api.publicai.co/v1/developer/wallet",
    headers: h,
    user: sub ? { sub, data: {} } : undefined,
  } as any;
}

function withEnv(t: test.TestContext, overrides: Record<string, string | undefined> = {}) {
  const defaults: Record<string, string | undefined> = {
    ZP_ACCOUNT_NAME: "test-account",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "test-bucket",
    ZP_DEVELOPER_API_KEY: "zpka_secret_dev_key",
    LAGO_API_BASE: "https://lago.example.test",
    LAGO_API_KEY: "lago_secret_key",
    STRIPE_API_KEY: "sk_test_secret",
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

function makeResponse(opts: {
  ok: boolean;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  json?: any;
  text?: string;
}) {
  const headerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v);
  }
  const resp: any = {
    ok: opts.ok,
    status: opts.status ?? (opts.ok ? 200 : 500),
    statusText: opts.statusText ?? "",
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    },
    json: async () => opts.json,
    text: async () => opts.text ?? "",
    clone: () => resp,
  };
  return resp;
}

test("returns 401 when request is missing authenticated user.sub", async (t) => {
  withEnv(t);
  const ctx = makeContext();
  const response = await handler(makeRequest(undefined), ctx);

  assert.equal(response.status, 401);
  const data = await response.json();
  assert.equal(data.error.type, "unauthorized");
});

test("never logs Authorization header bearer JWT token", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  global.fetch = (async () => makeResponse({ ok: true, json: { data: [] } })) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const secretJwt = "eyJhbGciOiJSUzI1NiJ9.super_secret_jwt_payload.sig";
  const response = await handler(
    makeRequest("google-oauth2|107665777845922576895", {
      Authorization: `Bearer ${secretJwt}`,
    }),
    ctx
  );

  assert.equal(response.status, 404);
  const allLogs = ctx.logs.map((l: any) => l.msg).join("\n");
  assert.ok(!allLogs.includes(secretJwt), "raw Auth0 JWT must not appear in logs");
  assert.ok(!allLogs.includes("Request headers:"), "raw request headers must not be logged");
});

test("preserves 404 api_key_required when consumer lookup succeeds with empty data", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  global.fetch = (async () => makeResponse({ ok: true, json: { data: [] } })) as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest("google-oauth2|new-user"), makeContext());

  assert.equal(response.status, 404);
  const data = await response.json();
  assert.equal(data.error.type, "api_key_required");
});

test("recovers on transient consumer lookup 503 and returns 200 wallet balance", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  let zuploCalls = 0;

  global.fetch = (async (url: string) => {
    if (url.startsWith("https://dev.zuplo.com/")) {
      zuploCalls++;
      if (zuploCalls === 1) {
        return makeResponse({
          ok: false,
          status: 503,
          statusText: "Service Unavailable",
          headers: { "cf-ray": "ray-wallet-1-HEL" },
          text: "transient control-plane error",
        });
      }
      return makeResponse({
        ok: true,
        json: { data: [{ id: "cons-1", name: "uuid-consumer-1" }] },
      });
    }
    if (url.includes("/api/v1/wallets?external_customer_id=")) {
      return makeResponse({
        ok: true,
        json: {
          wallets: [
            {
              lago_id: "w-1",
              status: "active",
              credits_ongoing_balance: "2.00",
            },
          ],
        },
      });
    }
    if (url.includes("/api/v1/customers/uuid-consumer-1/current_usage")) {
      return makeResponse({ ok: false, status: 404, text: "no usage" });
    }
    if (url.includes("/api/v1/customers/uuid-consumer-1/portal_url")) {
      return makeResponse({ ok: true, json: { customer: { portal_url: "https://portal.example" } } });
    }
    if (url.includes("/api/v1/customers/uuid-consumer-1")) {
      return makeResponse({ ok: true, json: { customer: {} } });
    }
    if (url.includes("/wallet_transactions")) {
      return makeResponse({ ok: true, json: { wallet_transactions: [] } });
    }
    return makeResponse({ ok: false, status: 404, text: `unexpected url ${url}` });
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(
    makeRequest("google-oauth2|107665777845922576895"),
    ctx
  );

  assert.equal(zuploCalls, 2);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.wallets[0].credits_ongoing_balance, "2.00");
  assert.equal(data.portal_url, "https://portal.example");
  assert.ok(ctx.logs.some((l: any) => l.level === "warn" && l.msg.includes("ray-wallet-1-HEL")));
});

test("returns retriable 503 with Retry-After and logs status/body when consumer lookup fails with 5xx", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  let calls = 0;

  global.fetch = (async () => {
    calls++;
    return makeResponse({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      headers: { "cf-ray": "ray-wallet-503-HEL" },
      text: "upstream control plane overloaded",
    });
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(
    makeRequest("google-oauth2|107665777845922576895"),
    ctx
  );

  assert.equal(calls, 3);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "2");
  const data = await response.json();
  assert.equal(data.error.type, "service_unavailable");
  assert.equal(data.error.code, "upstream_unavailable");
  assert.equal(data.error.retryable, true);
  assert.ok(data.error.message.includes("temporarily unavailable"));

  const errLog = ctx.logs.find((l: any) => l.level === "error");
  assert.ok(errLog);
  assert.ok(errLog.msg.includes("upstreamStatus=503"));
  assert.ok(errLog.msg.includes("upstream control plane overloaded"));
  assert.ok(errLog.msg.includes("ray-wallet-503-HEL"));
});

test("returns 502 without retrying when consumer lookup gets 403", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  let calls = 0;

  global.fetch = (async () => {
    calls++;
    return makeResponse({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: "access denied",
    });
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest("google-oauth2|107665777845922576895"), ctx);

  assert.equal(calls, 1);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("Retry-After"), null);
  const data = await response.json();
  assert.equal(data.error.type, "upstream_error");
  assert.equal(data.error.code, "upstream_auth_error");
  assert.equal(data.error.retryable, false);
});

test("catches fetch network throws during consumer lookup and returns retriable 503", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  let calls = 0;

  global.fetch = (async () => {
    calls++;
    throw new TypeError("socket hang up");
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const response = await handler(makeRequest("google-oauth2|107665777845922576895"), ctx);

  assert.equal(calls, 3);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "2");
  const data = await response.json();
  assert.equal(data.error.type, "service_unavailable");
  assert.equal(data.error.code, "network_error");
  assert.equal(data.error.retryable, true);
});
