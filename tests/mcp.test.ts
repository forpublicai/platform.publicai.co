import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import mcpAuthInboundPolicy from "../modules/mcp-auth-policy.ts";
import {
  clearHfCache,
  hashApiKey,
  inferHuggingFaceRepo,
  isTopupAllowedForCaller,
  type McpEnv,
} from "../modules/mcp/utils.ts";
import {
  getIntegrationSnippetHandler,
  getModelDetailsHandler,
  getModelPricingHandler,
  getServiceStatusHandler,
  listModelsHandler,
} from "../modules/mcp/discovery.ts";
import {
  getAccountBalanceHandler,
  getBillingHistoryHandler,
  getPaymentSetupUrlHandler,
  getUsageSummaryHandler,
  resetTopupSafetyState,
  topUpCreditsHandler,
} from "../modules/mcp/billing.ts";
import { runChatCompletionHandler } from "../modules/mcp/inference.ts";
import {
  checkBillingAndTopupPromptHandler,
  integratePublicAiPromptHandler,
  llmsDocsResourceHandler,
  modelsResourceHandler,
  recommendModelPromptHandler,
  statusResourceHandler,
} from "../modules/mcp/resources-and-prompts.ts";

const TEST_ENV: McpEnv = {
  LITELLM_API_BASE: "https://api-internal.ai-staging.chat",
  LITELLM_PRICING_KEY: "test-pricing-key",
  LITELLM_DEVELOPER_API_KEY: "test-dev-key",
  STATUS_API_BASE: "https://status.ai-staging.chat",
  PUBLIC_API_BASE: "https://api.ai-staging.chat",
  LAGO_API_BASE: "https://lago-api.ai-staging.chat",
  LAGO_API_KEY: "test-lago-key",
  STRIPE_API_KEY: "sk_test_123",
  ZP_ACCOUNT_NAME: "test-acct",
  ZP_API_KEY_SERVICE_BUCKET_NAME: "staging-bucket",
  ZP_DEVELOPER_API_KEY: "test-zp-dev-key",
  MCP_TOPUP_MIN_USD: "5",
  MCP_TOPUP_MAX_PER_CALL_USD: "100",
  MCP_TOPUP_DAILY_CAP_USD: "200",
  MCP_TOPUP_COOLDOWN_MS: "300000",
};

function makeContext(overrides: Record<string, any> = {}): any {
  return {
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    invokeInboundPolicy: async (policyName: string, req: any) => ({ policyName, req }),
    ...overrides,
  };
}

function makeRequest(
  body: unknown = {},
  opts: { headers?: Record<string, string>; user?: { sub: string; data?: Record<string, any> }; method?: string } = {}
): any {
  const method = opts.method ?? "POST";
  const req = new Request("https://mcp.ai-staging.chat/_mcp/test", {
    method,
    headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) },
    ...(method !== "GET" ? { body: JSON.stringify(body) } : {}),
  }) as any;
  if (opts.user) req.user = opts.user;
  return req;
}

function makeMockFetch(routes: Record<string, (url: string, init?: RequestInit) => Response | Promise<Response>>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    for (const [pattern, handler] of Object.entries(routes)) {
      if (url.includes(pattern)) {
        return handler(url, init);
      }
    }
    return new Response(JSON.stringify({ error: `Unmocked URL: ${url}` }), { status: 404 });
  }) as typeof fetch;
}

// ============================================================================
// 1. OpenAPI & Zuplo Config Integrity
// ============================================================================

test("config/mcp.oas.json wires every operation referenced by POST /mcp", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const mcpOas = JSON.parse(fs.readFileSync(path.join(root, "config/mcp.oas.json"), "utf8"));
  const policies = JSON.parse(fs.readFileSync(path.join(root, "config/policies.json"), "utf8"));

  const mcpRoute = mcpOas.paths["/mcp"]?.post;
  assert.ok(mcpRoute, "POST /mcp route must exist");
  assert.equal(mcpRoute["x-zuplo-route"].handler.export, "mcpServerHandler");

  const ops: Array<{ file: string; id: string }> = mcpRoute["x-zuplo-route"].handler.options.operations;
  assert.ok(ops.length >= 15, "Expected tools, resources, and prompts registered");

  const opMap = new Map<string, { method: string; spec: any }>();
  for (const [routePath, methods] of Object.entries<any>(mcpOas.paths)) {
    if (routePath === "/mcp") continue;
    for (const [method, spec] of Object.entries<any>(methods)) {
      opMap.set(spec.operationId, { method, spec });
    }
  }

  const seenNames = new Set<string>();
  for (const op of ops) {
    assert.equal(op.file, "./config/mcp.oas.json");
    const found = opMap.get(op.id);
    assert.ok(found, `Operation '${op.id}' must exist in config/mcp.oas.json`);
    const mcpMeta = found.spec["x-zuplo-route"]?.mcp;
    assert.ok(mcpMeta?.type, `Operation '${op.id}' must define x-zuplo-route.mcp.type`);
    if (mcpMeta.type === "resource") {
      assert.equal(found.method, "get", `Resource '${op.id}' must use GET`);
      assert.ok(mcpMeta.uri?.startsWith("publicai://"), `Resource '${op.id}' must have publicai:// URI`);
    }
    const nameKey = `${mcpMeta.type}:${mcpMeta.name || op.id}`;
    assert.ok(!seenNames.has(nameKey), `Duplicate MCP name: ${nameKey}`);
    seenNames.add(nameKey);
  }

  const policyNames = new Set(policies.policies.map((p: any) => p.name));
  assert.ok(policyNames.has("mcp-auth-inbound"), "mcp-auth-inbound must be registered in config/policies.json");
});

// ============================================================================
// 2. Auth Policy & Identity Helpers
// ============================================================================

test("mcp-auth-inbound rejects missing token and routes API keys vs JWTs correctly", async () => {
  const ctx = makeContext();

  const unauthRes = await mcpAuthInboundPolicy(makeRequest(), ctx);
  assert.ok(unauthRes instanceof Response);
  assert.equal(unauthRes.status, 401);

  const apiKeyRes: any = await mcpAuthInboundPolicy(
    makeRequest({}, { headers: { Authorization: "Bearer zpka_abc123_test" } }),
    ctx
  );
  assert.equal(apiKeyRes.policyName, "api-key-inbound");

  const jwtRes: any = await mcpAuthInboundPolicy(
    makeRequest({}, { headers: { Authorization: "Bearer eyJhbGci.eyJzdWIi.signature123" } }),
    ctx
  );
  assert.equal(jwtRes.policyName, "open-id-jwt-auth-inbound");
});

test("per-key and account-wide topup permissions default ON and respect disables", async () => {
  const keyHash = await hashApiKey("zpka_secret_key_1");
  assert.equal(keyHash.length, 16);

  assert.equal(
    isTopupAllowedForCaller({ userId: "u1", authType: "api_key", consumerMetadata: {}, keyHash }).allowed,
    true
  );
  assert.equal(
    isTopupAllowedForCaller({
      userId: "u1",
      authType: "api_key",
      consumerMetadata: { topupDisabledKeys: [keyHash] },
      keyHash,
    }).allowed,
    false
  );
  assert.equal(
    isTopupAllowedForCaller({
      userId: "u1",
      authType: "api_key",
      consumerMetadata: { agenticTopupEnabled: false },
      keyHash,
    }).allowed,
    false
  );
});

test("inferHuggingFaceRepo prefers explicit model_info.huggingface_repo", () => {
  assert.equal(
    inferHuggingFaceRepo("swiss-ai/apertus-v1.5-8b", { huggingface_repo: "swiss-ai/Apertus-v1.5-8B" }, "openai/alias-apertus"),
    "swiss-ai/Apertus-v1.5-8B"
  );
  assert.equal(
    inferHuggingFaceRepo("swiss-ai/apertus-8b-instruct", {}, "openai/swiss-ai/Apertus-8B-Instruct-2509"),
    "swiss-ai/Apertus-8B-Instruct-2509"
  );
});

// ============================================================================
// 3. Discovery Tools
// ============================================================================

const BASE_CATALOG_FETCH = makeMockFetch({
  "/v1/models": () =>
    new Response(
      JSON.stringify({
        object: "list",
        data: [
          { id: "swiss-ai/apertus-v1.5-70b", owned_by: "swiss-ai" },
          { id: "aisingapore/Gemma-SEA-LION-v4-27B-IT", owned_by: "aisingapore" },
        ],
      })
    ),
  "/v1/model/info": () =>
    new Response(
      JSON.stringify({
        data: [
          {
            model_name: "swiss-ai/apertus-v1.5-70b",
            litellm_params: { model: "openai/swiss-ai/Apertus-v1.5-70B", max_tokens: 16384 },
            model_info: {
              input_cost_per_token: 0.00000082,
              output_cost_per_token: 0.00000292,
              max_input_tokens: 128000,
              huggingface_repo: "swiss-ai/Apertus-v1.5-70B",
            },
          },
          {
            model_name: "aisingapore/Gemma-SEA-LION-v4-27B-IT",
            litellm_params: { model: "openai/aisingapore/Gemma-SEA-LION-v4-27B-IT", supports_vision: true },
            model_info: {
              input_cost_per_token: 0.0000002,
              output_cost_per_token: 0.0000004,
              max_input_tokens: 32768,
              huggingface_repo: "aisingapore/Gemma-SEA-LION-v4-27B-IT",
            },
          },
        ],
      })
    ),
  "/api/metrics": () =>
    new Response(
      JSON.stringify({
        items: [
          { modelName: "swiss-ai/apertus-v1.5-70b", status: "operational", isOperational: true, uptimePercentage: 99.8, currentLatency: 420, avgLatency: 450 },
          { modelName: "aisingapore/Gemma-SEA-LION-v4-27B-IT", status: "down", isOperational: false, uptimePercentage: 85.0, currentLatency: null, avgLatency: 600 },
        ],
      })
    ),
  "huggingface.co/api/models/swiss-ai/Apertus-v1.5-70B": () =>
    new Response(
      JSON.stringify({
        id: "swiss-ai/Apertus-v1.5-70B",
        pipeline_tag: "text-generation",
        cardData: { license: "apache-2.0", language: ["en", "de", "fr", "it"] },
        config: { architectures: ["ApertusForCausalLM"] },
        safetensors: { total: 70000000000 },
        downloads: 12500,
        likes: 340,
        tags: ["license:apache-2.0", "multilingual"],
      })
    ),
  "huggingface.co/swiss-ai/Apertus-v1.5-70B/raw/main/README.md": () =>
    new Response("# Apertus v1.5 70B\nOpen-weight Swiss AI model."),
});

test("list_models enriches models and applies filters", async () => {
  const res = await listModelsHandler(makeRequest({ only_operational: true }), makeContext(), TEST_ENV, BASE_CATALOG_FETCH);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.count, 1);
  assert.equal(data.models[0].id, "swiss-ai/apertus-v1.5-70b");
  assert.equal(data.models[0].pricing.input_per_1m_usd, 0.82);
  assert.equal(data.models[0].pricing.output_per_1m_usd, 2.92);
  assert.equal(data.models[0].uptime_30d_pct, 99.8);
  assert.equal(data.api_base_url, "https://api.ai-staging.chat/v1");

  const visionRes = await listModelsHandler(makeRequest({ capability: "vision" }), makeContext(), TEST_ENV, BASE_CATALOG_FETCH);
  const visionData = await visionRes.json();
  assert.equal(visionData.count, 1);
  assert.equal(visionData.models[0].id, "aisingapore/Gemma-SEA-LION-v4-27B-IT");
});

test("get_model_details enriches with Hugging Face metadata and README excerpt", async () => {
  clearHfCache();
  const res = await getModelDetailsHandler(
    makeRequest({ model_id: "swiss-ai/apertus-v1.5-70b", include_hf_readme: true }),
    makeContext(),
    TEST_ENV,
    BASE_CATALOG_FETCH
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.huggingface.license, "apache-2.0");
  assert.deepEqual(data.huggingface.languages, ["en", "de", "fr", "it"]);
  assert.equal(data.huggingface.parameter_count, 70000000000);
  assert.match(data.huggingface.readme_excerpt, /Apertus v1\.5 70B/);

  const notFound = await getModelDetailsHandler(
    makeRequest({ model_id: "does/not-exist" }),
    makeContext(),
    TEST_ENV,
    BASE_CATALOG_FETCH
  );
  assert.equal(notFound.status, 404);
});

test("get_model_pricing calculates estimated request cost", async () => {
  const res = await getModelPricingHandler(
    makeRequest({ model_ids: ["swiss-ai/apertus-v1.5-70b"], estimated_input_tokens: 500_000, estimated_output_tokens: 500_000 }),
    makeContext(),
    TEST_ENV,
    BASE_CATALOG_FETCH
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.count, 1);
  assert.equal(data.pricing[0].estimated_cost_usd, 1.87); // 0.41 + 1.46
});

test("get_service_status computes partial_outage accurately", async () => {
  const res = await getServiceStatusHandler(makeRequest({}), makeContext(), TEST_ENV, BASE_CATALOG_FETCH);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.overall_status, "partial_outage");
  assert.equal(data.models.length, 2);
});

test("get_integration_snippet includes staging base URL and mandatory User-Agent", async () => {
  const res = await getIntegrationSnippetHandler(
    makeRequest({ model_id: "swiss-ai/apertus-v1.5-70b", language: "python_openai", streaming: true }),
    makeContext(),
    TEST_ENV
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.match(data.snippet, /https:\/\/api\.ai-staging\.chat\/v1/);
  assert.match(data.snippet, /User-Agent/);
  assert.match(data.snippet, /stream=True/);
});

// ============================================================================
// 4. Billing & Agentic Top-Up Tools
// ============================================================================

test("get_account_balance, get_usage_summary, get_billing_history, and get_payment_setup_url", async () => {
  const billingFetch = makeMockFetch({
    "/api/v1/wallets?external_customer_id=": () =>
      new Response(JSON.stringify({ wallets: [{ lago_id: "w_1", status: "active", currency: "USD", credits_balance: "15.50", credits_ongoing_balance: "15.50" }] })),
    "/api/v1/customers/user-uuid-1/portal_url": () =>
      new Response(JSON.stringify({ customer: { portal_url: "https://lago.ai-staging.chat/portal/123" } })),
    "/api/v1/customers/user-uuid-1/checkout_url": () =>
      new Response(JSON.stringify({ customer: { checkout_url: "https://checkout.stripe.com/test_123" } })),
    "/api/v1/customers/user-uuid-1/current_usage": () =>
      new Response(JSON.stringify({ customer_usage: { total_amount_cents: 120, charges_usage: [] } })),
    "/api/v1/customers/user-uuid-1": () =>
      new Response(JSON.stringify({ customer: { billing_configuration: { provider_customer_id: "cus_123" } } })),
    "api.stripe.com/v1/customers/cus_123/payment_methods": () =>
      new Response(JSON.stringify({ data: [{ card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2028 } }] })),
    "/api/v1/wallets/w_1/wallet_transactions": () =>
      new Response(JSON.stringify({ wallet_transactions: [{ lago_id: "tx_1", amount: "10.00", status: "settled" }] })),
    "/api/v1/invoices": () =>
      new Response(JSON.stringify({ invoices: [{ lago_id: "inv_1", number: "INV-001", total_amount_cents: 1000, payment_status: "succeeded", file_url: "https://lago.ai-staging.chat/inv.pdf" }] })),
  });

  const authOpts = { user: { sub: "user-uuid-1", data: {} }, headers: { Authorization: "Bearer zpka_key_1" } };

  const balRes = await getAccountBalanceHandler(makeRequest({}, authOpts), makeContext(), TEST_ENV, billingFetch);
  assert.equal(balRes.status, 200);
  const bal = await balRes.json();
  assert.equal(bal.ongoing_balance, 15.5);
  assert.equal(bal.has_payment_method, true);
  assert.equal(bal.payment_method_summary.last4, "4242");
  assert.equal(bal.agentic_topup_enabled, true);

  const usageRes = await getUsageSummaryHandler(makeRequest({}, authOpts), makeContext(), TEST_ENV, billingFetch);
  assert.equal(usageRes.status, 200);
  assert.equal((await usageRes.json()).usage.total_amount_cents, 120);

  const histRes = await getBillingHistoryHandler(makeRequest({ type: "all" }, authOpts), makeContext(), TEST_ENV, billingFetch);
  assert.equal(histRes.status, 200);
  const hist = await histRes.json();
  assert.equal(hist.wallet_transactions.length, 1);
  assert.equal(hist.invoices[0].number, "INV-001");

  const setupRes = await getPaymentSetupUrlHandler(makeRequest({}, authOpts), makeContext(), TEST_ENV, billingFetch);
  assert.equal(setupRes.status, 200);
  assert.match((await setupRes.json()).checkout_url, /checkout\.stripe\.com/);
});

test("top_up_credits enforces idempotency, cooldown, card-on-file, and per-key disable", async () => {
  resetTopupSafetyState();
  let lagoTopupCalls = 0;

  const topupFetch = makeMockFetch({
    "/api/v1/customers/user-topup-1/checkout_url": () =>
      new Response(JSON.stringify({ customer: { checkout_url: "https://checkout.stripe.com/setup" } })),
    "/api/v1/customers/user-topup-1": () =>
      new Response(JSON.stringify({ customer: { billing_configuration: { provider_customer_id: "cus_topup" } } })),
    "api.stripe.com/v1/customers/cus_topup/payment_methods": () =>
      new Response(JSON.stringify({ data: [{ card: { brand: "visa", last4: "4242" } }] })),
    "/api/v1/wallets?external_customer_id=user-topup-1": () =>
      new Response(JSON.stringify({ wallets: [{ lago_id: "w_topup", status: "active", credits_ongoing_balance: "2.00" }] })),
    "/api/v1/wallet_transactions": () => {
      lagoTopupCalls++;
      return new Response(JSON.stringify({ wallet_transactions: [{ lago_id: "tx_topup_1", status: "settled" }] }));
    },
  });

  const authOpts = { user: { sub: "user-topup-1", data: {} }, headers: { Authorization: "Bearer zpka_topup_key" } };

  // 1. Successful top-up
  const res1 = await topUpCreditsHandler(
    makeRequest({ amount_usd: 20, idempotency_key: "idem-key-0001", reason: "low balance" }, authOpts),
    makeContext(),
    TEST_ENV,
    topupFetch
  );
  assert.equal(res1.status, 200);
  const d1 = await res1.json();
  assert.equal(d1.transaction_id, "tx_topup_1");
  assert.equal(d1.estimated_new_balance_usd, 22);
  assert.equal(lagoTopupCalls, 1);

  // 2. Idempotent replay with same key does NOT charge again
  const res2 = await topUpCreditsHandler(
    makeRequest({ amount_usd: 20, idempotency_key: "idem-key-0001" }, authOpts),
    makeContext(),
    TEST_ENV,
    topupFetch
  );
  assert.equal(res2.status, 200);
  assert.equal((await res2.json()).idempotent_replay, true);
  assert.equal(lagoTopupCalls, 1);

  // 3. New key immediately hits cooldown (429)
  const res3 = await topUpCreditsHandler(
    makeRequest({ amount_usd: 10, idempotency_key: "idem-key-0002" }, authOpts),
    makeContext(),
    TEST_ENV,
    topupFetch
  );
  assert.equal(res3.status, 429);
  assert.equal((await res3.json()).error.type, "cooldown_active");

  // 4. Per-key disabled returns 403
  const keyHash = await hashApiKey("zpka_disabled_key");
  const res4 = await topUpCreditsHandler(
    makeRequest(
      { amount_usd: 10, idempotency_key: "idem-key-0003" },
      { user: { sub: "user-topup-2", data: { topupDisabledKeys: [keyHash] } }, headers: { Authorization: "Bearer zpka_disabled_key" } }
    ),
    makeContext(),
    TEST_ENV,
    topupFetch
  );
  assert.equal(res4.status, 403);
  assert.equal((await res4.json()).error.type, "topup_disabled_for_key");

  // 5. No card on file returns 402 + checkout_url
  const noCardFetch = makeMockFetch({
    "/api/v1/customers/user-nocard/checkout_url": () =>
      new Response(JSON.stringify({ customer: { checkout_url: "https://checkout.stripe.com/add_card" } })),
    "/api/v1/customers/user-nocard": () =>
      new Response(JSON.stringify({ customer: { billing_configuration: { provider_customer_id: "cus_none" } } })),
    "api.stripe.com/v1/customers/cus_none/payment_methods": () =>
      new Response(JSON.stringify({ data: [] })),
  });
  const res5 = await topUpCreditsHandler(
    makeRequest({ amount_usd: 10, idempotency_key: "idem-key-0004" }, { user: { sub: "user-nocard", data: {} } }),
    makeContext(),
    TEST_ENV,
    noCardFetch
  );
  assert.equal(res5.status, 402);
  const d5 = await res5.json();
  assert.equal(d5.error.type, "payment_method_required");
  assert.equal(d5.error.checkout_url, "https://checkout.stripe.com/add_card");
});

// ============================================================================
// 5. Inference Tool
// ============================================================================

test("run_chat_completion caps max_tokens, forwards billing headers, and blocks empty wallets", async () => {
  let capturedBody: any = null;
  let capturedHeaders: Record<string, string> = {};

  const okFetch = makeMockFetch({
    "/api/v1/wallets": () =>
      new Response(JSON.stringify({ wallets: [{ lago_id: "w1", status: "active", credits_ongoing_balance: "5.00" }] })),
    "/v1/chat/completions": async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      capturedHeaders = init?.headers as Record<string, string>;
      return new Response(
        JSON.stringify({
          id: "chatcmpl-123",
          model: "swiss-ai/apertus-v1.5-8b",
          choices: [{ message: { content: "Grüezi!" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        })
      );
    },
  });

  const res = await runChatCompletionHandler(
    makeRequest(
      { model: "swiss-ai/apertus-v1.5-8b", messages: [{ role: "user", content: "Hi" }], max_tokens: 99999 },
      { user: { sub: "user-inf-1" } }
    ),
    makeContext(),
    TEST_ENV,
    okFetch
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.content, "Grüezi!");
  assert.equal(capturedBody.max_tokens, 4096);
  assert.equal(capturedHeaders["x-zuplo-user-id"], "user-inf-1");

  const emptyWalletFetch = makeMockFetch({
    "/api/v1/wallets": () =>
      new Response(JSON.stringify({ wallets: [{ lago_id: "w1", status: "active", credits_ongoing_balance: "0.00" }] })),
  });
  const blocked = await runChatCompletionHandler(
    makeRequest({ model: "swiss-ai/apertus-v1.5-8b", messages: [{ role: "user", content: "Hi" }] }, { user: { sub: "user-broke" } }),
    makeContext(),
    TEST_ENV,
    emptyWalletFetch
  );
  assert.equal(blocked.status, 402);
});

// ============================================================================
// 6. Resources & Prompts
// ============================================================================

test("MCP resources and prompts return valid payloads", async () => {
  const modelsRes = await modelsResourceHandler(makeRequest({}, { method: "GET" }), makeContext(), TEST_ENV, BASE_CATALOG_FETCH);
  assert.equal(modelsRes.status, 200);
  assert.equal((await modelsRes.json()).models.length, 2);

  const statusRes = await statusResourceHandler(makeRequest({}, { method: "GET" }), makeContext(), TEST_ENV, BASE_CATALOG_FETCH);
  assert.equal(statusRes.status, 200);

  const docsRes = await llmsDocsResourceHandler(makeRequest({}, { method: "GET" }), makeContext(), TEST_ENV);
  assert.equal(docsRes.status, 200);
  assert.match(await docsRes.text(), /https:\/\/api\.ai-staging\.chat\/v1/);

  for (const handler of [recommendModelPromptHandler, integratePublicAiPromptHandler, checkBillingAndTopupPromptHandler]) {
    const pRes = await handler(makeRequest({}), makeContext());
    assert.equal(pRes.status, 200);
    const pJson = await pRes.json();
    assert.ok(Array.isArray(pJson.messages) && pJson.messages.length > 0);
  }
});
