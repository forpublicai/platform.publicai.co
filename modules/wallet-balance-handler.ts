import { ZuploContext, ZuploRequest, environment } from "@zuplo/runtime";
import { provisionCustomer } from "./customer-provisioning";
import { withOriginHeaders } from "./origin-headers";

export default async function (
  request: ZuploRequest,
  context: ZuploContext
) {
  context.log.info("Wallet balance handler called");
  context.log.info(`Request URL: ${request.url}`);

  // Check if user is authenticated via JWT
  if (!request.user?.sub) {
    context.log.warn("No user.sub found in request - authentication failed");
    return new Response(
      JSON.stringify({
        error: {
          message: "Authentication required",
          type: "unauthorized"
        }
      }),
      {
        status: 401,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  }

  const authSub = request.user.sub;
  context.log.info(`Authenticated user sub: ${authSub}`);

  // Look up the Zuplo consumer by querying the tag.sub (Auth0 sub is stored in tags.sub)
  // The consumer's "name" field is what we use as the Lago external_customer_id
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
    return new Response(
      JSON.stringify({
        error: {
          message: "Failed to look up user account",
          type: "api_error"
        }
      }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  }

  const consumersData = await checkConsumerResponse.json();

  if (!consumersData.data || consumersData.data.length === 0) {
    context.log.warn(`No consumer found with tag.sub = ${authSub}`);
    return new Response(
      JSON.stringify({
        error: {
          message: "To access billing information, please create your first API key. Once you've created an API key, you'll be able to view your wallet balance, add credits, and manage payment methods.",
          type: "api_key_required"
        }
      }),
      {
        status: 404,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  }

  const consumer = consumersData.data[0];
  const userId = consumer.name; // This is the UUID used in Lago (e.g., "3f2428ef-d2ec-460b-b5d3-eaf027432ce0")
  context.log.info(`Found consumer: ${consumer.id}, name: ${userId} (using as Lago external_customer_id)`);

  try {
    const lagoBase = (environment.LAGO_API_BASE || "https://lago-api.publicai.co").replace(/\/+$/, "");

    // Fetch wallet balance from Lago API
    let checkWalletResponse = await fetch(
      `${lagoBase}/api/v1/wallets?external_customer_id=${userId}`,
      {
        method: "GET",
        headers: withOriginHeaders({
          "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
          "Content-Type": "application/json"
        })
      }
    );

    // Only provision if customer does not exist in Lago (HTTP 404).
    // Never trigger provisioning on 200 OK or 5xx/transient gateway errors.
    let shouldProvision = checkWalletResponse.status === 404;
    if (checkWalletResponse.ok) {
      const peekData = await checkWalletResponse.clone().json();
      const hasActive = peekData.wallets?.some((w: any) => w.status === "active");
      if (!hasActive) {
        context.log.warn(`User ${userId} exists but has no active wallet records in Lago. Triggering provisioning check...`);
        shouldProvision = true;
      }
    } else if (checkWalletResponse.status >= 500) {
      context.log.error(`Lago API returned server error ${checkWalletResponse.status} while fetching wallet for ${userId}`);
      return new Response(
        JSON.stringify({
          error: {
            message: "Billing service temporarily unavailable. Please retry shortly.",
            type: "service_unavailable"
          }
        }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    if (shouldProvision) {
      context.log.info(`Customer ${userId} not found in Lago, provisioning...`);

      const provisionResult = await provisionCustomer(userId, context);

      if (!provisionResult.success) {
        context.log.error(`Failed to provision customer: ${provisionResult.error}`);
        return new Response(
          JSON.stringify({
            error: {
              message: "Failed to provision customer account",
              type: "provisioning_error",
              details: provisionResult.error
            }
          }),
          {
            status: 500,
            headers: {
              "Content-Type": "application/json"
            }
          }
        );
      }

      context.log.info(`Customer ${userId} provisioned successfully, fetching wallet data...`);

      // Retry fetching wallet after provisioning
      checkWalletResponse = await fetch(
        `${lagoBase}/api/v1/wallets?external_customer_id=${userId}`,
        {
          method: "GET",
          headers: withOriginHeaders({
            "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
            "Content-Type": "application/json"
          })
        }
      );
    }

    if (!checkWalletResponse.ok) {
      const error = await checkWalletResponse.text();
      context.log.error(`Failed to fetch wallet balance from Lago: Status ${checkWalletResponse.status}, Error: ${error}`);

      return new Response(
        JSON.stringify({
          error: {
            message: "Failed to fetch wallet balance",
            type: "api_error",
            details: error
          }
        }),
        {
          status: 500,
          headers: {
            "Content-Type": "application/json"
          }
        }
      );
    }

    const walletData = await checkWalletResponse.json();
    context.log.info(`Wallet data retrieved: ${JSON.stringify(walletData)}`);

    // Get Stripe customer ID from Lago customer data
    let hasPaymentMethod = false;
    let paymentMethods: any[] = [];
    try {
      // Fetch customer details from Lago to get the Stripe customer ID
      const customerResponse = await fetch(
        `${lagoBase}/api/v1/customers/${userId}`,
        {
          method: "GET",
          headers: withOriginHeaders({
            "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
            "Content-Type": "application/json"
          })
        }
      );

      if (customerResponse.ok) {
        const customerData = await customerResponse.json();
        const stripeCustomerId = customerData.customer?.billing_configuration?.provider_customer_id;

        if (stripeCustomerId) {
          context.log.info(`Found Stripe customer ID from Lago: ${stripeCustomerId}`);

          // Fetch payment methods for this customer
          const paymentMethodsResponse = await fetch(
            `https://api.stripe.com/v1/customers/${stripeCustomerId}/payment_methods?type=card`,
            {
              method: "GET",
              headers: {
                "Authorization": `Bearer ${environment.STRIPE_API_KEY}`,
              }
            }
          );

          if (paymentMethodsResponse.ok) {
            const paymentMethodsData = await paymentMethodsResponse.json();
            paymentMethods = paymentMethodsData.data || [];
            hasPaymentMethod = paymentMethods.length > 0;
            context.log.info(`Customer has ${paymentMethods.length} payment method(s)`);
          } else {
            context.log.warn(`Failed to fetch payment methods from Stripe`);
          }
        } else {
          context.log.warn(`No Stripe customer ID found in Lago customer data`);
        }
      } else {
        const errorText = await customerResponse.text();
        context.log.warn(`Failed to fetch customer from Lago: ${errorText}`);
      }
    } catch (error) {
      context.log.warn(`Error checking payment method: ${error}`);
    }

    // Fetch current usage from Lago
    let currentUsage = null;
    try {
      const usageResponse = await fetch(
        `${lagoBase}/api/v1/customers/${userId}/current_usage?external_subscription_id=${userId}`,
        {
          method: "GET",
          headers: withOriginHeaders({
            "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
            "Content-Type": "application/json"
          })
        }
      );

      if (usageResponse.ok) {
        const usageData = await usageResponse.json();
        currentUsage = usageData;
        context.log.info(`Retrieved current usage data`);
      } else {
        context.log.warn(`Failed to fetch current usage: ${usageResponse.status}`);
      }
    } catch (error) {
      context.log.warn(`Error fetching current usage: ${error}`);
    }

    // Fetch customer portal URL from Lago
    let portalUrl: string | null = null;
    try {
      const portalResponse = await fetch(
        `${lagoBase}/api/v1/customers/${userId}/portal_url`,
        {
          method: "GET",
          headers: withOriginHeaders({
            "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
            "Content-Type": "application/json"
          })
        }
      );

      if (portalResponse.ok) {
        const portalData = await portalResponse.json();
        portalUrl = portalData.customer?.portal_url || null;
        context.log.info(`Retrieved customer portal URL`);
      } else {
        context.log.warn(`Failed to fetch customer portal URL: ${portalResponse.status}`);
      }
    } catch (error) {
      context.log.warn(`Error fetching customer portal URL: ${error}`);
    }

    // Sort wallets so active wallet is first (ensuring UI dashboard binds to active wallet)
    if (walletData.wallets && Array.isArray(walletData.wallets)) {
      walletData.wallets.sort((a: any, b: any) => (a.status === "active" ? -1 : (b.status === "active" ? 1 : 0)));
    }

    // Fetch wallet transactions from Lago
    let walletTransactions = [];
    const activeWallet = walletData.wallets?.find((w: any) => w.status === "active");
    if (activeWallet) {
      const walletId = activeWallet.lago_id;
      context.log.info(`Fetching transactions for active wallet ID: ${walletId}`);

      try {
        const transactionsResponse = await fetch(
          `${lagoBase}/api/v1/wallets/${walletId}/wallet_transactions?per_page=20&page=1`,
          {
            method: "GET",
            headers: withOriginHeaders({
              "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
              "Content-Type": "application/json"
            })
          }
        );

        if (transactionsResponse.ok) {
          const transactionsData = await transactionsResponse.json();
          walletTransactions = transactionsData.wallet_transactions || [];
          context.log.info(`Retrieved ${walletTransactions.length} wallet transactions`);
        } else {
          context.log.warn(`Failed to fetch wallet transactions`);
        }
      } catch (error) {
        context.log.warn(`Error fetching wallet transactions: ${error}`);
      }
    }

    // Return consolidated wallet data
    return new Response(
      JSON.stringify({
        ...walletData,
        hasPaymentMethod,
        payment_methods: paymentMethods,
        wallet_transactions: walletTransactions,
        current_usage: currentUsage,
        portal_url: portalUrl
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  } catch (error) {
    context.log.error(`Error fetching wallet data: ${error}`);

    return new Response(
      JSON.stringify({
        error: {
          message: "Internal server error",
          type: "server_error"
        }
      }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  }
}
