import { ZuploContext, ZuploRequest } from "@zuplo/runtime";
import { errorResponse, extractBearerToken } from "./mcp/utils";

/**
 * Unified inbound auth policy for authenticated MCP routes.
 * Accepts either:
 *  - A JWT (3 dot-separated segments) -> validated via `open-id-jwt-auth-inbound` (Auth0)
 *  - A Zuplo API key -> validated via `api-key-inbound`
 */
export default async function mcpAuthInboundPolicy(
  request: ZuploRequest,
  context: ZuploContext
): Promise<ZuploRequest | Response> {
  const token = extractBearerToken(request);
  if (!token) {
    return errorResponse(
      "Authentication required. Pass Authorization: Bearer <PUBLICAI_API_KEY> or an Auth0 JWT.",
      "unauthorized",
      401
    );
  }

  const looksLikeJwt = token.split(".").length === 3 && !token.startsWith("zpka_");
  const policyName = looksLikeJwt ? "open-id-jwt-auth-inbound" : "api-key-inbound";

  context.log.info(`MCP auth policy delegating to ${policyName}`);
  return context.invokeInboundPolicy(policyName, request);
}
