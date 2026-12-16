import { ZuploContext, environment } from "@zuplo/runtime";

const ZUPLO_DEV_API_BASE = "https://dev.zuplo.com";
const DEFAULT_GET_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 150;
const DEFAULT_MAX_RETRY_WAIT_MS = 1500;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_RETRY_AFTER_SECONDS = 2;
const MAX_CLIENT_RETRY_AFTER_SECONDS = 60;
const MAX_LOG_BODY_LENGTH = 500;

export interface ZuploConsumer {
  id?: string;
  name: string;
  description?: string;
  tags?: Record<string, string>;
  metadata?: Record<string, any>;
  managers?: Array<{ email?: string; sub?: string }>;
  [key: string]: any;
}

export interface ZuploApiEnv {
  ZP_ACCOUNT_NAME?: string;
  ZP_API_KEY_SERVICE_BUCKET_NAME?: string;
  ZP_DEVELOPER_API_KEY?: string;
}

export type ZuploErrorCategory =
  | "misconfigured"
  | "upstream_rate_limited"
  | "upstream_unavailable"
  | "network_error"
  | "upstream_auth_error"
  | "upstream_client_error"
  | "invalid_upstream_response";

export interface ZuploControlPlaneError {
  category: ZuploErrorCategory;
  upstreamStatus?: number;
  upstreamStatusText?: string;
  upstreamBody?: string;
  retryAfterSeconds?: number;
  cfRay?: string;
  requestId?: string;
  attempts: number;
  elapsedMs: number;
  retryable: boolean;
  httpStatus: number;
  errorType: string;
  clientMessage: string;
}

export type ZuploControlPlaneResult<T> =
  | {
      ok: true;
      status: number;
      data: T;
      attempts: number;
      elapsedMs: number;
    }
  | {
      ok: false;
      error: ZuploControlPlaneError;
    };

export interface ZuploRequestOptions {
  retryable?: boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxRetryWaitMs?: number;
  timeoutMs?: number;
  env?: ZuploApiEnv;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
}

export interface ZuploFetchParams extends ZuploRequestOptions {
  operation: string;
  path: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  context?: ZuploContext;
  subject?: string;
}

export type ConsumerLookupResult =
  | {
      ok: true;
      consumer: ZuploConsumer | null;
      consumers: ZuploConsumer[];
      attempts: number;
      elapsedMs: number;
    }
  | {
      ok: false;
      error: ZuploControlPlaneError;
    };

export type ConsumerGetResult =
  | {
      ok: true;
      consumer: ZuploConsumer;
      attempts: number;
      elapsedMs: number;
    }
  | {
      ok: false;
      error: ZuploControlPlaneError;
    };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getLogger(context?: ZuploContext) {
  return {
    info: (msg: string) => {
      if (context?.log?.info) context.log.info(msg);
      else console.log(msg);
    },
    warn: (msg: string) => {
      if (context?.log?.warn) context.log.warn(msg);
      else console.warn(msg);
    },
    error: (msg: string) => {
      if (context?.log?.error) context.log.error(msg);
      else console.error(msg);
    },
  };
}

function readHeader(response: Response, name: string): string | undefined {
  const value = response.headers?.get?.(name);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses an HTTP Retry-After header (either delta-seconds or HTTP-date)
 * into non-negative whole seconds.
 */
export function parseRetryAfterSeconds(
  headerValue: string | null | undefined,
  nowMs: number = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.ceil(parsed);
    }
    return undefined;
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, Math.ceil((parsedDate - nowMs) / 1000));
  }

  return undefined;
}

/**
 * Normalizes whitespace and truncates upstream response bodies for safe,
 * single-line diagnostic logging.
 */
export function truncateBodySnippet(
  raw: string,
  maxLen: number = MAX_LOG_BODY_LENGTH
): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "(empty)";
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen)}...[truncated]`;
}

function clampClientRetryAfter(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 1) {
    return DEFAULT_RETRY_AFTER_SECONDS;
  }
  return Math.min(Math.ceil(seconds), MAX_CLIENT_RETRY_AFTER_SECONDS);
}

function classifyHttpStatus(status: number): {
  category: ZuploErrorCategory;
  isTransient: boolean;
  httpStatus: number;
  errorType: string;
  clientMessage: string;
} {
  if (status === 429) {
    return {
      category: "upstream_rate_limited",
      isTransient: true,
      httpStatus: 503,
      errorType: "service_unavailable",
      clientMessage:
        "Account service is temporarily busy. Please try again in a moment.",
    };
  }

  if (status === 408 || status >= 500) {
    return {
      category: "upstream_unavailable",
      isTransient: true,
      httpStatus: 503,
      errorType: "service_unavailable",
      clientMessage:
        "Account service is temporarily unavailable. Please try again in a moment.",
    };
  }

  if (status === 401 || status === 403) {
    return {
      category: "upstream_auth_error",
      isTransient: false,
      httpStatus: 502,
      errorType: "upstream_error",
      clientMessage:
        "Unable to access account service due to an upstream authorization error. Please try again later or contact support.",
    };
  }

  return {
    category: "upstream_client_error",
    isTransient: false,
    httpStatus: 502,
    errorType: "upstream_error",
    clientMessage:
      "Unable to access account service due to an unexpected upstream error. Please try again later or contact support.",
  };
}

function formatDiagnosticFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}=${typeof value === "string" ? JSON.stringify(value) : String(value)}`)
    .join(" ");
}

function resolveEnv(override?: ZuploApiEnv): ZuploApiEnv {
  return override ?? (environment as unknown as ZuploApiEnv);
}

/**
 * Executes a call against the Zuplo Key Bucket Management API (`dev.zuplo.com`)
 * with:
 * - configuration validation (never logging secret values)
 * - per-attempt timeout via AbortController
 * - bounded exponential backoff + Retry-After handling for idempotent GETs
 * - rich structured diagnostic logging (status, statusText, body snippet, cf-ray, request-id, retry-after)
 * - explicit classification between transient unavailability/rate-limiting (503 + Retry-After)
 *   and non-retriable upstream 4xx/auth/schema errors (502).
 */
export async function zuploControlPlaneFetch<T = any>(
  params: ZuploFetchParams
): Promise<ZuploControlPlaneResult<T>> {
  const {
    operation,
    path,
    method,
    body,
    context,
    subject,
    retryable = method === "GET",
    maxAttempts = retryable ? DEFAULT_GET_MAX_ATTEMPTS : 1,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxRetryWaitMs = DEFAULT_MAX_RETRY_WAIT_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env: envOverride,
    fetchFn = globalThis.fetch,
    sleepFn = defaultSleep,
    randomFn = Math.random,
  } = params;

  const log = getLogger(context);
  const startedAt = Date.now();
  const env = resolveEnv(envOverride);

  const accountName = env.ZP_ACCOUNT_NAME;
  const bucketName = env.ZP_API_KEY_SERVICE_BUCKET_NAME;
  const apiKey = env.ZP_DEVELOPER_API_KEY;

  const missingVars: string[] = [];
  if (!accountName) missingVars.push("ZP_ACCOUNT_NAME");
  if (!bucketName) {
    missingVars.push("ZP_API_KEY_SERVICE_BUCKET_NAME");
  }
  if (!apiKey) missingVars.push("ZP_DEVELOPER_API_KEY");

  if (!accountName || !bucketName || !apiKey) {
    const elapsedMs = Date.now() - startedAt;
    log.error(
      `Zuplo control-plane misconfigured ${formatDiagnosticFields({
        operation,
        subject,
        category: "misconfigured",
        missingEnvVars: missingVars.join(","),
        elapsedMs,
      })}`
    );
    return {
      ok: false,
      error: {
        category: "misconfigured",
        attempts: 0,
        elapsedMs,
        retryable: false,
        httpStatus: 500,
        errorType: "server_error",
        clientMessage:
          "Account service is temporarily misconfigured. Please contact support.",
      },
    };
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url =
    `${ZUPLO_DEV_API_BASE}/v1/accounts/${encodeURIComponent(accountName)}` +
    `/key-buckets/${encodeURIComponent(bucketName)}${normalizedPath}`;

  const effectiveMaxAttempts = retryable ? Math.max(1, maxAttempts) : 1;

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    try {
      const controller = timeoutMs > 0 ? new AbortController() : undefined;
      if (controller && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }

      const init: RequestInit = {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      };

      const response = await fetchFn(url, init);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }

      const cfRay = readHeader(response, "cf-ray");
      const requestId =
        readHeader(response, "x-request-id") ?? readHeader(response, "zp-rid");
      const retryAfterHeader = readHeader(response, "retry-after");
      const parsedRetryAfter = parseRetryAfterSeconds(retryAfterHeader);

      if (response.ok) {
        let parsed: T;
        try {
          parsed = (await response.json()) as T;
        } catch (parseErr) {
          const elapsedMs = Date.now() - startedAt;
          const parseErrMsg =
            parseErr instanceof Error ? parseErr.message : String(parseErr);
          log.error(
            `Zuplo control-plane returned invalid JSON ${formatDiagnosticFields({
              operation,
              subject,
              attempt,
              maxAttempts: effectiveMaxAttempts,
              upstreamStatus: response.status,
              cfRay,
              requestId,
              elapsedMs,
              category: "invalid_upstream_response",
              error: parseErrMsg,
            })}`
          );
          return {
            ok: false,
            error: {
              category: "invalid_upstream_response",
              upstreamStatus: response.status,
              upstreamStatusText: response.statusText || undefined,
              cfRay,
              requestId,
              attempts: attempt,
              elapsedMs,
              retryable: false,
              httpStatus: 502,
              errorType: "upstream_error",
              clientMessage:
                "Unable to access account service due to an unexpected upstream response. Please try again shortly.",
            },
          };
        }

        const elapsedMs = Date.now() - startedAt;
        if (attempt > 1) {
          log.info(
            `Zuplo control-plane request recovered after retry ${formatDiagnosticFields({
              operation,
              subject,
              attempt,
              maxAttempts: effectiveMaxAttempts,
              upstreamStatus: response.status,
              cfRay,
              elapsedMs,
            })}`
          );
        }

        return {
          ok: true,
          status: response.status,
          data: parsed,
          attempts: attempt,
          elapsedMs,
        };
      }

      // Non-2xx response from dev.zuplo.com
      const rawBody =
        typeof response.text === "function"
          ? await response.text().catch(() => "")
          : "";
      const bodySnippet = truncateBodySnippet(rawBody);
      const statusText = response.statusText || "";
      const classification = classifyHttpStatus(response.status);

      const canRetryAttempt =
        classification.isTransient &&
        retryable &&
        attempt < effectiveMaxAttempts;

      if (canRetryAttempt) {
        const retryAfterMs =
          parsedRetryAfter !== undefined ? parsedRetryAfter * 1000 : undefined;

        // If upstream explicitly tells us to wait longer than our in-worker budget,
        // stop retrying immediately and surface the Retry-After to the caller.
        if (retryAfterMs === undefined || retryAfterMs <= maxRetryWaitMs) {
          const backoffMs = Math.round(
            baseDelayMs * Math.pow(2, attempt - 1) + randomFn() * 50
          );
          const delayMs =
            retryAfterMs !== undefined
              ? Math.max(retryAfterMs, baseDelayMs)
              : backoffMs;

          log.warn(
            `Zuplo control-plane transient failure, retrying ${formatDiagnosticFields({
              operation,
              subject,
              attempt,
              maxAttempts: effectiveMaxAttempts,
              category: classification.category,
              upstreamStatus: response.status,
              upstreamStatusText: statusText,
              retryAfter: retryAfterHeader,
              cfRay,
              requestId,
              delayMs,
              body: bodySnippet,
            })}`
          );

          await sleepFn(delayMs);
          continue;
        }
      }

      const elapsedMs = Date.now() - startedAt;
      const clientRetryAfter = classification.isTransient
        ? clampClientRetryAfter(parsedRetryAfter)
        : undefined;

      log.error(
        `Zuplo control-plane request failed ${formatDiagnosticFields({
          operation,
          subject,
          attempts: attempt,
          maxAttempts: effectiveMaxAttempts,
          elapsedMs,
          category: classification.category,
          upstreamStatus: response.status,
          upstreamStatusText: statusText,
          retryAfter: retryAfterHeader,
          cfRay,
          requestId,
          body: bodySnippet,
        })}`
      );

      return {
        ok: false,
        error: {
          category: classification.category,
          upstreamStatus: response.status,
          upstreamStatusText: statusText || undefined,
          upstreamBody: bodySnippet,
          retryAfterSeconds: clientRetryAfter,
          cfRay,
          requestId,
          attempts: attempt,
          elapsedMs,
          retryable: classification.isTransient,
          httpStatus: classification.httpStatus,
          errorType: classification.errorType,
          clientMessage: classification.clientMessage,
        },
      };
    } catch (err) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }

      const isTimeout =
        timedOut || (err instanceof Error && err.name === "AbortError");
      const errMessage = isTimeout
        ? `Request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);

      if (retryable && attempt < effectiveMaxAttempts) {
        const delayMs = Math.round(
          baseDelayMs * Math.pow(2, attempt - 1) + randomFn() * 50
        );
        log.warn(
          `Zuplo control-plane network error, retrying ${formatDiagnosticFields({
            operation,
            subject,
            attempt,
            maxAttempts: effectiveMaxAttempts,
            category: "network_error",
            timedOut: isTimeout,
            delayMs,
            error: errMessage,
          })}`
        );
        await sleepFn(delayMs);
        continue;
      }

      const elapsedMs = Date.now() - startedAt;
      log.error(
        `Zuplo control-plane network failure ${formatDiagnosticFields({
          operation,
          subject,
          attempts: attempt,
          maxAttempts: effectiveMaxAttempts,
          elapsedMs,
          category: "network_error",
          timedOut: isTimeout,
          error: errMessage,
        })}`
      );

      return {
        ok: false,
        error: {
          category: "network_error",
          retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
          attempts: attempt,
          elapsedMs,
          retryable: true,
          httpStatus: 503,
          errorType: "service_unavailable",
          clientMessage:
            "Account service is temporarily unavailable. Please try again in a moment.",
        },
      };
    }
  }

  // Unreachable, but satisfies TypeScript exhaustiveness
  const elapsedMs = Date.now() - startedAt;
  return {
    ok: false,
    error: {
      category: "upstream_unavailable",
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
      attempts: effectiveMaxAttempts,
      elapsedMs,
      retryable: true,
      httpStatus: 503,
      errorType: "service_unavailable",
      clientMessage:
        "Account service is temporarily unavailable. Please try again in a moment.",
    },
  };
}

/**
 * Looks up a Zuplo API-key consumer by its `tag.sub` (Auth0 subject ID).
 */
export async function lookupConsumerBySub(
  sub: string,
  context?: ZuploContext,
  options?: ZuploRequestOptions
): Promise<ConsumerLookupResult> {
  const result = await zuploControlPlaneFetch<{ data?: ZuploConsumer[] }>({
    operation: "lookup_consumer_by_sub",
    path: `/consumers?tag.sub=${encodeURIComponent(sub)}`,
    method: "GET",
    context,
    subject: sub,
    retryable: options?.retryable ?? true,
    ...options,
  });

  if (!result.ok) {
    return result;
  }

  if (!result.data || typeof result.data !== "object") {
    const log = getLogger(context);
    log.error(
      `Zuplo control-plane returned unexpected consumer list payload ${formatDiagnosticFields({
        operation: "lookup_consumer_by_sub",
        subject: sub,
        attempts: result.attempts,
        elapsedMs: result.elapsedMs,
        category: "invalid_upstream_response",
      })}`
    );
    return {
      ok: false,
      error: {
        category: "invalid_upstream_response",
        upstreamStatus: result.status,
        attempts: result.attempts,
        elapsedMs: result.elapsedMs,
        retryable: false,
        httpStatus: 502,
        errorType: "upstream_error",
        clientMessage:
          "Unable to access account service due to an unexpected upstream response. Please try again shortly.",
      },
    };
  }

  const consumers = Array.isArray(result.data.data) ? result.data.data : [];
  return {
    ok: true,
    consumer: consumers.length > 0 ? consumers[0] : null,
    consumers,
    attempts: result.attempts,
    elapsedMs: result.elapsedMs,
  };
}

/**
 * Fetches a single Zuplo API-key consumer by consumer name (UUID).
 */
export async function getConsumerByName(
  consumerName: string,
  context?: ZuploContext,
  options?: ZuploRequestOptions
): Promise<ConsumerGetResult> {
  const result = await zuploControlPlaneFetch<ZuploConsumer>({
    operation: "get_consumer_by_name",
    path: `/consumers/${encodeURIComponent(consumerName)}`,
    method: "GET",
    context,
    subject: consumerName,
    retryable: options?.retryable ?? true,
    ...options,
  });

  if (!result.ok) {
    return result;
  }

  if (!result.data || typeof result.data !== "object") {
    const log = getLogger(context);
    log.error(
      `Zuplo control-plane returned unexpected consumer payload ${formatDiagnosticFields({
        operation: "get_consumer_by_name",
        subject: consumerName,
        attempts: result.attempts,
        elapsedMs: result.elapsedMs,
        category: "invalid_upstream_response",
      })}`
    );
    return {
      ok: false,
      error: {
        category: "invalid_upstream_response",
        upstreamStatus: result.status,
        attempts: result.attempts,
        elapsedMs: result.elapsedMs,
        retryable: false,
        httpStatus: 502,
        errorType: "upstream_error",
        clientMessage:
          "Unable to access account service due to an unexpected upstream response. Please try again shortly.",
      },
    };
  }

  return {
    ok: true,
    consumer: result.data,
    attempts: result.attempts,
    elapsedMs: result.elapsedMs,
  };
}

/**
 * Builds a consistent HTTP JSON error Response for Zuplo control-plane failures,
 * preserving the caller's expected JSON envelope while exposing honest HTTP status
 * codes (`503` + `Retry-After` for transient failures, `502` for non-retriable
 * upstream 4xx/schema errors, `500` for local misconfiguration).
 */
export function createZuploErrorResponse(
  error: ZuploControlPlaneError,
  style: "envelope" | "flat" = "envelope",
  overrides?: { message?: string }
): Response {
  const message = overrides?.message ?? error.clientMessage;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (error.retryable && error.retryAfterSeconds !== undefined) {
    headers["Retry-After"] = String(error.retryAfterSeconds);
  }

  const payload =
    style === "flat"
      ? {
          error: message,
          type: error.errorType,
          code: error.category,
          retryable: error.retryable,
        }
      : {
          error: {
            message,
            type: error.errorType,
            code: error.category,
            retryable: error.retryable,
          },
        };

  return new Response(JSON.stringify(payload), {
    status: error.httpStatus,
    headers,
  });
}
