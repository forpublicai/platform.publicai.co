import { ZuploContext, ZuploRequest } from "@zuplo/runtime";
import { withOriginHeaders } from "../origin-headers";
import {
  McpEnv,
  errorResponse,
  fetchHuggingFaceMetadata,
  getEnv,
  getLitellmBase,
  getPublicApiBase,
  getStatusApiBase,
  inferHuggingFaceRepo,
  jsonResponse,
  parseNumber,
  roundPrice,
} from "./utils";

interface LiteLLMModelListItem {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
}

interface LiteLLMModelInfoItem {
  model_name: string;
  litellm_params?: {
    model?: string;
    supports_vision?: boolean;
    max_tokens?: number;
  };
  model_info?: {
    input_cost_per_token?: number | string;
    output_cost_per_token?: number | string;
    max_input_tokens?: number;
    max_tokens?: number;
    supports_vision?: boolean;
    supports_function_calling?: boolean;
    supports_reasoning?: boolean;
    huggingface_repo?: string;
    access_groups?: string[];
    deprecation?: {
      sunset_date?: string;
      replacement?: string;
    };
  };
}

interface StatusMetricItem {
  modelName?: string;
  title?: string;
  status?: string;
  isOperational?: boolean;
  uptimePercentage?: number;
  currentLatency?: number | null;
  avgLatency?: number | null;
  historyData?: unknown[];
}

export interface EnrichedModel {
  id: string;
  owned_by: string;
  pricing?: {
    input_per_1m_usd: number;
    output_per_1m_usd: number;
  };
  context_length?: number;
  max_output_tokens?: number;
  capabilities: string[];
  status: string;
  is_operational?: boolean;
  uptime_30d_pct?: number;
  current_ttft_ms?: number | null;
  avg_ttft_ms?: number | null;
  huggingface_repo?: string;
  deprecation?: {
    sunset_date?: string;
    replacement?: string;
  };
}

async function fetchStatusMap(
  env?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<{ map: Map<string, StatusMetricItem>; rawItems: StatusMetricItem[]; fetchedAt?: string }> {
  const map = new Map<string, StatusMetricItem>();
  try {
    const res = await fetchFn(`${getStatusApiBase(env)}/api/metrics?source=publicai_router`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return { map, rawItems: [] };
    const data = (await res.json()) as { items?: StatusMetricItem[]; fetchedAt?: string };
    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      const key = (item.modelName || item.title || "").toLowerCase();
      if (key) map.set(key, item);
    }
    return { map, rawItems: items, fetchedAt: data.fetchedAt };
  } catch {
    return { map, rawItems: [] };
  }
}

export async function fetchEnrichedCatalog(
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: true; models: EnrichedModel[]; infoMap: Map<string, LiteLLMModelInfoItem> } | { ok: false; status: number; error: string }> {
  const env = getEnv(envOverride);
  const litellmBase = getLitellmBase(env);
  const headers = withOriginHeaders(
    {
      Authorization: `Bearer ${env.LITELLM_PRICING_KEY || ""}`,
      "Content-Type": "application/json",
    },
    env.PUBLICAI_ORIGIN_SECRET
  );

  const [modelsRes, infoRes, statusResult] = await Promise.all([
    fetchFn(`${litellmBase}/v1/models`, { method: "GET", headers }),
    fetchFn(`${litellmBase}/v1/model/info`, { method: "GET", headers }),
    fetchStatusMap(env, fetchFn),
  ]);

  if (!modelsRes.ok) {
    return { ok: false, status: modelsRes.status, error: `Failed to fetch models (${modelsRes.status})` };
  }

  const modelsJson = (await modelsRes.json()) as { data?: LiteLLMModelListItem[] };
  const infoMap = new Map<string, LiteLLMModelInfoItem>();
  if (infoRes.ok) {
    const infoJson = (await infoRes.json()) as { data?: LiteLLMModelInfoItem[] };
    for (const entry of infoJson.data || []) {
      if (!infoMap.has(entry.model_name)) {
        infoMap.set(entry.model_name, entry);
      }
    }
  }

  const models: EnrichedModel[] = (modelsJson.data || []).map((m) => {
    const infoEntry = infoMap.get(m.id);
    const mi = infoEntry?.model_info;
    const lp = infoEntry?.litellm_params;
    const ownedBy = m.id.includes("/") ? m.id.split("/")[0] : m.owned_by || "publicai";

    const inPerTok = parseNumber(mi?.input_cost_per_token);
    const outPerTok = parseNumber(mi?.output_cost_per_token);
    const pricing =
      inPerTok !== undefined && outPerTok !== undefined
        ? {
            input_per_1m_usd: roundPrice(inPerTok * 1_000_000),
            output_per_1m_usd: roundPrice(outPerTok * 1_000_000),
          }
        : undefined;

    const capabilities: string[] = ["chat"];
    if (mi?.supports_vision || lp?.supports_vision) capabilities.push("vision");
    if (mi?.supports_function_calling) capabilities.push("tools");
    if (mi?.supports_reasoning || m.id.toLowerCase().includes("think")) capabilities.push("reasoning");

    const statusEntry = statusResult.map.get(m.id.toLowerCase());
    const hfRepo = inferHuggingFaceRepo(m.id, mi as Record<string, any> | undefined, lp?.model);

    return {
      id: m.id,
      owned_by: ownedBy,
      ...(pricing ? { pricing } : {}),
      ...(mi?.max_input_tokens || mi?.max_tokens ? { context_length: mi.max_input_tokens || mi.max_tokens } : {}),
      ...(lp?.max_tokens || mi?.max_tokens ? { max_output_tokens: lp?.max_tokens || mi?.max_tokens } : {}),
      capabilities,
      status: statusEntry?.status || "unknown",
      ...(typeof statusEntry?.isOperational === "boolean" ? { is_operational: statusEntry.isOperational } : {}),
      ...(typeof statusEntry?.uptimePercentage === "number" ? { uptime_30d_pct: statusEntry.uptimePercentage } : {}),
      ...(statusEntry?.currentLatency !== undefined ? { current_ttft_ms: statusEntry.currentLatency } : {}),
      ...(statusEntry?.avgLatency !== undefined ? { avg_ttft_ms: statusEntry.avgLatency } : {}),
      ...(hfRepo ? { huggingface_repo: hfRepo } : {}),
      ...(mi?.deprecation ? { deprecation: mi.deprecation } : {}),
    };
  });

  return { ok: true, models, infoMap };
}

async function safeParseBody(request: Request): Promise<Record<string, any>> {
  try {
    const text = await request.text();
    if (!text.trim()) return {};
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return {};
  }
}

export async function listModelsHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const args = await safeParseBody(request);
  const catalog = await fetchEnrichedCatalog(envOverride, fetchFn);
  if (!catalog.ok) {
    context.log.error(catalog.error);
    return errorResponse(catalog.error, "api_error", catalog.status >= 500 ? 502 : catalog.status);
  }

  let models = catalog.models;
  if (typeof args.provider === "string" && args.provider.trim()) {
    const p = args.provider.trim().toLowerCase();
    models = models.filter((m) => m.owned_by.toLowerCase() === p);
  }
  if (typeof args.search === "string" && args.search.trim()) {
    const q = args.search.trim().toLowerCase();
    models = models.filter(
      (m) => m.id.toLowerCase().includes(q) || m.owned_by.toLowerCase().includes(q)
    );
  }
  if (typeof args.capability === "string" && args.capability.trim()) {
    const cap = args.capability.trim().toLowerCase();
    models = models.filter((m) => m.capabilities.includes(cap));
  }
  if (typeof args.max_input_price_per_million === "number") {
    models = models.filter(
      (m) => m.pricing && m.pricing.input_per_1m_usd <= args.max_input_price_per_million
    );
  }
  if (typeof args.min_context_length === "number") {
    models = models.filter(
      (m) => typeof m.context_length === "number" && m.context_length >= args.min_context_length
    );
  }
  if (args.only_operational === true) {
    models = models.filter((m) => m.is_operational === true || m.status === "operational");
  }

  return jsonResponse({
    count: models.length,
    api_base_url: `${getPublicApiBase(envOverride)}/v1`,
    models,
  });
}

export async function getModelDetailsHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const args = await safeParseBody(request);
  const modelId = typeof args.model_id === "string" ? args.model_id.trim() : "";
  if (!modelId) {
    return errorResponse("model_id is required", "validation_error", 400);
  }

  const catalog = await fetchEnrichedCatalog(envOverride, fetchFn);
  if (!catalog.ok) {
    context.log.error(catalog.error);
    return errorResponse(catalog.error, "api_error", 502);
  }

  const model = catalog.models.find((m) => m.id.toLowerCase() === modelId.toLowerCase());
  if (!model) {
    return errorResponse(`Model '${modelId}' not found in Public AI catalog`, "not_found", 404);
  }

  const hfMetadata = model.huggingface_repo
    ? await fetchHuggingFaceMetadata(
        model.huggingface_repo,
        args.include_hf_readme === true,
        envOverride,
        fetchFn
      )
    : null;

  return jsonResponse({
    ...model,
    endpoint: `${getPublicApiBase(envOverride)}/v1/chat/completions`,
    huggingface: hfMetadata,
  });
}

export async function getModelPricingHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const args = await safeParseBody(request);
  const catalog = await fetchEnrichedCatalog(envOverride, fetchFn);
  if (!catalog.ok) {
    context.log.error(catalog.error);
    return errorResponse(catalog.error, "api_error", 502);
  }

  let models = catalog.models;
  if (Array.isArray(args.model_ids) && args.model_ids.length > 0) {
    const set = new Set(args.model_ids.map((id: unknown) => String(id).toLowerCase()));
    models = models.filter((m) => set.has(m.id.toLowerCase()));
  }

  const estIn = typeof args.estimated_input_tokens === "number" ? args.estimated_input_tokens : undefined;
  const estOut = typeof args.estimated_output_tokens === "number" ? args.estimated_output_tokens : undefined;

  const pricing = models.map((m) => {
    let estimated_cost_usd: number | undefined;
    if (m.pricing && (estIn !== undefined || estOut !== undefined)) {
      const inCost = ((estIn ?? 0) / 1_000_000) * m.pricing.input_per_1m_usd;
      const outCost = ((estOut ?? 0) / 1_000_000) * m.pricing.output_per_1m_usd;
      estimated_cost_usd = roundPrice(inCost + outCost);
    }
    return {
      model_id: m.id,
      currency: "USD",
      input_per_1m_usd: m.pricing?.input_per_1m_usd ?? null,
      output_per_1m_usd: m.pricing?.output_per_1m_usd ?? null,
      ...(estimated_cost_usd !== undefined ? { estimated_cost_usd } : {}),
    };
  });

  return jsonResponse({
    currency: "USD",
    unit: "per_1m_tokens",
    count: pricing.length,
    pricing,
  });
}

export async function getServiceStatusHandler(
  request: ZuploRequest,
  _context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const args = await safeParseBody(request);
  const { rawItems, fetchedAt } = await fetchStatusMap(envOverride, fetchFn);

  let items = rawItems;
  if (typeof args.model_id === "string" && args.model_id.trim()) {
    const target = args.model_id.trim().toLowerCase();
    items = items.filter(
      (i) =>
        (i.modelName || "").toLowerCase() === target ||
        (i.title || "").toLowerCase() === target
    );
  }

  const includeHistory = args.include_history === true;
  const formatted = items.map((i) => ({
    model_id: i.modelName || i.title || "unknown",
    status: i.status || "unknown",
    is_operational: i.isOperational ?? null,
    uptime_30d_pct: i.uptimePercentage ?? null,
    current_ttft_ms: i.currentLatency ?? null,
    avg_ttft_ms: i.avgLatency ?? null,
    ...(includeHistory && i.historyData ? { history: i.historyData } : {}),
  }));

  const downCount = formatted.filter((f) => f.is_operational === false).length;
  const overall_status =
    formatted.length === 0
      ? "unknown"
      : downCount === 0
        ? "operational"
        : downCount === formatted.length
          ? "major_outage"
          : "partial_outage";

  return jsonResponse({
    overall_status,
    fetched_at: fetchedAt || new Date().toISOString(),
    models: formatted,
  });
}

export async function getIntegrationSnippetHandler(
  request: ZuploRequest,
  _context: ZuploContext,
  envOverride?: McpEnv
): Promise<Response> {
  const args = await safeParseBody(request);
  const modelId = typeof args.model_id === "string" && args.model_id.trim()
    ? args.model_id.trim()
    : "swiss-ai/apertus-v1.5-8b";
  const language = typeof args.language === "string" ? args.language : "python_openai";
  const streaming = args.streaming === true;
  const baseUrl = `${getPublicApiBase(envOverride)}/v1`;

  let snippet = "";
  switch (language) {
    case "curl":
      snippet = `curl -X POST ${baseUrl}/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer $PUBLICAI_API_KEY" \\
  -H "User-Agent: MyApp/1.0" \\
  -d '{
    "model": "${modelId}",
    "stream": ${streaming},
    "messages": [
      {"role": "user", "content": "Hello from Public AI!"}
    ]
  }'`;
      break;
    case "python_openai":
      snippet = `import os
from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}",
    api_key=os.environ["PUBLICAI_API_KEY"],
    default_headers={"User-Agent": "MyApp/1.0"},
)

response = client.chat.completions.create(
    model="${modelId}",
    stream=${streaming ? "True" : "False"},
    messages=[{"role": "user", "content": "Hello from Public AI!"}],
)
${streaming ? 'for chunk in response:\n    print(chunk.choices[0].delta.content or "", end="", flush=True)' : "print(response.choices[0].message.content)"}`;
      break;
    case "typescript_openai":
      snippet = `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${baseUrl}",
  apiKey: process.env.PUBLICAI_API_KEY,
  defaultHeaders: { "User-Agent": "MyApp/1.0" },
});

const response = await client.chat.completions.create({
  model: "${modelId}",
  stream: ${streaming},
  messages: [{ role: "user", content: "Hello from Public AI!" }],
});
${streaming ? 'for await (const chunk of response) {\n  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");\n}' : "console.log(response.choices[0]?.message?.content);"}`;
      break;
    case "litellm":
      snippet = `import os
from litellm import completion

response = completion(
    model="openai/${modelId}",
    api_base="${baseUrl}",
    api_key=os.environ["PUBLICAI_API_KEY"],
    extra_headers={"User-Agent": "MyApp/1.0"},
    stream=${streaming ? "True" : "False"},
    messages=[{"role": "user", "content": "Hello from Public AI!"}],
)`;
      break;
    case "vercel_ai_sdk":
      snippet = `import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { ${streaming ? "streamText" : "generateText"} } from "ai";

const publicai = createOpenAICompatible({
  name: "publicai",
  baseURL: "${baseUrl}",
  apiKey: process.env.PUBLICAI_API_KEY,
  headers: { "User-Agent": "MyApp/1.0" },
});

const result = await ${streaming ? "streamText" : "generateText"}({
  model: publicai("${modelId}"),
  prompt: "Hello from Public AI!",
});`;
      break;
    default:
      return errorResponse(
        `Unsupported language '${language}'. Use one of: curl, python_openai, typescript_openai, litellm, vercel_ai_sdk`,
        "validation_error",
        400
      );
  }

  return jsonResponse({
    language,
    model_id: modelId,
    base_url: baseUrl,
    required_headers: ["Authorization: Bearer <PUBLICAI_API_KEY>", "User-Agent: <YourApp/Version>"],
    snippet,
  });
}
