import { ZuploContext, ZuploRequest } from "@zuplo/runtime";
import { fetchEnrichedCatalog } from "./discovery";
import { McpEnv, getPublicApiBase, getStatusApiBase, jsonResponse } from "./utils";

async function safeParseBody(request: Request): Promise<Record<string, any>> {
  try {
    const text = await request.text();
    if (!text.trim()) return {};
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return {};
  }
}

// ============================================================================
// MCP RESOURCES (GET)
// ============================================================================

export async function modelsResourceHandler(
  _request: ZuploRequest,
  _context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const catalog = await fetchEnrichedCatalog(envOverride, fetchFn);
  if (!catalog.ok) {
    return jsonResponse({ error: catalog.error }, 502);
  }
  return jsonResponse({
    api_base_url: `${getPublicApiBase(envOverride)}/v1`,
    updated_at: new Date().toISOString(),
    models: catalog.models,
  });
}

export async function statusResourceHandler(
  _request: ZuploRequest,
  _context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  try {
    const res = await fetchFn(`${getStatusApiBase(envOverride)}/api/metrics?source=publicai_router`);
    if (!res.ok) return jsonResponse({ overall_status: "unknown", items: [] });
    const data = await res.json();
    return jsonResponse(data);
  } catch {
    return jsonResponse({ overall_status: "unknown", items: [] });
  }
}

export async function llmsDocsResourceHandler(
  _request: ZuploRequest,
  _context: ZuploContext,
  envOverride?: McpEnv
): Promise<Response> {
  const apiBase = getPublicApiBase(envOverride);
  const md = `# Public AI Developer API Quick Reference

- **Base URL:** \`${apiBase}/v1\`
- **Authentication:** \`Authorization: Bearer <PUBLICAI_API_KEY>\`
- **Required Header:** \`User-Agent: <YourApp/1.0>\` (required on all API requests)
- **OpenAI Compatibility:** Works with the official OpenAI Python/TypeScript SDKs, LiteLLM, and Vercel AI SDK by setting \`base_url\` to \`${apiBase}/v1\`.

## Key Endpoints
- \`GET ${apiBase}/v1/models\` — List active models with pricing ($/1M tokens) and context length
- \`POST ${apiBase}/v1/chat/completions\` — OpenAI-compatible chat completions (streaming supported)
- \`POST ${apiBase}/v1/completions\` — OpenAI-compatible text completions

## Recommended MCP Tools
- \`list_models\`, \`get_model_details\`, \`get_model_pricing\`, \`get_service_status\`
- \`get_account_balance\`, \`get_usage_summary\`, \`get_billing_history\`, \`top_up_credits\`
- \`run_chat_completion\`, \`get_integration_snippet\`
`;
  return new Response(md, {
    status: 200,
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}

// ============================================================================
// MCP PROMPTS (POST -> { messages: [...] })
// ============================================================================

export async function recommendModelPromptHandler(
  request: ZuploRequest,
  _context: ZuploContext
): Promise<Response> {
  const args = await safeParseBody(request);
  const useCase = args.use_case || "general-purpose chat";
  const languages = args.languages || "any";
  const budget = args.budget_sensitivity || "balanced";

  return jsonResponse({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Recommend the best Public AI model for this use case: "${useCase}" (languages: ${languages}, budget sensitivity: ${budget}).\n\nSteps:\n1. Call list_models (with only_operational=true) to see available models, pricing, and context lengths.\n2. Call get_model_details for the top 2-3 candidates to inspect their Hugging Face license, supported languages, and live TTFT.\n3. Present a clear recommendation with estimated cost per 1M tokens and an integration snippet.`,
        },
      },
    ],
  });
}

export async function integratePublicAiPromptHandler(
  request: ZuploRequest,
  _context: ZuploContext
): Promise<Response> {
  const args = await safeParseBody(request);
  const language = args.language || "python_openai";
  const modelId = args.model_id || "swiss-ai/apertus-v1.5-8b";

  return jsonResponse({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Help me integrate Public AI's OpenAI-compatible inference API into my project using ${language} with model "${modelId}".\n\nSteps:\n1. Call get_integration_snippet(model_id="${modelId}", language="${language}").\n2. Verify the model is operational via get_service_status(model_id="${modelId}").\n3. Make sure the code sets the mandatory User-Agent header and reads PUBLICAI_API_KEY from environment variables.`,
        },
      },
    ],
  });
}

export async function checkBillingAndTopupPromptHandler(
  request: ZuploRequest,
  _context: ZuploContext
): Promise<Response> {
  const args = await safeParseBody(request);
  const minBalance = args.min_balance_usd ?? 5;

  return jsonResponse({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Check my Public AI account balance and current-period usage.\n\nSteps:\n1. Call get_account_balance and get_usage_summary.\n2. Summarize remaining credits, card-on-file status, and current spend.\n3. If my balance is below $${minBalance} and a payment method is on file, propose a top_up_credits call with a fresh UUID idempotency_key (or provide get_payment_setup_url if no card is saved).`,
        },
      },
    ],
  });
}
