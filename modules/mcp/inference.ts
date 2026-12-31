import { ZuploContext, ZuploRequest } from "@zuplo/runtime";
import { withOriginHeaders } from "../origin-headers";
import {
  McpEnv,
  errorResponse,
  getEnv,
  getLagoBase,
  getLitellmBase,
  jsonResponse,
  parseNumber,
  resolveUserIdentity,
  roundPrice,
} from "./utils";

const MAX_MCP_TOKENS = 4096;

async function safeParseBody(request: Request): Promise<Record<string, any>> {
  try {
    const text = await request.text();
    if (!text.trim()) return {};
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return {};
  }
}

/**
 * Lightweight chat completion tool over MCP.
 * Capped at 4096 output tokens to avoid MCP HTTP transport timeouts.
 * Production / streaming traffic should call https://api.ai-staging.chat/v1/chat/completions directly.
 */
export async function runChatCompletionHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const env = getEnv(envOverride);
  const resolved = await resolveUserIdentity(request, context, env, fetchFn);
  if (!resolved.ok) return resolved.response;

  const args = await safeParseBody(request);
  const model = typeof args.model === "string" ? args.model.trim() : "";
  const messages = Array.isArray(args.messages) ? args.messages : [];

  if (!model) {
    return errorResponse("model is required", "validation_error", 400);
  }
  if (messages.length === 0) {
    return errorResponse("messages must be a non-empty array", "validation_error", 400);
  }

  const requestedMax = parseNumber(args.max_tokens);
  const maxTokens = requestedMax !== undefined
    ? Math.min(MAX_MCP_TOKENS, Math.max(1, Math.floor(requestedMax)))
    : 1024;

  const temperature = parseNumber(args.temperature);
  const { userId } = resolved.identity;

  // Pre-flight Lago wallet balance check
  if (env.LAGO_API_KEY) {
    try {
      const walletRes = await fetchFn(
        `${getLagoBase(env)}/api/v1/wallets?external_customer_id=${encodeURIComponent(userId)}`,
        {
          method: "GET",
          headers: withOriginHeaders(
            {
              Authorization: `Bearer ${env.LAGO_API_KEY}`,
              "Content-Type": "application/json",
            },
            env.PUBLICAI_ORIGIN_SECRET
          ),
        }
      );
      if (walletRes.ok) {
        const walletJson = (await walletRes.json()) as { wallets?: Array<Record<string, any>> };
        const active = (walletJson.wallets || []).find((w) => w.status === "active");
        const balance = parseNumber(active?.credits_ongoing_balance);
        if (balance !== undefined && balance <= 0) {
          return errorResponse(
            "Insufficient wallet balance. Call top_up_credits or add funds in the billing portal.",
            "insufficient_balance",
            402,
            { current_balance_usd: balance }
          );
        }
      }
    } catch (err) {
      context.log.warn(`Pre-flight wallet check skipped due to error: ${err}`);
    }
  }

  const litellmPayload: Record<string, unknown> = {
    model,
    messages,
    max_tokens: maxTokens,
    stream: false,
    user: userId,
    ...(temperature !== undefined ? { temperature } : {}),
  };

  const res = await fetchFn(`${getLitellmBase(env)}/v1/chat/completions`, {
    method: "POST",
    headers: withOriginHeaders(
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.LITELLM_DEVELOPER_API_KEY || ""}`,
        "x-zuplo-user-id": userId,
        "x-zuplo-subscription-id": userId,
      },
      env.PUBLICAI_ORIGIN_SECRET
    ),
    body: JSON.stringify(litellmPayload),
  });

  if (!res.ok) {
    const errText = await res.text();
    context.log.error(`LiteLLM completion error (${res.status}): ${errText}`);
    return errorResponse(
      `Inference request failed (${res.status})`,
      "inference_error",
      res.status >= 500 ? 502 : res.status
    );
  }

  const data = (await res.json()) as {
    id?: string;
    model?: string;
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };

  const choice = data.choices?.[0];
  return jsonResponse({
    id: data.id || null,
    model: data.model || model,
    content: choice?.message?.content ?? "",
    finish_reason: choice?.finish_reason || null,
    usage: data.usage || null,
    note: "MCP run_chat_completion is capped at 4096 tokens for testing/short tasks. Use POST /v1/chat/completions directly for production or streaming workloads.",
  });
}
