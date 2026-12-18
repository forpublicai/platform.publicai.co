import type { RuntimeExtensions } from "@zuplo/runtime";

/**
 * Ensures responses carrying a specific Access-Control-Allow-Origin header
 * also advertise `Vary: Origin` so intermediate caches do not serve one
 * origin's CORS response to another.
 *
 * Clones headers via `new Headers(response.headers)` so immutable proxied
 * responses never throw, while passing `response.body` through without
 * buffering streams.
 */
export function appendVaryOriginIfNeeded(response: Response): Response {
  const allowOrigin = response.headers.get("access-control-allow-origin");
  if (!allowOrigin || allowOrigin.trim() === "*") {
    return response;
  }

  const existingVary = response.headers.get("vary");
  if (
    existingVary &&
    existingVary
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .includes("origin")
  ) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.append("Vary", "Origin");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function runtimeInit(runtime: RuntimeExtensions) {
  runtime.addResponseSendingHook((response) => appendVaryOriginIfNeeded(response));
}
