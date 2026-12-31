import { ZuploContext, ZuploRequest, environment } from "@zuplo/runtime";
import { topUpWallet } from "./wallet-topup";
import { withOriginHeaders } from "./origin-headers";

export const MIN_TOPUP_AMOUNT = 1;
export const MAX_TOPUP_AMOUNT = 1000;

interface TopUpRequest {
  amount: unknown;
}

function jsonError(status: number, message: string, type: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type
      }
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json"
      }
    }
  );
}

function validateAmount(amount: unknown): { valid: true; value: number } | { valid: false; message: string } {
  if (typeof amount !== "number" || !Number.isFinite(amount)) {
    return { valid: false, message: "Amount must be a valid number" };
  }

  if (amount < MIN_TOPUP_AMOUNT) {
    return { valid: false, message: `Minimum top-up amount is $${MIN_TOPUP_AMOUNT}` };
  }

  if (amount > MAX_TOPUP_AMOUNT) {
    return { valid: false, message: `Maximum top-up amount is $${MAX_TOPUP_AMOUNT}` };
  }

  if (Math.abs(amount * 100 - Math.round(amount * 100)) >= 1e-9) {
    return { valid: false, message: "Amount must have at most 2 decimal places" };
  }

  return { valid: true, value: amount };
}

export default async function (
  request: ZuploRequest,
  context: ZuploContext
) {
  context.log.info("Wallet top-up handler called");

  // Check if user is authenticated via JWT
  if (!request.user?.sub) {
    context.log.warn("No user.sub found in request - authentication failed");
    return jsonError(401, "Authentication required", "unauthorized");
  }

  const authSub = request.user.sub;
  context.log.info(`Authenticated user sub: ${authSub}`);

  // Parse request body
  let topUpData: TopUpRequest;
  try {
    topUpData = await request.json();
  } catch (error) {
    return jsonError(400, "Invalid request body", "validation_error");
  }

  const amountValidation = validateAmount(topUpData?.amount);
  if (!amountValidation.valid) {
    return jsonError(400, amountValidation.message, "validation_error");
  }
  const amount = amountValidation.value;

  // Fail closed if Stripe verification cannot be performed
  if (!environment.STRIPE_API_KEY) {
    context.log.error("STRIPE_API_KEY is not configured; refusing wallet top-up");
    return jsonError(500, "Payment verification is not configured", "configuration_error");
  }

  // Look up the Zuplo consumer by querying the tag.sub
  const checkConsumerResponse = await fetch(
    `https://dev.zuplo.com/v1/accounts/${environment.ZP_ACCOUNT_NAME}/key-buckets/${environment.ZP_API_KEY_SERVICE_BUCKET_NAME}/consumers?tag.sub=${encodeURIComponent(authSub)}`,
    {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${environment.ZP_DEVELOPER_API_KEY}`,
      },
    }
  );

  if (!checkConsumerResponse.ok) {
    context.log.error("Failed to look up consumer from Zuplo");
    return jsonError(500, "Failed to look up user account", "api_error");
  }

  const consumersData = await checkConsumerResponse.json();

  if (!consumersData.data || consumersData.data.length === 0) {
    context.log.warn(`No consumer found with tag.sub = ${authSub}`);
    return jsonError(404, "User account not found. Please create an API key first.", "user_not_found");
  }

  const consumer = consumersData.data[0];
  const userId = consumer.name;
  context.log.info(`Found consumer: ${consumer.id}, name: ${userId} (using as Lago external_customer_id)`);

  // Verify the customer has an active payment method in Stripe before creating a Lago
  // paid-credits wallet transaction (prevents unpaid pending invoice spam in Lago).
  const lagoBase = (environment.LAGO_API_BASE || "https://lago-api.publicai.co").replace(/\/+$/, "");

  let stripeCustomerId: string | undefined;
  try {
    const customerResponse = await fetch(
      `${lagoBase}/api/v1/customers/${encodeURIComponent(userId)}`,
      {
        method: "GET",
        headers: withOriginHeaders({
          "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
          "Content-Type": "application/json"
        })
      }
    );

    if (customerResponse.status === 404) {
      context.log.warn(`Lago customer not found for user ${userId}`);
      return jsonError(404, "Billing account not found. Please open the Billing page first.", "not_found");
    }

    if (!customerResponse.ok) {
      const errorText = await customerResponse.text();
      context.log.error(`Failed to fetch Lago customer ${userId}: Status ${customerResponse.status}, Error: ${errorText}`);
      return jsonError(503, "Billing service temporarily unavailable. Please retry shortly.", "service_unavailable");
    }

    const customerData = await customerResponse.json();
    stripeCustomerId = customerData.customer?.billing_configuration?.provider_customer_id;
  } catch (error) {
    context.log.error(`Error fetching Lago customer ${userId}: ${error}`);
    return jsonError(503, "Billing service temporarily unavailable. Please retry shortly.", "service_unavailable");
  }

  if (!stripeCustomerId) {
    context.log.warn(`User ${userId} has no Stripe customer ID on file`);
    return jsonError(402, "A payment method is required to top up your wallet. Please add a payment method first.", "payment_method_required");
  }

  try {
    const paymentMethodsResponse = await fetch(
      `https://api.stripe.com/v1/customers/${encodeURIComponent(stripeCustomerId)}/payment_methods?limit=1`,
      {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${environment.STRIPE_API_KEY}`,
        }
      }
    );

    if (!paymentMethodsResponse.ok) {
      const errorText = await paymentMethodsResponse.text();
      context.log.error(`Failed to verify Stripe payment methods for ${stripeCustomerId}: Status ${paymentMethodsResponse.status}, Error: ${errorText}`);
      return jsonError(503, "Unable to verify payment method right now. Please retry shortly.", "payment_verification_unavailable");
    }

    const paymentMethodsData = await paymentMethodsResponse.json();
    const hasPaymentMethod = Array.isArray(paymentMethodsData.data) && paymentMethodsData.data.length > 0;

    if (!hasPaymentMethod) {
      context.log.warn(`User ${userId} (Stripe ${stripeCustomerId}) has no payment method on file`);
      return jsonError(402, "A payment method is required to top up your wallet. Please add a payment method first.", "payment_method_required");
    }
  } catch (error) {
    context.log.error(`Error verifying Stripe payment methods for ${stripeCustomerId}: ${error}`);
    return jsonError(503, "Unable to verify payment method right now. Please retry shortly.", "payment_verification_unavailable");
  }

  // Use shared wallet top-up helper (Lago creates a pending paid_credits transaction
  // and only settles/adds credits after Stripe confirms payment via webhook).
  const result = await topUpWallet(userId, amount, context);

  if (!result.success) {
    const isNotFound = result.error?.includes("No active wallet found") || result.error?.includes("No wallet found");
    const statusCode = isNotFound ? 404 : 500;
    return jsonError(statusCode, result.error || "Failed to top up wallet", statusCode === 404 ? "not_found" : "api_error");
  }

  // Return transaction in expected format - frontend will check status (settled vs pending)
  return new Response(
    JSON.stringify({
      wallet_transaction: result.transaction
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json"
      }
    }
  );
}
