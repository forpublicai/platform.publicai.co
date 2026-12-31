import { environment } from "@zuplo/runtime";

export const ORIGIN_SECRET_HEADER = "X-PublicAI-Origin-Secret";

/**
 * Returns a copy of `headers` with `X-PublicAI-Origin-Secret` attached when
 * `PUBLICAI_ORIGIN_SECRET` is configured. Only use on outbound requests to
 * Cloudflare-protected Public AI origins (`api-internal.publicai.co` and
 * `lago-api.publicai.co`) — never on third-party APIs (Stripe, Auth0, Zuplo, HF).
 */
export function withOriginHeaders(
  headers: Record<string, string> = {},
  originSecret: string | undefined = environment.PUBLICAI_ORIGIN_SECRET
): Record<string, string> {
  if (!originSecret) {
    return { ...headers };
  }
  return {
    ...headers,
    [ORIGIN_SECRET_HEADER]: originSecret,
  };
}
