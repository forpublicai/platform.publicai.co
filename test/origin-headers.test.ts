import test from "node:test";
import assert from "node:assert/strict";
import { ORIGIN_SECRET_HEADER, withOriginHeaders } from "../modules/origin-headers.ts";
import pricingHandler from "../modules/pricing-handler.ts";
import modelsHandler from "../modules/models-handler.ts";
import { topUpWallet } from "../modules/wallet-topup.ts";
import walletTopupHandler from "../modules/wallet-topup-handler.ts";

function makeContext() {
  return {
    log: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
  } as any;
}

test("withOriginHeaders attaches X-PublicAI-Origin-Secret only when configured", () => {
  const prev = process.env.PUBLICAI_ORIGIN_SECRET;
  try {
    delete process.env.PUBLICAI_ORIGIN_SECRET;
    assert.deepEqual(withOriginHeaders({ Authorization: "Bearer k" }), {
      Authorization: "Bearer k",
    });

    process.env.PUBLICAI_ORIGIN_SECRET = "super-secret-value";
    assert.deepEqual(withOriginHeaders({ Authorization: "Bearer k" }), {
      Authorization: "Bearer k",
      [ORIGIN_SECRET_HEADER]: "super-secret-value",
    });

    assert.deepEqual(withOriginHeaders({ Authorization: "Bearer k" }, "override-secret"), {
      Authorization: "Bearer k",
      [ORIGIN_SECRET_HEADER]: "override-secret",
    });
  } finally {
    if (prev === undefined) {
      delete process.env.PUBLICAI_ORIGIN_SECRET;
    } else {
      process.env.PUBLICAI_ORIGIN_SECRET = prev;
    }
  }
});

test("handlers send X-PublicAI-Origin-Secret to LiteLLM/Lago and never to Stripe or dev.zuplo.com", async (t) => {
  const prevSecret = process.env.PUBLICAI_ORIGIN_SECRET;
  const prevStripe = process.env.STRIPE_API_KEY;
  const originalFetch = global.fetch;

  process.env.PUBLICAI_ORIGIN_SECRET = "test-origin-secret-123";
  process.env.STRIPE_API_KEY = "sk_test_dummy";

  const seen: Array<{ url: string; headers: Record<string, string> }> = [];

  global.fetch = (async (url: string, opts: any = {}) => {
    const hdrs: Record<string, string> = {};
    if (opts.headers instanceof Headers) {
      opts.headers.forEach((v: string, k: string) => {
        hdrs[k] = v;
      });
    } else if (opts.headers) {
      Object.assign(hdrs, opts.headers);
    }
    seen.push({ url: String(url), headers: hdrs });

    if (String(url).includes("/v1/model/info")) {
      return { ok: true, status: 200, json: async () => ({ data: [] }) } as any;
    }
    if (String(url).includes("/v1/models")) {
      return { ok: true, status: 200, json: async () => ({ object: "list", data: [] }) } as any;
    }
    if (String(url).includes("dev.zuplo.com")) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "c1", name: "user-1" }] }) } as any;
    }
    if (String(url).includes("/api/v1/customers/")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          customer: { billing_configuration: { provider_customer_id: "cus_123" } },
        }),
      } as any;
    }
    if (String(url).includes("api.stripe.com")) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "pm_1" }] }) } as any;
    }
    if (String(url).includes("/api/v1/wallets")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          wallets: [{ lago_id: "w1", status: "active", credits_ongoing_balance: "5.00" }],
        }),
      } as any;
    }
    if (String(url).includes("/api/v1/wallet_transactions")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ wallet_transactions: [{ lago_id: "tx1", status: "pending" }] }),
      } as any;
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as any;
  }) as any;

  t.after(() => {
    global.fetch = originalFetch;
    if (prevSecret === undefined) delete process.env.PUBLICAI_ORIGIN_SECRET;
    else process.env.PUBLICAI_ORIGIN_SECRET = prevSecret;
    if (prevStripe === undefined) delete process.env.STRIPE_API_KEY;
    else process.env.STRIPE_API_KEY = prevStripe;
  });

  await pricingHandler({} as any, makeContext());
  await modelsHandler({} as any, makeContext());
  await topUpWallet("user-1", 10, makeContext());
  await walletTopupHandler(
    { user: { sub: "auth0|123" }, json: async () => ({ amount: 10 }) } as any,
    makeContext()
  );

  const originCalls = seen.filter(
    (c) => c.url.includes("api-internal.publicai.co") || c.url.includes("lago-api.publicai.co")
  );
  assert.ok(originCalls.length >= 6, `Expected >=6 Public AI origin calls, got ${originCalls.length}`);
  for (const call of originCalls) {
    assert.equal(
      call.headers[ORIGIN_SECRET_HEADER],
      "test-origin-secret-123",
      `Missing ${ORIGIN_SECRET_HEADER} on ${call.url}`
    );
  }

  const thirdPartyCalls = seen.filter(
    (c) => c.url.includes("api.stripe.com") || c.url.includes("dev.zuplo.com")
  );
  assert.ok(thirdPartyCalls.length >= 2, `Expected >=2 third-party calls, got ${thirdPartyCalls.length}`);
  for (const call of thirdPartyCalls) {
    assert.equal(
      call.headers[ORIGIN_SECRET_HEADER],
      undefined,
      `Must NOT send ${ORIGIN_SECRET_HEADER} to third-party URL ${call.url}`
    );
  }
});
