import test from "node:test";
import assert from "node:assert/strict";
import walletTopupHandler from "../modules/wallet-topup-handler.ts";
import checkoutUrlHandler from "../modules/customer-checkout-url-handler.ts";
import deletePaymentMethodHandler from "../modules/delete-payment-method-handler.ts";
import { provisionCustomer } from "../modules/customer-provisioning.ts";
import { resolveUserIdentity, type McpEnv } from "../modules/mcp/utils.ts";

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

function withEnv(t: test.TestContext) {
  const defaults: Record<string, string> = {
    ZP_ACCOUNT_NAME: "test-account",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "test-bucket",
    ZP_DEVELOPER_API_KEY: "zpka_secret_dev_key",
    LAGO_API_BASE: "https://lago.example.test",
    LAGO_API_KEY: "lago_secret_key",
  };
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(defaults)) {
    previous[k] = process.env[k];
    process.env[k] = v;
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
  return {
    ok: opts.ok,
    status: opts.status ?? (opts.ok ? 200 : 500),
    statusText: opts.statusText ?? "",
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    },
    json: async () => opts.json,
    text: async () => opts.text ?? "",
  } as any;
}

test("wallet-topup-handler returns 503 with Retry-After on upstream 429 with long Retry-After", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  global.fetch = (async () =>
    makeResponse({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      headers: { "retry-after": "10", "cf-ray": "ray-topup-HEL" },
      text: "rate limited",
    })) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const req = {
    user: { sub: "google-oauth2|123", data: {} },
    json: async () => ({ amount: 10 }),
  } as any;

  const res = await walletTopupHandler(req, ctx);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Retry-After"), "10");
  const data = await res.json();
  assert.equal(data.error.code, "upstream_rate_limited");
  assert.equal(data.error.retryable, true);
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("ray-topup-HEL")));
});

test("customer-checkout-url-handler returns 502 without retrying on upstream 403", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    return makeResponse({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: "forbidden",
    });
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const req = { user: { sub: "google-oauth2|123", data: {} } } as any;

  const res = await checkoutUrlHandler(req, ctx);
  assert.equal(calls, 1);
  assert.equal(res.status, 502);
  const data = await res.json();
  assert.equal(data.error.code, "upstream_auth_error");
  assert.equal(data.error.retryable, false);
});

test("delete-payment-method-handler returns 502 without retrying on upstream 401", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    return makeResponse({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: "bad key",
    });
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const req = {
    url: "https://api.publicai.co/v1/developer/wallet/payment-method/pm_123",
    params: { paymentMethodId: "pm_123" },
    user: { sub: "google-oauth2|123", data: {} },
  } as any;

  const res = await deletePaymentMethodHandler(req, ctx);
  assert.equal(calls, 1);
  assert.equal(res.status, 502);
  const data = await res.json();
  assert.equal(data.error.code, "upstream_auth_error");
});

test("customer-provisioning logs upstream details and returns descriptive error on consumer fetch failure", async (t) => {
  withEnv(t);
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    return makeResponse({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: "bucket key rejected",
    });
  }) as any;
  t.after(() => { global.fetch = originalFetch; });

  const ctx = makeContext();
  const result = await provisionCustomer("uuid-user-1", ctx);
  assert.equal(calls, 1);
  assert.equal(result.success, false);
  assert.ok(result.error?.includes("upstream_auth_error"));
  assert.ok(result.error?.includes("403"));
  assert.ok(ctx.logs.some((l: any) => l.level === "error" && l.msg.includes("bucket key rejected")));
});

test("mcp resolveUserIdentity retries transient 503 and returns 503 with Retry-After on persistent failure", async () => {
  const env: McpEnv = {
    ZP_ACCOUNT_NAME: "test-acct",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "test-bucket",
    ZP_DEVELOPER_API_KEY: "test-key",
  };
  const ctx = makeContext();
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    if (calls === 1) {
      return makeResponse({ ok: false, status: 503, statusText: "Service Unavailable", text: "blip" });
    }
    return makeResponse({
      ok: true,
      json: { data: [{ name: "mcp-uuid-1", metadata: { plan: "free" } }] },
    });
  }) as typeof fetch;

  const recovered = await resolveUserIdentity(
    { user: { sub: "google-oauth2|123", data: {} }, headers: new Headers() } as any,
    ctx,
    env,
    fetchFn
  );

  assert.equal(calls, 2);
  assert.equal(recovered.ok, true);
  if (recovered.ok) {
    assert.equal(recovered.identity.userId, "mcp-uuid-1");
  }

  // Persistent 503 exhausts retries and returns retriable 503 with Retry-After
  let failCalls = 0;
  const unavailable = await resolveUserIdentity(
    { user: { sub: "google-oauth2|123", data: {} }, headers: new Headers() } as any,
    ctx,
    env,
    (async () => {
      failCalls++;
      return makeResponse({ ok: false, status: 503, text: "control plane down" });
    }) as typeof fetch
  );
  assert.equal(failCalls, 3);
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) {
    assert.equal(unavailable.response.status, 503);
    assert.equal(unavailable.response.headers.get("Retry-After"), "2");
  }

  // Non-retriable 403 maps cleanly to 502 without retry
  const denied = await resolveUserIdentity(
    { user: { sub: "google-oauth2|123", data: {} }, headers: new Headers() } as any,
    ctx,
    env,
    (async () => makeResponse({ ok: false, status: 403, text: "forbidden" })) as typeof fetch
  );
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.response.status, 502);
  }
});
