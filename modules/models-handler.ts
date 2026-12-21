import { ZoneCache, ZuploContext, ZuploRequest, environment } from "@zuplo/runtime";

export interface ModelInfo {
  model_name: string;
  model_info: {
    input_cost_per_token: number | string;
    output_cost_per_token: number | string;
    max_input_tokens?: number;
    max_tokens?: number;
  };
}

export interface ModelListItem {
  id: string;
  object: string;
  created: number;
  owned_by: string;
  [key: string]: unknown;
}

export interface ModelListResponse {
  data: ModelListItem[];
  object: string;
  [key: string]: unknown;
}

export interface EnrichedModelListItem extends ModelListItem {
  pricing?: {
    input: number;
    output: number;
  };
  context_length?: number;
}

export interface EnrichedModelListResponse extends Omit<ModelListResponse, "data"> {
  data: EnrichedModelListItem[];
}

export interface CachedModelsEntry {
  body: string;
  fetchedAt: number;
}

export interface ModelsHandlerOptions {
  freshTtlMs?: number;
  swrTtlMs?: number;
  maxStaleTtlMs?: number;
  zoneCacheTtlSeconds?: number;
  bgRefreshCooldownMs?: number;
  staleSyncTimeoutMs?: number;
  coldAttemptTimeoutMs?: number;
  bgAttemptTimeoutMs?: number;
  coldMaxAttempts?: number;
  coldRetryDelayMs?: number;
  now?: () => number;
}

export const MODELS_CACHE_NAME = "models-catalog-v1";
export const DEFAULT_FRESH_TTL_MS = 60_000; // 60s fresh hit
export const DEFAULT_SWR_TTL_MS = 900_000; // 15m stale-while-revalidate window
export const DEFAULT_MAX_STALE_TTL_MS = 3_600_000; // 60m stale-if-error ceiling
export const DEFAULT_ZONE_CACHE_TTL_SECONDS = 3600; // 60m per-PoP ZoneCache TTL
export const DEFAULT_BG_REFRESH_COOLDOWN_MS = 15_000; // 15s per-isolate SWR throttle
export const DEFAULT_STALE_SYNC_TIMEOUT_MS = 2_500; // 2.5s sync refresh before stale fallback
export const DEFAULT_COLD_ATTEMPT_TIMEOUT_MS = 3_500; // 3.5s per cold-start attempt
export const DEFAULT_BG_ATTEMPT_TIMEOUT_MS = 5_000; // 5s background SWR refresh budget
export const DEFAULT_COLD_MAX_ATTEMPTS = 2;
export const DEFAULT_COLD_RETRY_DELAY_MS = 100;

const PUBLIC_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=900";
const MAX_MEMORY_CACHE_ENTRIES = 16;

// Plain data caches only — never store active Promises or Response objects
// across request contexts in Cloudflare Workers / Zuplo isolates.
const memoryCache = new Map<string, CachedModelsEntry>();
const lastBgRefreshAt = new Map<string, number>();
const lastSyncFailureAt = new Map<string, number>();

export function clearModelsCache(): void {
  memoryCache.clear();
  lastBgRefreshAt.clear();
  lastSyncFailureAt.clear();
}

type FetchOutcome =
  | {
      kind: "enriched";
      body: string;
      modelCount: number;
      pricingCount: number;
      elapsedMs: number;
    }
  | {
      kind: "models_only";
      body: string;
      modelCount: number;
      reason: string;
      elapsedMs: number;
    }
  | {
      kind: "error";
      status: number;
      retriable: boolean;
      timedOut: boolean;
      reason: string;
      elapsedMs: number;
    };

function normalizeBaseUrl(raw: string | undefined): string {
  return (raw || "https://api-internal.publicai.co").replace(/\/+$/, "");
}

function makeCacheKey(litellmBase: string): string {
  return `models_${litellmBase.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
}

function isValidCachedEntry(value: unknown): value is CachedModelsEntry {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.body === "string" &&
    candidate.body.length > 0 &&
    typeof candidate.fetchedAt === "number" &&
    Number.isFinite(candidate.fetchedAt)
  );
}

function setMemoryEntry(cacheKey: string, entry: CachedModelsEntry): void {
  if (memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES && !memoryCache.has(cacheKey)) {
    memoryCache.clear();
  }
  memoryCache.set(cacheKey, entry);
}

function setTimestampEntry(map: Map<string, number>, cacheKey: string, ts: number): void {
  if (map.size >= MAX_MEMORY_CACHE_ENTRIES && !map.has(cacheKey)) {
    map.clear();
  }
  map.set(cacheKey, ts);
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function isRetriableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function sanitizeSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

function cancelBodyQuietly(response: Response | undefined): void {
  try {
    const cancelPromise = response?.body?.cancel?.();
    if (cancelPromise && typeof cancelPromise.catch === "function") {
      cancelPromise.catch(() => {});
    }
  } catch {
    // Ignore body cancellation errors on already-closed or stub responses
  }
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildJsonResponse(
  body: string,
  status: number,
  cacheControl: string,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl,
      ...extraHeaders,
    },
  });
}

function buildCachedResponse(
  entry: CachedModelsEntry,
  nowMs: number,
  cacheStatus: "HIT-MEMORY" | "HIT-ZONE" | "STALE" | "STALE-ERROR" | "MISS" | "REFRESHED"
): Response {
  const ageSeconds = Math.max(0, Math.floor((nowMs - entry.fetchedAt) / 1000));
  return buildJsonResponse(entry.body, 200, PUBLIC_CACHE_CONTROL, {
    Age: String(ageSeconds),
    "X-Models-Cache": cacheStatus,
  });
}

function scheduleWaitUntil(context: ZuploContext, promise: Promise<unknown>): void {
  const safePromise = promise.catch(() => {});
  if (typeof context.waitUntil === "function") {
    context.waitUntil(safePromise);
  }
}

export function enrichModelsData(
  modelsData: ModelListResponse,
  modelInfoData: { data: ModelInfo[] },
  log?: Pick<ZuploContext["log"], "info"> & { debug?: (...args: unknown[]) => void }
): { enriched: EnrichedModelListResponse; pricingCount: number } {
  const pricingMap = new Map<string, ModelInfo["model_info"]>();
  for (const modelInfo of modelInfoData.data) {
    if (modelInfo && typeof modelInfo.model_name === "string" && modelInfo.model_info) {
      pricingMap.set(modelInfo.model_name, modelInfo.model_info);
    }
  }

  log?.info(
    `Processing ${modelsData.data.length} models with pricing info for ${pricingMap.size} models`
  );

  const enrichedModels: EnrichedModelListItem[] = modelsData.data.map((model) => {
    const pricing = pricingMap.get(model.id);

    // Extract owned_by from model ID prefix (before the first "/")
    const ownedBy = model.id.includes("/")
      ? model.id.split("/")[0]
      : model.owned_by;

    if (!pricing) {
      log?.debug?.(`No pricing info found for model: ${model.id}`);
      return {
        ...model,
        owned_by: ownedBy,
      };
    }

    // Convert cost per token to cost per million tokens
    const inputCostPerToken =
      typeof pricing.input_cost_per_token === "string"
        ? parseFloat(pricing.input_cost_per_token)
        : pricing.input_cost_per_token;

    const outputCostPerToken =
      typeof pricing.output_cost_per_token === "string"
        ? parseFloat(pricing.output_cost_per_token)
        : pricing.output_cost_per_token;

    // Determine context length (prefer max_input_tokens, fallback to max_tokens)
    const contextLength = pricing.max_input_tokens || pricing.max_tokens;

    // Round to 6 decimal places to avoid floating point precision issues
    const roundPrice = (price: number) => Math.round(price * 1_000_000) / 1_000_000;

    return {
      ...model,
      owned_by: ownedBy,
      ...(inputCostPerToken && outputCostPerToken
        ? {
            pricing: {
              input: roundPrice(inputCostPerToken * 1_000_000),
              output: roundPrice(outputCostPerToken * 1_000_000),
            },
          }
        : {}),
      ...(contextLength ? { context_length: contextLength } : {}),
    };
  });

  return {
    enriched: {
      ...modelsData,
      data: enrichedModels,
    },
    pricingCount: pricingMap.size,
  };
}

async function readZoneEntry(
  zoneCache: ZoneCache<CachedModelsEntry> | null,
  cacheKey: string,
  context: ZuploContext
): Promise<CachedModelsEntry | null> {
  if (!zoneCache) {
    return null;
  }
  try {
    const entry = await zoneCache.get(cacheKey);
    return isValidCachedEntry(entry) ? entry : null;
  } catch (error) {
    context.log.warn(`Models ZoneCache read failed: ${String(error)}`);
    return null;
  }
}

async function writeZoneEntry(
  zoneCache: ZoneCache<CachedModelsEntry> | null,
  cacheKey: string,
  entry: CachedModelsEntry,
  ttlSeconds: number,
  context: ZuploContext
): Promise<void> {
  if (!zoneCache) {
    return;
  }
  try {
    await zoneCache.put(cacheKey, entry, ttlSeconds);
  } catch (error) {
    context.log.warn(`Models ZoneCache write failed: ${String(error)}`);
  }
}

function createZoneCache(context: ZuploContext): ZoneCache<CachedModelsEntry> | null {
  try {
    return new ZoneCache<CachedModelsEntry>(MODELS_CACHE_NAME, context);
  } catch (error) {
    context.log.warn(`Failed to initialize ZoneCache: ${String(error)}`);
    return null;
  }
}

type ModelsFetchResult =
  | { ok: true; data: ModelListResponse }
  | { ok: false; status: number; retriable: boolean; timedOut: boolean; reason: string };

type ModelInfoFetchResult =
  | { ok: true; data: { data: ModelInfo[] } }
  | { ok: false; reason: string };

async function fetchModelsOnce(
  litellmBase: string,
  timeoutMs: number,
  context: ZuploContext,
  now: () => number
): Promise<FetchOutcome> {
  const startedAt = now();
  const modelsController = new AbortController();
  const infoController = new AbortController();
  let timedOut = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    const timeoutErr = new Error(`Upstream models fetch timed out after ${timeoutMs}ms`);
    modelsController.abort(timeoutErr);
    infoController.abort(timeoutErr);
  }, timeoutMs);

  const headers = {
    Authorization: `Bearer ${environment.LITELLM_PRICING_KEY}`,
    "Content-Type": "application/json",
  };

  const modelsTask: Promise<ModelsFetchResult> = (async () => {
    let response: Response | undefined;
    try {
      response = await fetch(`${litellmBase}/v1/models`, {
        method: "GET",
        headers,
        signal: modelsController.signal,
      });

      if (!response.ok) {
        let snippet = "";
        try {
          snippet = sanitizeSnippet(
            await raceWithAbort(response.text(), modelsController.signal)
          );
        } catch {
          cancelBodyQuietly(response);
        }
        return {
          ok: false,
          status: response.status,
          retriable: isRetriableHttpStatus(response.status),
          timedOut: false,
          reason: `status=${response.status}${snippet ? ` body=${snippet}` : ""}`,
        };
      }

      const parsed = (await raceWithAbort(
        response.json(),
        modelsController.signal
      )) as unknown;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !Array.isArray((parsed as { data?: unknown }).data)
      ) {
        return {
          ok: false,
          status: 502,
          retriable: true,
          timedOut: false,
          reason: "malformed /v1/models JSON payload",
        };
      }

      return { ok: true, data: parsed as ModelListResponse };
    } catch (error) {
      cancelBodyQuietly(response);
      const isTimeout = timedOut || modelsController.signal.aborted;
      return {
        ok: false,
        status: isTimeout ? 504 : 502,
        retriable: true,
        timedOut: isTimeout,
        reason: isTimeout
          ? `timeout after ${timeoutMs}ms`
          : `network error: ${sanitizeSnippet(String(error))}`,
      };
    }
  })();

  const infoTask: Promise<ModelInfoFetchResult> = (async () => {
    let response: Response | undefined;
    try {
      response = await fetch(`${litellmBase}/v1/model/info`, {
        method: "GET",
        headers,
        signal: infoController.signal,
      });

      if (!response.ok) {
        cancelBodyQuietly(response);
        return { ok: false, reason: `status=${response.status}` };
      }

      const parsed = (await raceWithAbort(
        response.json(),
        infoController.signal
      )) as unknown;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !Array.isArray((parsed as { data?: unknown }).data)
      ) {
        return { ok: false, reason: "malformed /v1/model/info JSON payload" };
      }

      return { ok: true, data: parsed as { data: ModelInfo[] } };
    } catch (error) {
      cancelBodyQuietly(response);
      const isTimeout = timedOut || infoController.signal.aborted;
      return {
        ok: false,
        reason: isTimeout
          ? `timeout after ${timeoutMs}ms`
          : `network error: ${sanitizeSnippet(String(error))}`,
      };
    }
  })();

  try {
    const modelsResult = await modelsTask;
    if (!modelsResult.ok) {
      // Do not keep waiting on /v1/model/info if /v1/models already failed.
      if (!infoController.signal.aborted) {
        infoController.abort(new Error("Aborted because /v1/models failed"));
      }
      await infoTask;
      return {
        kind: "error",
        status: modelsResult.status,
        retriable: modelsResult.retriable,
        timedOut: modelsResult.timedOut,
        reason: modelsResult.reason,
        elapsedMs: Math.max(0, now() - startedAt),
      };
    }

    const infoResult = await infoTask;
    const elapsedMs = Math.max(0, now() - startedAt);
    if (!infoResult.ok) {
      return {
        kind: "models_only",
        body: JSON.stringify(modelsResult.data),
        modelCount: modelsResult.data.data.length,
        reason: infoResult.reason,
        elapsedMs,
      };
    }

    const { enriched, pricingCount } = enrichModelsData(
      modelsResult.data,
      infoResult.data,
      context.log
    );

    return {
      kind: "enriched",
      body: JSON.stringify(enriched),
      modelCount: enriched.data.length,
      pricingCount,
      elapsedMs,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function handleModelsRequest(
  _request: ZuploRequest,
  context: ZuploContext,
  options: ModelsHandlerOptions = {}
): Promise<Response> {
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_FRESH_TTL_MS;
  const swrTtlMs = options.swrTtlMs ?? DEFAULT_SWR_TTL_MS;
  const maxStaleTtlMs = options.maxStaleTtlMs ?? DEFAULT_MAX_STALE_TTL_MS;
  const zoneCacheTtlSeconds =
    options.zoneCacheTtlSeconds ?? DEFAULT_ZONE_CACHE_TTL_SECONDS;
  const bgRefreshCooldownMs =
    options.bgRefreshCooldownMs ?? DEFAULT_BG_REFRESH_COOLDOWN_MS;
  const staleSyncTimeoutMs =
    options.staleSyncTimeoutMs ?? DEFAULT_STALE_SYNC_TIMEOUT_MS;
  const coldAttemptTimeoutMs =
    options.coldAttemptTimeoutMs ?? DEFAULT_COLD_ATTEMPT_TIMEOUT_MS;
  const bgAttemptTimeoutMs =
    options.bgAttemptTimeoutMs ?? DEFAULT_BG_ATTEMPT_TIMEOUT_MS;
  const coldMaxAttempts = Math.max(1, options.coldMaxAttempts ?? DEFAULT_COLD_MAX_ATTEMPTS);
  const coldRetryDelayMs = options.coldRetryDelayMs ?? DEFAULT_COLD_RETRY_DELAY_MS;
  const now = options.now ?? Date.now;

  const litellmBase = normalizeBaseUrl(environment.LITELLM_API_BASE);
  const cacheKey = makeCacheKey(litellmBase);
  const requestNow = now();

  try {
    // 1. Fast path: check fresh in-isolate memory cache (zero I/O).
    const memEntry = memoryCache.get(cacheKey) ?? null;
    if (memEntry && requestNow - memEntry.fetchedAt < freshTtlMs) {
      return buildCachedResponse(memEntry, requestNow, "HIT-MEMORY");
    }

    // 2. Check per-PoP ZoneCache (shared across isolates in the same colo).
    const zoneCache = createZoneCache(context);
    const zoneEntry = await readZoneEntry(zoneCache, cacheKey, context);

    let bestEntry: CachedModelsEntry | null = memEntry;
    let bestFromZone = false;
    if (zoneEntry && (!bestEntry || zoneEntry.fetchedAt > bestEntry.fetchedAt)) {
      bestEntry = zoneEntry;
      bestFromZone = true;
      setMemoryEntry(cacheKey, zoneEntry);
    }

    const afterCacheNow = now();
    if (bestEntry) {
      const ageMs = Math.max(0, afterCacheNow - bestEntry.fetchedAt);

      // 2a. Fresh ZoneCache hit (refreshed by another isolate in the same PoP).
      if (ageMs < freshTtlMs) {
        return buildCachedResponse(
          bestEntry,
          afterCacheNow,
          bestFromZone ? "HIT-ZONE" : "HIT-MEMORY"
        );
      }

      // 2b. Stale-While-Revalidate window: serve immediately, refresh in background.
      if (ageMs < swrTtlMs) {
        const lastStarted = lastBgRefreshAt.get(cacheKey) ?? 0;
        if (afterCacheNow - lastStarted >= bgRefreshCooldownMs) {
          setTimestampEntry(lastBgRefreshAt, cacheKey, afterCacheNow);
          scheduleWaitUntil(
            context,
            (async () => {
              const outcome = await fetchModelsOnce(
                litellmBase,
                bgAttemptTimeoutMs,
                context,
                now
              );
              if (outcome.kind === "enriched") {
                const updated: CachedModelsEntry = {
                  body: outcome.body,
                  fetchedAt: now(),
                };
                setMemoryEntry(cacheKey, updated);
                lastSyncFailureAt.delete(cacheKey);
                await writeZoneEntry(
                  zoneCache,
                  cacheKey,
                  updated,
                  zoneCacheTtlSeconds,
                  context
                );
                context.log.info(
                  `Models background refresh succeeded (${outcome.modelCount} models, ${outcome.elapsedMs}ms)`
                );
              } else {
                context.log.warn(
                  `Models background refresh skipped cache update (kind=${outcome.kind}, reason=${outcome.reason}, elapsedMs=${outcome.elapsedMs})`
                );
              }
            })()
          );
        }
        return buildCachedResponse(bestEntry, afterCacheNow, "STALE");
      }

      // 2c. Aged stale window (between swrTtlMs and maxStaleTtlMs):
      // try a short bounded refresh and fall back to stale cache if slow/failing.
      // During cooldown after a recent sync failure, serve stale immediately to
      // avoid blocking every request on a degraded origin.
      if (ageMs < maxStaleTtlMs) {
        const recentFailureAt = lastSyncFailureAt.get(cacheKey) ?? 0;
        if (recentFailureAt > 0 && afterCacheNow - recentFailureAt < bgRefreshCooldownMs) {
          return buildCachedResponse(bestEntry, afterCacheNow, "STALE-ERROR");
        }

        const outcome = await fetchModelsOnce(
          litellmBase,
          staleSyncTimeoutMs,
          context,
          now
        );
        if (outcome.kind === "enriched") {
          const updated: CachedModelsEntry = {
            body: outcome.body,
            fetchedAt: now(),
          };
          setMemoryEntry(cacheKey, updated);
          lastSyncFailureAt.delete(cacheKey);
          await writeZoneEntry(
            zoneCache,
            cacheKey,
            updated,
            zoneCacheTtlSeconds,
            context
          );
          context.log.info(
            `Models cache refreshed synchronously (${outcome.modelCount} models, ${outcome.elapsedMs}ms)`
          );
          return buildCachedResponse(updated, updated.fetchedAt, "REFRESHED");
        }

        setTimestampEntry(lastSyncFailureAt, cacheKey, now());
        context.log.warn(
          `Models sync refresh failed (${outcome.kind}: ${outcome.reason}, ${outcome.elapsedMs}ms); serving stale cached catalog (ageMs=${ageMs})`
        );
        return buildCachedResponse(bestEntry, now(), "STALE-ERROR");
      }
    }

    // 3. Cold miss (no usable cache entry): bounded fetch with 1 retry on retriable error.
    let lastOutcome: FetchOutcome | null = null;
    for (let attempt = 1; attempt <= coldMaxAttempts; attempt++) {
      const outcome = await fetchModelsOnce(
        litellmBase,
        coldAttemptTimeoutMs,
        context,
        now
      );
      lastOutcome = outcome;

      if (outcome.kind === "enriched") {
        const entry: CachedModelsEntry = {
          body: outcome.body,
          fetchedAt: now(),
        };
        setMemoryEntry(cacheKey, entry);
        lastSyncFailureAt.delete(cacheKey);
        await writeZoneEntry(zoneCache, cacheKey, entry, zoneCacheTtlSeconds, context);
        context.log.info(
          `Models cold fetch succeeded (${outcome.modelCount} models, attempt=${attempt}, ${outcome.elapsedMs}ms)`
        );
        return buildCachedResponse(entry, entry.fetchedAt, "MISS");
      }

      if (outcome.kind === "models_only") {
        context.log.warn(
          `Failed to fetch model info (${outcome.reason}, attempt=${attempt}, ${outcome.elapsedMs}ms). Returning models without pricing info.`
        );
        return buildJsonResponse(outcome.body, 200, "no-store", {
          "X-Models-Cache": "DEGRADED",
        });
      }

      context.log.error(
        `Failed to fetch models (attempt=${attempt}/${coldMaxAttempts}, status=${outcome.status}, timedOut=${outcome.timedOut}, elapsedMs=${outcome.elapsedMs}): ${outcome.reason}`
      );

      if (!outcome.retriable || attempt >= coldMaxAttempts) {
        break;
      }

      await delay(coldRetryDelayMs);
    }

    const failed = lastOutcome && lastOutcome.kind === "error" ? lastOutcome : null;
    const status = failed ? failed.status : 500;
    const message = failed?.timedOut
      ? "Upstream models request timed out"
      : "Failed to fetch models";

    return buildJsonResponse(
      JSON.stringify({
        error: {
          message,
          type: "api_error",
        },
      }),
      status,
      "no-store"
    );
  } catch (error) {
    context.log.error(`Error in models handler: ${String(error)}`);

    return buildJsonResponse(
      JSON.stringify({
        error: {
          message: "Internal server error",
          type: "server_error",
        },
      }),
      500,
      "no-store"
    );
  }
}

export default async function (
  request: ZuploRequest,
  context: ZuploContext
): Promise<Response> {
  return handleModelsRequest(request, context);
}
