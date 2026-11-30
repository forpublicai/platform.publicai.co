import test from "node:test";
import assert from "node:assert/strict";
import handler from "../modules/api-keys.ts";

function makeContext() {
  return { log: { info: () => {}, error: () => {}, warn: () => {} } } as any;
}

function makeRequest(body: any, sub = "auth0|abc") {
  return {
    user: { sub, data: {} },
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

test("rejects requests missing an email", async () => {
  const response = await handler(makeRequest({}), makeContext());
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.error, "Email is required");
});

test("looks the consumer up by the URL-encoded user sub", async (t) => {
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

test("returns a 500 when the consumer lookup fails", async (t) => {
  const originalFetch = global.fetch;
  global.fetch = (async () => makeResponse({ ok: false })) as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ email: "user@example.com" }), makeContext());

  assert.equal(response.status, 500);
  const data = await response.json();
  assert.equal(data.error, "Failed to check existing consumers");
});

test("returns a 500 when creating a key for an existing consumer fails", async (t) => {
  const originalFetch = global.fetch;
  const { fetch } = mockFetchRecording([
    { ok: true, json: { data: [{ name: "existing-consumer" }] } },
    { ok: false, status: 500, text: "zuplo down" },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ email: "user@example.com" }), makeContext());

  assert.equal(response.status, 500);
  const data = await response.json();
  assert.equal(data.error, "Failed to create API key for existing consumer");
});

test("creates a new consumer with an API key when none exists", async (t) => {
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

test("returns a 500 when consumer creation fails", async (t) => {
  const originalFetch = global.fetch;
  const { fetch } = mockFetchRecording([
    { ok: true, json: { data: [] } },
    { ok: false, status: 500, text: "zuplo down" },
  ]);
  global.fetch = fetch as any;
  t.after(() => { global.fetch = originalFetch; });

  const response = await handler(makeRequest({ email: "new@example.com" }), makeContext());

  assert.equal(response.status, 500);
  const data = await response.json();
  assert.equal(data.error, "Failed to create consumer with API key");
});
