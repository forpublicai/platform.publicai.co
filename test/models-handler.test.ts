import test from "node:test";
import assert from "node:assert/strict";
import modelsHandler, {
  clearModelsCache,
  enrichModelsData,
  handleModelsRequest,
} from "../modules/models-handler.ts";
import {
  __resetZoneCacheStub,
  __setZoneCacheHooks,
} from "./zuplo-runtime-stub/index.js";

function makeContext() {
  const logs: Array<{ level: string; msg: string }> = [];
  const waitUntilPromises: Array<Promise<unknown>> = [];
  const context = {
    log: {
      debug: (...args: unknown[]) => logs.push({ level: "debug", msg: args.map(String).join(" ") }),
      info: (...args: unknown[]) => logs.push({ level: "info", msg: args.map(String).join(" ") }),
      warn: (...args: unknown[]) => logs.push({ level: "warn", msg: args.map(String).join(" ") }),
      error: (...args: unknown[]) => logs.push({ level: "error", msg: args.map(String).join(" ") }),
    },
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise);
    },
  } as any;
  return { context, logs, waitUntilPromises };
}

function sampleModelsPayload() {
  return {
    data: [
      {
        id: "BSC-LT/ALIA-40b-instruct",
        object: "model",
        created: 1677610602,
        owned_by: "openai",
        max_input_tokens: 65536,
        max_output_tokens: 65536,
      },
      {
        id: "swiss-ai/apertus-8b-instruct",
        object: "model",
        created: 1677610602,
        owned_by: "openai",
      },
      {
        id: "custom-model-without-slash",
        object: "model",
        created: 1677610602,
        owned_by: "publicai",
      },
    ],
    object: "list",
  };
}

function sampleModelInfoPayload() {
  return {
    data: [
      {
        model_name: "BSC-LT/ALIA-40b-instruct",
        model_info: {
          input_cost_per_token: 0.0000003,
          output_cost_per_token: "0.0000006",
          max_input_tokens: 65536,
          max_tokens: 8192,
        },
      },
      {
        model_name: "swiss-ai/apertus-8b-instruct",
        model_info: {
          input_cost_per_token: 0.0000001,
          output_cost_per_token: 0.0000002,
          max_tokens: 128000,
        },
      },
    ],
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setupCleanEnv(t: test.TestContext) {
  const originalFetch = global.fetch;
  const prevBase = process.env.LITELLM_API_BASE;
  const prevKey = process.env.LITELLM_PRICING_KEY;
  process.env.LITELLM_API_BASE = "https://api-internal.test.local";
  process.env.LITELLM_PRICING_KEY = "sk-test-secret-pricing-key";
  clearModelsCache();
  __resetZoneCacheStub();

  t.after(() => {
    global.fetch = originalFetch;
    if (prevBase === undefined) {
      delete process.env.LITELLM_API_BASE;
    } else {
      process.env.LITELLM_API_BASE = prevBase;
    }
    if (prevKey === undefined) {
      delete process.env.LITELLM_PRICING_KEY;
    } else {
      process.env.LITELLM_PRICING_KEY = prevKey;
    }
    clearModelsCache();
    __resetZoneCacheStub();
  });
}

test("enrichModelsData preserves exact response schema, key order, rounding, and extra fields", () => {
  const { enriched, pricingCount } = enrichModelsData(
    sampleModelsPayload(),
    sampleModelInfoPayload()
  );

  assert.equal(pricingCount, 2);
  assert.deepEqual(enriched, {
    data: [
      {
        id: "BSC-LT/ALIA-40b-instruct",
        object: "model",
        created: 1677610602,
        owned_by: "BSC-LT",
        max_input_tokens: 65536,
        max_output_tokens: 65536,
        pricing: { input: 0.3, output: 0.6 },
        context_length: 65536,
      },
      {
        id: "swiss-ai/apertus-8b-instruct",
        object: "model",
        created: 1677610602,
        owned_by: "swiss-ai",
        pricing: { input: 0.1, output: 0.2 },
        context_length: 128000,
      },
      {
        id: "custom-model-without-slash",
        object: "model",
        created: 1677610602,
        owned_by: "publicai",
      },
    ],
    object: "list",
  });

  // Verify top-level key order ("data" before "object") matches existing production JSON bytes
  assert.deepEqual(Object.keys(enriched), ["data", "object"]);
});

test("cold miss populates memory + ZoneCache and subsequent calls serve HIT-MEMORY and HIT-ZONE without origin fetch", async (t) => {
  setupCleanEnv(t);

  let fetchCalls = 0;
  global.fetch = (async (url: string | URL) => {
    fetchCalls += 1;
    const href = String(url);
    if (href.endsWith("/v1/models")) {
      return jsonResponse(sampleModelsPayload());
    }
    if (href.endsWith("/v1/model/info")) {
      return jsonResponse(sampleModelInfoPayload());
    }
    throw new Error(`Unexpected URL: ${href}`);
  }) as typeof fetch;

  let clock = Date.now();
  const { context } = makeContext();

  // 1. Cold miss
  const res1 = await handleModelsRequest({} as any, context, { now: () => clock });
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("X-Models-Cache"), "MISS");
  assert.equal(res1.headers.get("Age"), "0");
  assert.equal(
    res1.headers.get("Cache-Control"),
    "public, max-age=60, stale-while-revalidate=900"
  );
  assert.equal(fetchCalls, 2);
  const body1 = await res1.text();

  // 2. Fresh in-isolate memory hit
  clock += 10_000;
  const res2 = await handleModelsRequest({} as any, context, { now: () => clock });
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("X-Models-Cache"), "HIT-MEMORY");
  assert.equal(res2.headers.get("Age"), "10");
  assert.equal(fetchCalls, 2);
  assert.equal(await res2.text(), body1);

  // 3. Simulate a fresh isolate (memory cleared) in the same PoP -> HIT-ZONE
  clearModelsCache();
  clock += 15_000;
  const res3 = await handleModelsRequest({} as any, context, { now: () => clock });
  assert.equal(res3.status, 200);
  assert.equal(res3.headers.get("X-Models-Cache"), "HIT-ZONE");
  assert.equal(res3.headers.get("Age"), "25");
  assert.equal(fetchCalls, 2);
  assert.equal(await res3.text(), body1);

  // 4. Subsequent request in that isolate hits promoted memory cache
  clock += 5_000;
  const res4 = await handleModelsRequest({} as any, context, { now: () => clock });
  assert.equal(res4.headers.get("X-Models-Cache"), "HIT-MEMORY");
  assert.equal(res4.headers.get("Age"), "30");
  assert.equal(fetchCalls, 2);
});

test("stale-while-revalidate returns immediately, throttles burst refreshes, and updates cache asynchronously", async (t) => {
  setupCleanEnv(t);

  let version = 1;
  let fetchCalls = 0;
  global.fetch = (async (url: string | URL) => {
    fetchCalls += 1;
    const href = String(url);
    if (href.endsWith("/v1/models")) {
      return jsonResponse({
        data: [
          {
            id: `swiss-ai/model-v${version}`,
            object: "model",
            created: 1677610602,
            owned_by: "openai",
          },
        ],
        object: "list",
      });
    }
    return jsonResponse({
      data: [
        {
          model_name: `swiss-ai/model-v${version}`,
          model_info: {
            input_cost_per_token: 0.0000001 * version,
            output_cost_per_token: 0.0000002 * version,
            max_input_tokens: 65536,
          },
        },
      ],
    });
  }) as typeof fetch;

  let clock = Date.now();
  const { context, waitUntilPromises } = makeContext();

  // Cold populate v1
  const initial = await handleModelsRequest({} as any, context, { now: () => clock });
  assert.equal(initial.headers.get("X-Models-Cache"), "MISS");
  assert.equal((await initial.json()).data[0].id, "swiss-ai/model-v1");
  assert.equal(fetchCalls, 2);

  // Advance into SWR window (70s > 60s fresh TTL, < 900s SWR TTL)
  version = 2;
  clock += 70_000;

  // Burst of 3 stale requests within 15s cooldown -> only 1 background refresh triggered
  const stale1 = await handleModelsRequest({} as any, context, { now: () => clock });
  const stale2 = await handleModelsRequest({} as any, context, { now: () => clock + 1_000 });
  const stale3 = await handleModelsRequest({} as any, context, { now: () => clock + 2_000 });

  assert.equal(stale1.headers.get("X-Models-Cache"), "STALE");
  assert.equal(stale2.headers.get("X-Models-Cache"), "STALE");
  assert.equal(stale3.headers.get("X-Models-Cache"), "STALE");
  assert.equal(stale1.headers.get("Age"), "70");
  assert.equal((await stale1.json()).data[0].id, "swiss-ai/model-v1");
  assert.equal(waitUntilPromises.length, 1);

  // Let background refresh settle
  await Promise.all(waitUntilPromises);
  assert.equal(fetchCalls, 4);

  // Next request serves fresh v2 from memory
  const refreshed = await handleModelsRequest({} as any, context, { now: () => clock + 3_000 });
  assert.equal(refreshed.headers.get("X-Models-Cache"), "HIT-MEMORY");
  const refreshedJson = await refreshed.json();
  assert.equal(refreshedJson.data[0].id, "swiss-ai/model-v2");
  assert.deepEqual(refreshedJson.data[0].pricing, { input: 0.2, output: 0.4 });
});

test("background SWR refresh failure does not overwrite healthy cached catalog", async (t) => {
  setupCleanEnv(t);

  let shouldFailInfo = false;
  global.fetch = (async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith("/v1/models")) {
      return jsonResponse(sampleModelsPayload());
    }
    if (shouldFailInfo) {
      return new Response("upstream error", { status: 503 });
    }
    return jsonResponse(sampleModelInfoPayload());
  }) as typeof fetch;

  let clock = Date.now();
  const { context, waitUntilPromises } = makeContext();

  const res1 = await handleModelsRequest({} as any, context, { now: () => clock });
  const originalBody = await res1.text();

  shouldFailInfo = true;
  clock += 70_000;

  const stale = await handleModelsRequest({} as any, context, { now: () => clock });
  assert.equal(stale.headers.get("X-Models-Cache"), "STALE");
  assert.equal(await stale.text(), originalBody);
  await Promise.all(waitUntilPromises);

  // Enriched cache entry must still be intact (not replaced by degraded models-only payload)
  const after = await handleModelsRequest({} as any, context, { now: () => clock + 5_000 });
  assert.equal(after.status, 200);
  assert.equal(await after.text(), originalBody);
});

test("aged stale entry (15m..60m) falls back to STALE-ERROR on slow/failing origin and applies cooldown", async (t) => {
  setupCleanEnv(t);

  let mode: "ok" | "stall" | "recover" = "ok";
  let fetchCalls = 0;

  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    fetchCalls += 1;
    const href = String(url);
    if (mode === "stall") {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("Aborted"));
        });
      });
    }
    if (href.endsWith("/v1/models")) {
      return jsonResponse(sampleModelsPayload());
    }
    return jsonResponse(sampleModelInfoPayload());
  }) as typeof fetch;

  let clock = Date.now();
  const { context } = makeContext();

  // Populate cache
  const res1 = await handleModelsRequest({} as any, context, { now: () => clock });
  const cachedBody = await res1.text();
  assert.equal(fetchCalls, 2);

  // Move into aged stale window (20 minutes > 15m SWR, < 60m max stale)
  clock += 20 * 60 * 1000;
  mode = "stall";

  const t0 = Date.now();
  const res2 = await handleModelsRequest({} as any, context, {
    now: () => clock,
    staleSyncTimeoutMs: 40,
    bgRefreshCooldownMs: 15_000,
  });
  const elapsed = Date.now() - t0;

  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("X-Models-Cache"), "STALE-ERROR");
  assert.equal(await res2.text(), cachedBody);
  assert.ok(elapsed < 500, `Expected bounded abort, got ${elapsed}ms`);
  assert.equal(fetchCalls, 4);

  // Immediate follow-up request within failure cooldown must NOT block on origin again
  const res3 = await handleModelsRequest({} as any, context, {
    now: () => clock + 2_000,
    staleSyncTimeoutMs: 40,
    bgRefreshCooldownMs: 15_000,
  });
  assert.equal(res3.status, 200);
  assert.equal(res3.headers.get("X-Models-Cache"), "STALE-ERROR");
  assert.equal(fetchCalls, 4);

  // After cooldown expires and origin recovers, sync refresh updates the cache
  mode = "recover";
  clock += 20_000;
  const res4 = await handleModelsRequest({} as any, context, {
    now: () => clock,
    staleSyncTimeoutMs: 100,
    bgRefreshCooldownMs: 15_000,
  });
  assert.equal(res4.status, 200);
  assert.equal(res4.headers.get("X-Models-Cache"), "REFRESHED");
  assert.equal(res4.headers.get("Age"), "0");
  assert.equal(fetchCalls, 6);
});

test("cold start retries once on transient timeout and succeeds on attempt 2", async (t) => {
  setupCleanEnv(t);

  let modelsCalls = 0;
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith("/v1/models")) {
      modelsCalls += 1;
      if (modelsCalls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("Aborted"));
          });
        });
      }
      return jsonResponse(sampleModelsPayload());
    }
    return jsonResponse(sampleModelInfoPayload());
  }) as typeof fetch;

  const { context } = makeContext();
  const res = await handleModelsRequest({} as any, context, {
    coldAttemptTimeoutMs: 40,
    coldMaxAttempts: 2,
    coldRetryDelayMs: 5,
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Models-Cache"), "MISS");
  assert.equal(modelsCalls, 2);
  const body = await res.json();
  assert.equal(body.data.length, 3);
  assert.deepEqual(body.data[0].pricing, { input: 0.3, output: 0.6 });
});

test("cold start returns bounded 504 on persistent timeout (including stalled response body) without leaking secrets", async (t) => {
  setupCleanEnv(t);

  global.fetch = (async () => {
    // Headers arrive immediately, but body read hangs forever
    return {
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
      text: () => new Promise(() => {}),
      body: { cancel: () => Promise.resolve() },
    } as unknown as Response;
  }) as typeof fetch;

  const { context, logs } = makeContext();
  const t0 = Date.now();
  const res = await handleModelsRequest({} as any, context, {
    coldAttemptTimeoutMs: 40,
    coldMaxAttempts: 2,
    coldRetryDelayMs: 5,
  });
  const elapsed = Date.now() - t0;

  assert.equal(res.status, 504);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.ok(elapsed < 500, `Expected bounded timeout, got ${elapsed}ms`);

  const text = await res.text();
  assert.deepEqual(JSON.parse(text), {
    error: {
      message: "Upstream models request timed out",
      type: "api_error",
    },
  });

  const combinedLogs = logs.map((l) => l.msg).join("\n");
  assert.ok(!text.includes("sk-test-secret-pricing-key"));
  assert.ok(!combinedLogs.includes("sk-test-secret-pricing-key"));
});

test("cold start does not retry non-retriable 401 and immediately aborts /v1/model/info", async (t) => {
  setupCleanEnv(t);

  let modelsCalls = 0;
  let infoAborted = false;

  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith("/v1/models")) {
      modelsCalls += 1;
      return new Response("unauthorized", { status: 401 });
    }
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        infoAborted = true;
        reject(init.signal?.reason ?? new Error("Aborted"));
      });
    });
  }) as typeof fetch;

  const { context } = makeContext();
  const t0 = Date.now();
  const res = await handleModelsRequest({} as any, context, {
    coldAttemptTimeoutMs: 2_000,
    coldMaxAttempts: 2,
    coldRetryDelayMs: 5,
  });
  const elapsed = Date.now() - t0;

  assert.equal(res.status, 401);
  assert.equal(modelsCalls, 1);
  assert.equal(infoAborted, true);
  assert.ok(elapsed < 500, `Should fail fast without waiting for /v1/model/info timeout, took ${elapsed}ms`);
});

test("cold start degrades gracefully when /v1/model/info fails without poisoning cache", async (t) => {
  setupCleanEnv(t);

  let infoOk = false;
  global.fetch = (async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith("/v1/models")) {
      return jsonResponse(sampleModelsPayload());
    }
    if (!infoOk) {
      return new Response("internal error", { status: 500 });
    }
    return jsonResponse(sampleModelInfoPayload());
  }) as typeof fetch;

  const { context } = makeContext();
  const degraded = await modelsHandler({} as any, context);
  assert.equal(degraded.status, 200);
  assert.equal(degraded.headers.get("X-Models-Cache"), "DEGRADED");
  assert.equal(degraded.headers.get("Cache-Control"), "no-store");
  const degradedBody = await degraded.json();
  assert.equal(degradedBody.data[0].pricing, undefined);

  // Next request should not get stuck on the degraded response; once info recovers it caches enriched data
  infoOk = true;
  const recovered = await modelsHandler({} as any, context);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("X-Models-Cache"), "MISS");
  const recoveredBody = await recovered.json();
  assert.deepEqual(recoveredBody.data[0].pricing, { input: 0.3, output: 0.6 });
});

test("handler degrades cleanly if ZoneCache get/put throw errors", async (t) => {
  setupCleanEnv(t);

  __setZoneCacheHooks({
    onGet: async () => {
      throw new Error("zone cache unavailable");
    },
    onPut: async () => {
      throw new Error("zone cache write failed");
    },
  });

  let fetchCalls = 0;
  global.fetch = (async (url: string | URL) => {
    fetchCalls += 1;
    if (String(url).endsWith("/v1/models")) {
      return jsonResponse(sampleModelsPayload());
    }
    return jsonResponse(sampleModelInfoPayload());
  }) as typeof fetch;

  const { context } = makeContext();
  const res1 = await modelsHandler({} as any, context);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("X-Models-Cache"), "MISS");
  assert.equal(fetchCalls, 2);

  // In-isolate memory cache still serves subsequent requests
  const res2 = await modelsHandler({} as any, context);
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("X-Models-Cache"), "HIT-MEMORY");
  assert.equal(fetchCalls, 2);
});
