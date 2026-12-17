import test from "node:test";
import assert from "node:assert/strict";
import { topUpWallet } from "../modules/wallet-topup.ts";

function makeContext() {
  return {
    log: { info: () => {}, error: () => {}, warn: () => {} },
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

/** Replays a fixed sequence of mocked fetch responses. */
function mockFetchSequence(responses: MockResponse[]) {
  let call = 0;
  return async (_url: string, _opts: any) => makeResponse(responses[call++]);
}

/** Records every call (url + parsed JSON body) and replays the responses. */
function mockFetchRecording(responses: MockResponse[]) {
  const calls: { url: string; body: any }[] = [];
  const fetchImpl = async (url: string, opts: any) => {
    calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : undefined });
    return makeResponse(responses[calls.length - 1]);
  };
  return { calls, fetch: fetchImpl };
}

const activeWallet = {
  lago_id: "wallet-1",
  status: "active",
  credits_ongoing_balance: "10.00",
};

test("tops up an existing wallet as paid credits by default", async (t) => {
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { wallets: [activeWallet] } },
    { ok: true, json: { wallet_transactions: [{ lago_id: "tx-1" }] } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-1", 5, makeContext());

  assert.equal(result.success, true);
  assert.equal(result.newBalance, 15);
  assert.deepEqual(result.transaction, { lago_id: "tx-1" });
  const tx = calls[1].body.wallet_transaction;
  assert.equal(tx.wallet_id, "wallet-1");
  assert.equal(tx.paid_credits, "5.00");
  assert.equal(tx.granted_credits, "0.0");
  assert.equal(tx.name, "Prepaid Top-up");
  assert.equal(tx.invoice_requires_successful_payment, true);
});

test("sends granted credits instead of paid credits when isGranted is true", async (t) => {
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { wallets: [{ ...activeWallet, credits_ongoing_balance: "0.00" }] } },
    { ok: true, json: { wallet_transactions: [{ lago_id: "tx-2" }] } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-1", 20, makeContext(), "Bonus credits", true);

  assert.equal(result.success, true);
  const tx = calls[1].body.wallet_transaction;
  assert.equal(tx.granted_credits, "20.00");
  assert.equal(tx.paid_credits, "0.0");
  assert.equal(tx.name, "Bonus credits");
  assert.equal(tx.invoice_requires_successful_payment, undefined);
});

test("tops up the active wallet when the customer also has inactive wallets", async (t) => {
  const originalFetch = global.fetch;
  const { calls, fetch } = mockFetchRecording([
    {
      ok: true,
      json: {
        wallets: [
          { lago_id: "wallet-old", status: "terminated", credits_ongoing_balance: "99.00" },
          activeWallet,
        ],
      },
    },
    { ok: true, json: { wallet_transactions: [{ lago_id: "tx-3" }] } },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-1", 5, makeContext());

  assert.equal(result.success, true);
  assert.equal(result.newBalance, 15);
  assert.equal(calls[1].body.wallet_transaction.wallet_id, "wallet-1");
});

test("fails when the customer has no wallet in Lago", async (t) => {
  const originalFetch = global.fetch;
  global.fetch = mockFetchSequence([{ ok: true, json: { wallets: [] } }]) as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-no-wallet", 5, makeContext());

  assert.equal(result.success, false);
  assert.match(result.error ?? "", /No active wallet found/);
});

test("fails when the customer only has inactive wallets", async (t) => {
  const originalFetch = global.fetch;
  global.fetch = mockFetchSequence([
    { ok: true, json: { wallets: [{ lago_id: "wallet-old", status: "terminated", credits_ongoing_balance: "1.00" }] } },
  ]) as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-1", 5, makeContext());

  assert.equal(result.success, false);
  assert.match(result.error ?? "", /No active wallet found/);
});

test("fails when the initial wallet lookup request errors", async (t) => {
  const originalFetch = global.fetch;
  global.fetch = mockFetchSequence([
    { ok: false, status: 500, text: "lago is down" },
  ]) as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-1", 5, makeContext());

  assert.equal(result.success, false);
  assert.match(result.error ?? "", /Failed to fetch wallet information/);
});

test("fails when creating the wallet transaction errors", async (t) => {
  const originalFetch = global.fetch;
  global.fetch = mockFetchSequence([
    { ok: true, json: { wallets: [activeWallet] } },
    { ok: false, status: 422, text: "invalid amount" },
  ]) as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-1", 5, makeContext());

  assert.equal(result.success, false);
  assert.match(result.error ?? "", /Failed to create top-up transaction/);
});

test("fails when Lago returns no transaction", async (t) => {
  const originalFetch = global.fetch;
  global.fetch = mockFetchSequence([
    { ok: true, json: { wallets: [activeWallet] } },
    { ok: true, json: { wallet_transactions: [] } },
  ]) as any;
  t.after(() => { global.fetch = originalFetch; });

  const result = await topUpWallet("customer-1", 5, makeContext());

  assert.equal(result.success, false);
  assert.match(result.error ?? "", /No transaction returned/);
});

test("falls back to https://lago-api.publicai.co when LAGO_API_BASE is unset", async (t) => {
  const originalFetch = global.fetch;
  const prevBase = process.env.LAGO_API_BASE;
  delete process.env.LAGO_API_BASE;
  const { calls, fetch } = mockFetchRecording([
    { ok: true, json: { wallets: [activeWallet] } },
    { ok: true, json: { wallet_transactions: [{ lago_id: "tx-fallback" }] } },
  ]);
  global.fetch = fetch as any;
  t.after(() => {
    global.fetch = originalFetch;
    if (prevBase === undefined) delete process.env.LAGO_API_BASE;
    else process.env.LAGO_API_BASE = prevBase;
  });

  const result = await topUpWallet("customer-1", 5, makeContext());

  assert.equal(result.success, true);
  assert.equal(calls[0].url, "https://lago-api.publicai.co/api/v1/wallets?external_customer_id=customer-1");
  assert.equal(calls[1].url, "https://lago-api.publicai.co/api/v1/wallet_transactions");
});
