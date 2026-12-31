import { ZuploContext, ZuploRequest } from "@zuplo/runtime";
import { withOriginHeaders } from "../origin-headers";
import {
  McpEnv,
  errorResponse,
  getEnv,
  getLagoBase,
  getLitellmBase,
  isTopupAllowedForCaller,
  jsonResponse,
  parseNumber,
  resolveUserIdentity,
  roundPrice,
} from "./utils";

// In-memory Phase 1 safety state (per edge isolate; Phase 2 moves to Redis)
const TOPUP_IDEMPOTENCY_CACHE = new Map<string, { payload: Record<string, unknown>; expiresAt: number }>();
const TOPUP_LAST_FIRED = new Map<string, number>();
const TOPUP_DAILY_SPEND = new Map<string, { amount: number; windowStart: number }>();

const DAY_MS = 24 * 60 * 60 * 1000;

export function resetTopupSafetyState(): void {
  TOPUP_IDEMPOTENCY_CACHE.clear();
  TOPUP_LAST_FIRED.clear();
  TOPUP_DAILY_SPEND.clear();
}

function getTopupLimits(env: McpEnv) {
  return {
    minUsd: parseNumber(env.MCP_TOPUP_MIN_USD) ?? 5,
    maxPerCallUsd: parseNumber(env.MCP_TOPUP_MAX_PER_CALL_USD) ?? 100,
    dailyCapUsd: parseNumber(env.MCP_TOPUP_DAILY_CAP_USD) ?? 200,
    cooldownMs: parseNumber(env.MCP_TOPUP_COOLDOWN_MS) ?? 5 * 60 * 1000,
  };
}

function getDailySpent(userId: string): number {
  const entry = TOPUP_DAILY_SPEND.get(userId);
  if (!entry) return 0;
  if (Date.now() - entry.windowStart >= DAY_MS) {
    TOPUP_DAILY_SPEND.delete(userId);
    return 0;
  }
  return entry.amount;
}

function recordDailySpend(userId: string, amount: number): void {
  const now = Date.now();
  const entry = TOPUP_DAILY_SPEND.get(userId);
  if (!entry || now - entry.windowStart >= DAY_MS) {
    TOPUP_DAILY_SPEND.set(userId, { amount, windowStart: now });
  } else {
    entry.amount += amount;
  }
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

async function fetchStripeCards(
  userId: string,
  env: McpEnv,
  fetchFn: typeof fetch
): Promise<{ hasPaymentMethod: boolean; summary?: Record<string, unknown> }> {
  try {
    const customerRes = await fetchFn(`${getLagoBase(env)}/api/v1/customers/${userId}`, {
      method: "GET",
      headers: withOriginHeaders(
        {
          Authorization: `Bearer ${env.LAGO_API_KEY}`,
          "Content-Type": "application/json",
        },
        env.PUBLICAI_ORIGIN_SECRET
      ),
    });
    if (!customerRes.ok) return { hasPaymentMethod: false };
    const customerJson = (await customerRes.json()) as {
      customer?: { billing_configuration?: { provider_customer_id?: string } };
    };
    const stripeId = customerJson.customer?.billing_configuration?.provider_customer_id;
    if (!stripeId || !env.STRIPE_API_KEY) return { hasPaymentMethod: false };

    const pmRes = await fetchFn(
      `https://api.stripe.com/v1/customers/${stripeId}/payment_methods?type=card`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}` },
      }
    );
    if (!pmRes.ok) return { hasPaymentMethod: false };
    const pmJson = (await pmRes.json()) as { data?: Array<{ card?: Record<string, unknown> }> };
    const cards = pmJson.data || [];
    if (cards.length === 0) return { hasPaymentMethod: false };
    const first = cards[0].card;
    return {
      hasPaymentMethod: true,
      summary: first
        ? { brand: first.brand, last4: first.last4, exp_month: first.exp_month, exp_year: first.exp_year }
        : undefined,
    };
  } catch {
    return { hasPaymentMethod: false };
  }
}

async function fetchCheckoutUrl(userId: string, env: McpEnv, fetchFn: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchFn(`${getLagoBase(env)}/api/v1/customers/${userId}/checkout_url`, {
      method: "POST",
      headers: withOriginHeaders(
        {
          Authorization: `Bearer ${env.LAGO_API_KEY}`,
          "Content-Type": "application/json",
        },
        env.PUBLICAI_ORIGIN_SECRET
      ),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { customer?: { checkout_url?: string } };
    return data.customer?.checkout_url || null;
  } catch {
    return null;
  }
}

async function fetchPortalUrl(userId: string, env: McpEnv, fetchFn: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchFn(`${getLagoBase(env)}/api/v1/customers/${userId}/portal_url`, {
      method: "GET",
      headers: withOriginHeaders(
        {
          Authorization: `Bearer ${env.LAGO_API_KEY}`,
          "Content-Type": "application/json",
        },
        env.PUBLICAI_ORIGIN_SECRET
      ),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { customer?: { portal_url?: string } };
    return data.customer?.portal_url || null;
  } catch {
    return null;
  }
}

export async function getAccountBalanceHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const env = getEnv(envOverride);
  const resolved = await resolveUserIdentity(request, context, env, fetchFn);
  if (!resolved.ok) return resolved.response;

  const { userId } = resolved.identity;
  const lagoHeaders = withOriginHeaders(
    {
      Authorization: `Bearer ${env.LAGO_API_KEY}`,
      "Content-Type": "application/json",
    },
    env.PUBLICAI_ORIGIN_SECRET
  );

  const [walletsRes, stripeInfo, portalUrl] = await Promise.all([
    fetchFn(`${getLagoBase(env)}/api/v1/wallets?external_customer_id=${encodeURIComponent(userId)}`, {
      method: "GET",
      headers: lagoHeaders,
    }),
    fetchStripeCards(userId, env, fetchFn),
    fetchPortalUrl(userId, env, fetchFn),
  ]);

  if (!walletsRes.ok) {
    return errorResponse("Failed to fetch wallet balance from Lago", "api_error", 502);
  }

  const walletsJson = (await walletsRes.json()) as { wallets?: Array<Record<string, any>> };
  const activeWallet = (walletsJson.wallets || []).find((w) => w.status === "active");
  if (!activeWallet) {
    return errorResponse("No active wallet found for this account", "not_found", 404);
  }

  const topupPermission = isTopupAllowedForCaller(resolved.identity);
  const limits = getTopupLimits(env);
  const dailyRemaining = Math.max(0, roundPrice(limits.dailyCapUsd - getDailySpent(userId)));

  return jsonResponse({
    wallet_id: activeWallet.lago_id,
    status: activeWallet.status,
    currency: activeWallet.currency || "USD",
    credits_balance: parseNumber(activeWallet.credits_balance) ?? 0,
    ongoing_balance: parseNumber(activeWallet.credits_ongoing_balance) ?? 0,
    has_payment_method: stripeInfo.hasPaymentMethod,
    ...(stripeInfo.summary ? { payment_method_summary: stripeInfo.summary } : {}),
    agentic_topup_enabled: topupPermission.allowed,
    ...(topupPermission.reason ? { agentic_topup_disabled_reason: topupPermission.reason } : {}),
    agentic_topup_limits: {
      min_usd: limits.minUsd,
      max_per_call_usd: limits.maxPerCallUsd,
      daily_cap_usd: limits.dailyCapUsd,
      daily_remaining_usd: dailyRemaining,
    },
    billing_portal_url: portalUrl,
  });
}

export async function getUsageSummaryHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const env = getEnv(envOverride);
  const resolved = await resolveUserIdentity(request, context, env, fetchFn);
  if (!resolved.ok) return resolved.response;

  const args = await safeParseBody(request);
  const { userId } = resolved.identity;

  // Optional per-request spend lookup via LiteLLM
  if (Array.isArray(args.request_ids) && args.request_ids.length > 0) {
    const ids = args.request_ids.slice(0, 80).map(String);
    const endDate = new Date();
    const startDate = new Date(endDate.getTime() - 7 * DAY_MS);
    const fmt = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19);

    const url = new URL(`${getLitellmBase(env)}/spend/logs/v2`);
    url.searchParams.set("request_ids", ids.join(","));
    url.searchParams.set("start_date", fmt(startDate));
    url.searchParams.set("end_date", fmt(endDate));

    const spendRes = await fetchFn(url.toString(), {
      method: "GET",
      headers: withOriginHeaders(
        {
          Authorization: `Bearer ${env.LITELLM_PRICING_KEY}`,
          "Content-Type": "application/json",
        },
        env.PUBLICAI_ORIGIN_SECRET
      ),
    });
    if (!spendRes.ok) {
      return errorResponse("Failed to fetch request spend logs", "api_error", 502);
    }
    const spendJson = (await spendRes.json()) as {
      data?: Array<{ request_id: string; spend: number; model?: string; total_tokens?: number }>;
    };
    return jsonResponse({
      period: "request_ids",
      requests: (spendJson.data || []).map((r) => ({
        request_id: r.request_id,
        model: r.model,
        total_tokens: r.total_tokens,
        cost_usd: roundPrice(r.spend || 0),
      })),
    });
  }

  // Default: current billing period usage from Lago
  const usageRes = await fetchFn(
    `${getLagoBase(env)}/api/v1/customers/${encodeURIComponent(userId)}/current_usage?external_subscription_id=${encodeURIComponent(userId)}`,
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
  if (!usageRes.ok) {
    return errorResponse("Failed to fetch current usage from Lago", "api_error", 502);
  }
  const usageJson = (await usageRes.json()) as { customer_usage?: Record<string, any> };
  return jsonResponse({
    period: "current_billing_period",
    usage: usageJson.customer_usage || usageJson,
  });
}

export async function getBillingHistoryHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const env = getEnv(envOverride);
  const resolved = await resolveUserIdentity(request, context, env, fetchFn);
  if (!resolved.ok) return resolved.response;

  const args = await safeParseBody(request);
  const type = typeof args.type === "string" ? args.type : "all";
  const page = Math.max(1, Number(args.page) || 1);
  const perPage = Math.min(50, Math.max(1, Number(args.per_page) || 20));
  const { userId } = resolved.identity;

  const lagoHeaders = withOriginHeaders(
    {
      Authorization: `Bearer ${env.LAGO_API_KEY}`,
      "Content-Type": "application/json",
    },
    env.PUBLICAI_ORIGIN_SECRET
  );

  let walletTransactions: unknown[] = [];
  let invoices: unknown[] = [];

  if (type === "all" || type === "transactions") {
    const walletsRes = await fetchFn(
      `${getLagoBase(env)}/api/v1/wallets?external_customer_id=${encodeURIComponent(userId)}`,
      { method: "GET", headers: lagoHeaders }
    );
    if (walletsRes.ok) {
      const walletsJson = (await walletsRes.json()) as { wallets?: Array<{ lago_id: string; status: string }> };
      const active = (walletsJson.wallets || []).find((w) => w.status === "active");
      if (active) {
        const txRes = await fetchFn(
          `${getLagoBase(env)}/api/v1/wallets/${active.lago_id}/wallet_transactions?page=${page}&per_page=${perPage}`,
          { method: "GET", headers: lagoHeaders }
        );
        if (txRes.ok) {
          const txJson = (await txRes.json()) as { wallet_transactions?: unknown[] };
          walletTransactions = txJson.wallet_transactions || [];
        }
      }
    }
  }

  if (type === "all" || type === "invoices") {
    const invRes = await fetchFn(
      `${getLagoBase(env)}/api/v1/invoices?external_customer_id=${encodeURIComponent(userId)}&page=${page}&per_page=${perPage}`,
      { method: "GET", headers: lagoHeaders }
    );
    if (invRes.ok) {
      const invJson = (await invRes.json()) as { invoices?: Array<Record<string, any>> };
      invoices = (invJson.invoices || []).map((inv) => ({
        lago_id: inv.lago_id,
        number: inv.number,
        issuing_date: inv.issuing_date,
        status: inv.status,
        payment_status: inv.payment_status,
        currency: inv.currency,
        total_amount_cents: inv.total_amount_cents,
        file_url: inv.file_url || null,
      }));
    }
  }

  return jsonResponse({
    page,
    per_page: perPage,
    ...(type === "all" || type === "transactions" ? { wallet_transactions: walletTransactions } : {}),
    ...(type === "all" || type === "invoices" ? { invoices } : {}),
  });
}

export async function topUpCreditsHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const env = getEnv(envOverride);
  const resolved = await resolveUserIdentity(request, context, env, fetchFn);
  if (!resolved.ok) return resolved.response;

  const { userId } = resolved.identity;
  const permission = isTopupAllowedForCaller(resolved.identity);
  if (!permission.allowed) {
    return errorResponse(permission.reason || "Top-up disabled", "topup_disabled_for_key", 403);
  }

  const args = await safeParseBody(request);
  const amountUsd = parseNumber(args.amount_usd);
  const idempotencyKey = typeof args.idempotency_key === "string" ? args.idempotency_key.trim() : "";

  if (!idempotencyKey || idempotencyKey.length < 8) {
    return errorResponse(
      "idempotency_key (min 8 characters) is required to prevent duplicate charges.",
      "validation_error",
      400
    );
  }

  const limits = getTopupLimits(env);
  if (amountUsd === undefined || amountUsd < limits.minUsd || amountUsd > limits.maxPerCallUsd) {
    return errorResponse(
      `amount_usd must be between $${limits.minUsd} and $${limits.maxPerCallUsd}.`,
      "validation_error",
      400
    );
  }

  // 1. Check idempotency cache first
  const idemKey = `${userId}:${idempotencyKey}`;
  const cached = TOPUP_IDEMPOTENCY_CACHE.get(idemKey);
  if (cached && Date.now() < cached.expiresAt) {
    return jsonResponse({ ...cached.payload, idempotent_replay: true });
  }

  // 2. Check cooldown
  const lastFired = TOPUP_LAST_FIRED.get(userId);
  if (lastFired && Date.now() - lastFired < limits.cooldownMs) {
    const retryAfterSeconds = Math.ceil((limits.cooldownMs - (Date.now() - lastFired)) / 1000);
    return errorResponse(
      `Top-up cooldown active. Please wait ${retryAfterSeconds}s before triggering another top-up.`,
      "cooldown_active",
      429,
      { retry_after_seconds: retryAfterSeconds }
    );
  }

  // 3. Check daily spend cap
  const spentToday = getDailySpent(userId);
  if (spentToday + amountUsd > limits.dailyCapUsd) {
    return errorResponse(
      `Daily agentic top-up cap of $${limits.dailyCapUsd} would be exceeded (already topped up $${spentToday.toFixed(2)} today).`,
      "limit_exceeded",
      403,
      { daily_cap_usd: limits.dailyCapUsd, daily_spent_usd: spentToday }
    );
  }

  // 4. Verify card on file before charging
  const stripeInfo = await fetchStripeCards(userId, env, fetchFn);
  if (!stripeInfo.hasPaymentMethod) {
    const checkoutUrl = await fetchCheckoutUrl(userId, env, fetchFn);
    return errorResponse(
      "No payment method on file. Have the user add a card via checkout_url before retrying.",
      "payment_method_required",
      402,
      { checkout_url: checkoutUrl }
    );
  }

  // 5. Look up active wallet & create Lago wallet transaction
  const lagoHeaders = withOriginHeaders(
    {
      Authorization: `Bearer ${env.LAGO_API_KEY}`,
      "Content-Type": "application/json",
    },
    env.PUBLICAI_ORIGIN_SECRET
  );
  const walletRes = await fetchFn(
    `${getLagoBase(env)}/api/v1/wallets?external_customer_id=${encodeURIComponent(userId)}`,
    { method: "GET", headers: lagoHeaders }
  );
  if (!walletRes.ok) {
    return errorResponse("Failed to fetch active wallet from Lago", "api_error", 502);
  }
  const walletJson = (await walletRes.json()) as { wallets?: Array<Record<string, any>> };
  const activeWallet = (walletJson.wallets || []).find((w) => w.status === "active");
  if (!activeWallet) {
    return errorResponse("No active wallet found for user", "not_found", 404);
  }

  const reasonSuffix = typeof args.reason === "string" && args.reason.trim()
    ? ` (${args.reason.trim().slice(0, 80)})`
    : "";

  const txRes = await fetchFn(`${getLagoBase(env)}/api/v1/wallet_transactions`, {
    method: "POST",
    headers: lagoHeaders,
    body: JSON.stringify({
      wallet_transaction: {
        wallet_id: activeWallet.lago_id,
        paid_credits: amountUsd.toFixed(2),
        granted_credits: "0.0",
        name: `Agentic MCP Top-up${reasonSuffix}`,
      },
    }),
  });

  if (!txRes.ok) {
    const errText = await txRes.text();
    context.log.error(`Lago wallet_transactions failed: ${txRes.status} ${errText}`);
    return errorResponse("Failed to execute top-up transaction", "api_error", 502);
  }

  const txJson = (await txRes.json()) as { wallet_transactions?: Array<Record<string, any>> };
  const tx = txJson.wallet_transactions?.[0];
  const currentBalance = parseNumber(activeWallet.credits_ongoing_balance) ?? 0;
  const payload = {
    transaction_id: tx?.lago_id || null,
    status: tx?.status || "pending",
    amount_usd: amountUsd,
    estimated_new_balance_usd: roundPrice(currentBalance + amountUsd),
    idempotency_key: idempotencyKey,
  };

  TOPUP_LAST_FIRED.set(userId, Date.now());
  recordDailySpend(userId, amountUsd);
  TOPUP_IDEMPOTENCY_CACHE.set(idemKey, { payload, expiresAt: Date.now() + DAY_MS });

  return jsonResponse(payload);
}

export async function getPaymentSetupUrlHandler(
  request: ZuploRequest,
  context: ZuploContext,
  envOverride?: McpEnv,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  const env = getEnv(envOverride);
  const resolved = await resolveUserIdentity(request, context, env, fetchFn);
  if (!resolved.ok) return resolved.response;

  const { userId } = resolved.identity;
  const [checkoutUrl, portalUrl] = await Promise.all([
    fetchCheckoutUrl(userId, env, fetchFn),
    fetchPortalUrl(userId, env, fetchFn),
  ]);

  if (!checkoutUrl && !portalUrl) {
    return errorResponse("Failed to generate payment setup URLs", "api_error", 502);
  }

  return jsonResponse({
    checkout_url: checkoutUrl,
    billing_portal_url: portalUrl,
  });
}
