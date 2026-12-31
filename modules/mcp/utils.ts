import { ZuploContext, ZuploRequest, environment } from "@zuplo/runtime";

export interface McpEnv {
  LITELLM_API_BASE?: string;
  LITELLM_PRICING_KEY?: string;
  LITELLM_DEVELOPER_API_KEY?: string;
  STATUS_API_BASE?: string;
  PUBLIC_API_BASE?: string;
  LAGO_API_BASE?: string;
  LAGO_API_KEY?: string;
  PUBLICAI_ORIGIN_SECRET?: string;
  STRIPE_API_KEY?: string;
  HF_TOKEN?: string;
  ZP_ACCOUNT_NAME?: string;
  ZP_API_KEY_SERVICE_BUCKET_NAME?: string;
  ZP_DEVELOPER_API_KEY?: string;
  MCP_TOPUP_MIN_USD?: string;
  MCP_TOPUP_MAX_PER_CALL_USD?: string;
  MCP_TOPUP_DAILY_CAP_USD?: string;
  MCP_TOPUP_COOLDOWN_MS?: string;
}

export interface ResolvedIdentity {
  userId: string;
  authType: "api_key" | "jwt";
  consumerMetadata: Record<string, any>;
  keyHash?: string;
}

export interface HuggingFaceMetadata {
  repo_id: string;
  url: string;
  license?: string;
  languages?: string[];
  pipeline_tag?: string;
  architectures?: string[];
  parameter_count?: number;
  downloads_30d?: number;
  likes?: number;
  tags?: string[];
  last_modified?: string;
  readme_excerpt?: string;
}

export function getEnv(override?: McpEnv): McpEnv {
  return override ?? (environment as unknown as McpEnv);
}

export function getLitellmBase(env?: McpEnv): string {
  const e = getEnv(env);
  return (e.LITELLM_API_BASE || "https://api-internal.publicai.co").replace(/\/+$/, "");
}

export function getLagoBase(env?: McpEnv): string {
  const e = getEnv(env);
  return (e.LAGO_API_BASE || "https://lago-api.publicai.co").replace(/\/+$/, "");
}

export function getStatusApiBase(env?: McpEnv): string {
  const e = getEnv(env);
  return (e.STATUS_API_BASE || "https://status.publicai.co").replace(/\/+$/, "");
}

export function getPublicApiBase(env?: McpEnv): string {
  const e = getEnv(env);
  return (e.PUBLIC_API_BASE || "https://api.publicai.co").replace(/\/+$/, "");
}

export function jsonResponse(body: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function errorResponse(
  message: string,
  type: string,
  status: number = 400,
  extra?: Record<string, unknown>
): Response {
  return jsonResponse(
    {
      error: {
        message,
        type,
        ...(extra ?? {}),
      },
    },
    status
  );
}

export function roundPrice(price: number): number {
  return Math.round(price * 1_000_000) / 1_000_000;
}

export function parseNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const n = parseFloat(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization") || request.headers.get("Authorization");
  if (!auth) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Returns a short 16-hex-char SHA-256 fingerprint of an API key for per-key
 * allow/deny tracking without ever storing raw API keys.
 */
export async function hashApiKey(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/**
 * Resolves the authenticated caller's Lago external_customer_id (Zuplo consumer UUID)
 * and consumer metadata from either API Key auth or Auth0 JWT auth.
 */
export async function resolveUserIdentity(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: true; identity: ResolvedIdentity } | { ok: false; response: Response }> {
  const env = getEnv(envOverride);
  const rawSub = request.user?.sub;

  if (!rawSub) {
    return {
      ok: false,
      response: errorResponse(
        "Authentication required. Provide an API key or Auth0 Bearer token.",
        "unauthorized",
        401
      ),
    };
  }

  const isAuth0Sub =
    rawSub.startsWith("auth0|") ||
    rawSub.startsWith("google-oauth2|") ||
    rawSub.includes("|");

  if (!isAuth0Sub) {
    const token = extractBearerToken(request);
    const keyHash = token ? await hashApiKey(token) : undefined;
    return {
      ok: true,
      identity: {
        userId: rawSub,
        authType: "api_key",
        consumerMetadata: (request.user?.data as Record<string, any>) || {},
        keyHash,
      },
    };
  }

  // Auth0 JWT: resolve tag.sub -> Zuplo consumer UUID
  try {
    const res = await fetchFn(
      `https://dev.zuplo.com/v1/accounts/${env.ZP_ACCOUNT_NAME}/key-buckets/${env.ZP_API_KEY_SERVICE_BUCKET_NAME}/consumers?tag.sub=${encodeURIComponent(rawSub)}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.ZP_DEVELOPER_API_KEY}`,
        },
      }
    );

    if (!res.ok) {
      context.log.error(`Failed to look up Zuplo consumer for sub ${rawSub}: ${res.status}`);
      return {
        ok: false,
        response: errorResponse("Failed to look up user account", "api_error", 500),
      };
    }

    const consumersData = (await res.json()) as { data?: Array<{ name: string; metadata?: Record<string, any> }> };
    if (!consumersData.data || consumersData.data.length === 0) {
      return {
        ok: false,
        response: errorResponse(
          "No API account found. Create your first API key in the developer portal to enable billing and inference.",
          "api_key_required",
          404
        ),
      };
    }

    const consumer = consumersData.data[0];
    return {
      ok: true,
      identity: {
        userId: consumer.name,
        authType: "jwt",
        consumerMetadata: consumer.metadata || {},
      },
    };
  } catch (err) {
    context.log.error(`Error resolving user identity: ${err}`);
    return {
      ok: false,
      response: errorResponse("Failed to resolve user identity", "server_error", 500),
    };
  }
}

/**
 * Checks whether agentic credit top-up is allowed for the caller.
 * Default-ON unless explicitly disabled at the account level (`agenticTopupEnabled === false`)
 * or for this specific API key (`topupDisabledKeys` includes `keyHash`).
 */
export function isTopupAllowedForCaller(identity: ResolvedIdentity): {
  allowed: boolean;
  reason?: string;
} {
  const meta = identity.consumerMetadata || {};
  if (meta.agenticTopupEnabled === false) {
    return {
      allowed: false,
      reason: "Agentic credit top-ups are disabled for this account.",
    };
  }
  if (
    identity.authType === "api_key" &&
    identity.keyHash &&
    Array.isArray(meta.topupDisabledKeys) &&
    meta.topupDisabledKeys.includes(identity.keyHash)
  ) {
    return {
      allowed: false,
      reason: "Agentic credit top-ups are disabled for this API key.",
    };
  }
  return { allowed: true };
}

/**
 * Infers the Hugging Face repository ID (`<org>/<repo>`) from LiteLLM model metadata.
 * Prefers explicit `model_info.huggingface_repo`, falling back to `litellm_params.model`
 * or `model_name` when it looks like `<org>/<repo>`.
 */
export function inferHuggingFaceRepo(
  modelId: string,
  modelInfo?: Record<string, any>,
  litellmModel?: string
): string | undefined {
  if (typeof modelInfo?.huggingface_repo === "string" && modelInfo.huggingface_repo.includes("/")) {
    return modelInfo.huggingface_repo.trim();
  }
  if (typeof litellmModel === "string") {
    const stripped = litellmModel.replace(/^openai\//i, "").trim();
    const parts = stripped.split("/");
    if (parts.length === 2 && parts[0] && parts[1] && !parts[1].includes(":")) {
      return stripped;
    }
  }
  const idParts = modelId.split("/");
  if (idParts.length === 2 && idParts[0] && idParts[1]) {
    return modelId;
  }
  return undefined;
}

// Bounded in-memory TTL cache for Hugging Face metadata (6 hours)
const HF_CACHE = new Map<string, { data: HuggingFaceMetadata; expiresAt: number }>();
const HF_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const HF_CACHE_MAX_ENTRIES = 200;

export function clearHfCache(): void {
  HF_CACHE.clear();
}

export async function fetchHuggingFaceMetadata(
  repoId: string,
  includeReadme: boolean = false,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<HuggingFaceMetadata | null> {
  const cacheKey = `${repoId}:${includeReadme ? "readme" : "meta"}`;
  const cached = HF_CACHE.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }

  const env = getEnv(envOverride);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (env.HF_TOKEN) {
    headers.Authorization = `Bearer ${env.HF_TOKEN}`;
  }

  try {
    const res = await fetchFn(`https://huggingface.co/api/models/${encodeURI(repoId)}`, {
      method: "GET",
      headers,
    });
    if (!res.ok) return null;

    const raw = (await res.json()) as Record<string, any>;
    const tags: string[] = Array.isArray(raw.tags) ? raw.tags : [];
    const licenseTag = tags.find((t) => t.startsWith("license:"));
    const license = raw.cardData?.license || (licenseTag ? licenseTag.replace("license:", "") : undefined);
    const languages = Array.isArray(raw.cardData?.language)
      ? raw.cardData.language
      : typeof raw.cardData?.language === "string"
        ? [raw.cardData.language]
        : undefined;

    const metadata: HuggingFaceMetadata = {
      repo_id: raw.id || repoId,
      url: `https://huggingface.co/${raw.id || repoId}`,
      ...(license ? { license } : {}),
      ...(languages ? { languages } : {}),
      ...(raw.pipeline_tag ? { pipeline_tag: raw.pipeline_tag } : {}),
      ...(Array.isArray(raw.config?.architectures) ? { architectures: raw.config.architectures } : {}),
      ...(typeof raw.safetensors?.total === "number" ? { parameter_count: raw.safetensors.total } : {}),
      ...(typeof raw.downloads === "number" ? { downloads_30d: raw.downloads } : {}),
      ...(typeof raw.likes === "number" ? { likes: raw.likes } : {}),
      tags: tags.slice(0, 20),
      ...(raw.lastModified ? { last_modified: raw.lastModified } : {}),
    };

    if (includeReadme) {
      try {
        const readmeRes = await fetchFn(
          `https://huggingface.co/${encodeURI(repoId)}/raw/main/README.md`,
          { method: "GET", headers: env.HF_TOKEN ? { Authorization: `Bearer ${env.HF_TOKEN}` } : {} }
        );
        if (readmeRes.ok) {
          const text = await readmeRes.text();
          metadata.readme_excerpt = text.length > 2500 ? text.slice(0, 2500) + "\n...[truncated]" : text;
        }
      } catch {
        // README fetch is best-effort
      }
    }

    if (HF_CACHE.size >= HF_CACHE_MAX_ENTRIES) {
      const oldestKey = HF_CACHE.keys().next().value;
      if (oldestKey) HF_CACHE.delete(oldestKey);
    }
    HF_CACHE.set(cacheKey, { data: metadata, expiresAt: Date.now() + HF_CACHE_TTL_MS });
    return metadata;
  } catch {
    return null;
  }
}
