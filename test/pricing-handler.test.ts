import test from "node:test";
import assert from "node:assert/strict";
import pricingHandler, { sanitizePricingData } from "../modules/pricing-handler.ts";

function makeContext() {
  return {
    log: { info: () => {}, error: () => {}, warn: () => {} },
  } as any;
}

test("sanitizePricingData strips internal fields, filters to api access group, and deduplicates by model_name", () => {
  const raw = {
    data: [
      {
        model_name: "swiss-ai/apertus-v1.5-70b",
        litellm_params: {
          api_base: "https://api.infomaniak.com/1/ai/12345/openai/v1",
          model: "openai/swiss-ai/apertus-70b",
          ssl_verify: false,
        },
        model_info: {
          id: "internal-deployment-1",
          access_groups: ["api", "chat"],
          access_via_team_ids: ["team-uuid-123"],
          input_cost_per_token: 0.0000002,
          output_cost_per_token: 0.0000008,
          litellm_provider: "openai",
        },
      },
      {
        model_name: "swiss-ai/apertus-v1.5-70b",
        litellm_params: {
          api_base: "https://api.blablador.fz-juelich.de/v1",
          ssl_verify: false,
        },
        model_info: {
          id: "internal-deployment-2",
          access_groups: ["api"],
          input_cost_per_token: 0.0000002,
          output_cost_per_token: 0.0000008,
        },
      },
      {
        model_name: "internal/alpha-only-model",
        litellm_params: {
          api_base: "https://private.internal/v1",
        },
        model_info: {
          access_groups: ["alpha-private"],
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
      },
      {
        model_name: "chat/chat-only-model",
        model_info: {
          access_groups: ["chat"],
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
      },
    ],
  };

  const result = sanitizePricingData(raw);
  assert.deepEqual(result, {
    data: [
      {
        model_name: "swiss-ai/apertus-v1.5-70b",
        model_info: {
          input_cost_per_token: 0.0000002,
          output_cost_per_token: 0.0000008,
        },
      },
    ],
  });
});

test("pricingHandler returns sanitized JSON with Cache-Control header", async (t) => {
  const originalFetch = global.fetch;
  global.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [
        {
          model_name: "allenai/Olmo-3-7B-Instruct",
          litellm_params: { api_base: "https://secret-upstream.example/v1" },
          model_info: {
            access_groups: ["api"],
            access_via_team_ids: ["team-uuid"],
            input_cost_per_token: 0.0000001,
            output_cost_per_token: 0.0000002,
          },
        },
      ],
    }),
  })) as any;

  t.after(() => {
    global.fetch = originalFetch;
  });

  const res = await pricingHandler({} as any, makeContext());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=60");
  assert.equal(res.headers.get("Content-Type"), "application/json");

  const body = await res.json();
  assert.deepEqual(body, {
    data: [
      {
        model_name: "allenai/Olmo-3-7B-Instruct",
        model_info: {
          input_cost_per_token: 0.0000001,
          output_cost_per_token: 0.0000002,
        },
      },
    ],
  });
});
