import test from "node:test";
import assert from "node:assert/strict";
import handler, {
  MIN_TOPUP_AMOUNT,
  MAX_TOPUP_AMOUNT,
} from "../modules/wallet-topup-handler.ts";

function makeContext() {
  return {
    log: { info: () => {}, error: () => {}, warn: () => {} },
  } as any;
}

function makeRequest(body: any, sub: string | null = "auth0|user-1") {
  return {
    user: sub ? { sub } : undefined,
    json: async () => body,
  } as any;
}

type MockResponse = { ok: boolean; status?: number; json?: any; text?: string };

function makeResponse(r: MockResponse) {
  return {
    ok: r.ok,
    status: r.status ?? (r.ok ? 200 : 500),
    json: async () => r.json,
    text: async () => r.text ?? "",
  } as any;
}

function mockFetchRecording(responses: MockResponse[]) {
  const calls: { url: string; method?: string; body: any }[] = [];
  const fetchImpl = async (url: string, opts: any) => {
    calls.push({
      url,
      method: opts?.method,
      body: opts?.body ? JSON.parse(opts.body) : undefined,
    });
    return makeResponse(responses[calls.length - 1]);
  };
  return { calls, fetch: fetchImpl };
}

function withEnv(t: test.TestContext, overrides: Record<string, string | undefined>) {
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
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

test("rejects unauthenticated requests with 401", async () => {
  const response = await handler(makeRequest({ amount: 10 }, null), makeContext());
  assert.equal(response.status, 401);
  const data = await response.json();
  assert.equal(data.error.type, "unauthorized");
});

test("rejects invalid JSON body with 400", async () => {
  const req = {
    user: { sub: "auth0|user-1" },
    json: async () => { throw new Error("bad json"); },
  } as any;
  const response = await handler(req, makeContext());
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.error.type, "validation_error");
});

test("rejects invalid, non-finite, out-of-range, or >2-decimal amounts with 400", async () => {
  const badAmounts: unknown[] = [
    undefined,
    null,
    "10",
    0,
    -5,
    NaN,
    Infinity,
    MIN_TOPUP_AMOUNT - 0.01,
    MAX_TOPUP_AMOUNT + 0.01,
    10.123,
  ];

  for (const amount of badAmounts) {
    const response = await handler(makeRequest({ amount }), makeContext());
    assert.equal(response.status, 400, `expected 400 for amount=${String(amount)}`);
    const data = await response.json();
    assert.equal(data.error.type, "validation_error");
  }
});

test("fails closed with 500 when STRIPE_API_KEY is not configured", async (t) => {
  withEnv(t, { STRIPE_API_KEY: undefined });
  const response = await handler(makeRequest({ amount: 10 }), makeContext());
  assert.equal(response.status, 500);
  const data = await response.json();
  assert.equal(data.error.type, "configuration_error");
});

test("returns 402 and does not call Lago wallet_transactions when customer has no Stripe customer ID", async (t) => {
  withEnv(t, {
    STRIPE_API_KEY: "sk_test_123",
    LAGO_API_BASE: "https://lago.example",
    LAGO_API_KEY: "lago_key",
    ZP_ACCOUNT_NAME: "acc",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "bucket",
    ZP_DEVELOPER_API_KEY: "zp_key",
  });
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [{ id: "c-1", name: "cust-uuid-1" }] } },
    { ok: true, json: { customer: { billing_configuration: {} } } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ amount: 10 }), makeContext());
  assert.equal(response.status, 402);
  const data = await response.json();
  assert.equal(data.error.type, "payment_method_required");
  assert.equal(calls.length, 2);
});

test("returns 402 and does not create Lago transaction when Stripe reports 0 payment methods", async (t) => {
  withEnv(t, {
    STRIPE_API_KEY: "sk_test_123",
    LAGO_API_BASE: "https://lago.example",
    LAGO_API_KEY: "lago_key",
    ZP_ACCOUNT_NAME: "acc",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "bucket",
    ZP_DEVELOPER_API_KEY: "zp_key",
  });
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [{ id: "c-1", name: "cust-uuid-1" }] } },
    { ok: true, json: { customer: { billing_configuration: { provider_customer_id: "cus_123" } } } },
    { ok: true, json: { data: [] } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ amount: 25 }), makeContext());
  assert.equal(response.status, 402);
  const data = await response.json();
  assert.equal(data.error.type, "payment_method_required");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, "https://api.stripe.com/v1/customers/cus_123/payment_methods?limit=1");
});

test("fails closed with 503 when Stripe payment method lookup errors", async (t) => {
  withEnv(t, {
    STRIPE_API_KEY: "sk_test_123",
    LAGO_API_BASE: "https://lago.example",
    LAGO_API_KEY: "lago_key",
    ZP_ACCOUNT_NAME: "acc",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "bucket",
    ZP_DEVELOPER_API_KEY: "zp_key",
  });
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [{ id: "c-1", name: "cust-uuid-1" }] } },
    { ok: true, json: { customer: { billing_configuration: { provider_customer_id: "cus_123" } } } },
    { ok: false, status: 502, text: "stripe unavailable" },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ amount: 25 }), makeContext());
  assert.equal(response.status, 503);
  const data = await response.json();
  assert.equal(data.error.type, "payment_verification_unavailable");
  assert.equal(calls.length, 3);
});

test("creates paid wallet transaction when user has an active Stripe payment method", async (t) => {
  withEnv(t, {
    STRIPE_API_KEY: "sk_test_123",
    LAGO_API_BASE: "https://lago.example",
    LAGO_API_KEY: "lago_key",
    ZP_ACCOUNT_NAME: "acc",
    ZP_API_KEY_SERVICE_BUCKET_NAME: "bucket",
    ZP_DEVELOPER_API_KEY: "zp_key",
  });
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { data: [{ id: "c-1", name: "cust-uuid-1" }] } },
    { ok: true, json: { customer: { billing_configuration: { provider_customer_id: "cus_123" } } } },
    { ok: true, json: { data: [{ id: "pm_card_1", type: "card" }] } },
    { ok: true, json: { wallets: [{ lago_id: "wallet-1", status: "active", credits_ongoing_balance: "2.00" }] } },
    { ok: true, json: { wallet_transactions: [{ lago_id: "tx-1", status: "pending" }] } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ amount: 19.99 }), makeContext());
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.wallet_transaction, { lago_id: "tx-1", status: "pending" });
  assert.equal(calls.length, 5);
  assert.equal(calls[4].body.wallet_transaction.paid_credits, "19.99");
  assert.equal(calls[4].body.wallet_transaction.invoice_requires_successful_payment, true);
});
