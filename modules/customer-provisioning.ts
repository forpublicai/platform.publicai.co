import { ZuploContext, environment } from "@zuplo/runtime";
import { getAuth0UserBySub } from "./auth0-helper";
import { withOriginHeaders } from "./origin-headers";

export interface ProvisionCustomerResult {
  success: boolean;
  userId: string;
  error?: string;
}

/**
 * Provisions a complete customer setup in Lago including:
 * - Customer record
 * - Wallet with $2 welcome credits
 * - Pay-as-you-go subscription
 *
 * @param userId - The external customer ID (UUID)
 * @param context - Zuplo context for logging
 * @returns Promise with provisioning result
 */
export async function provisionCustomer(
  userId: string,
  context: ZuploContext
): Promise<ProvisionCustomerResult> {
  try {
    // Get consumer details from Zuplo
    const getConsumerResponse = await fetch(
      `https://dev.zuplo.com/v1/accounts/${environment.ZP_ACCOUNT_NAME}/key-buckets/${environment.ZP_API_KEY_SERVICE_BUCKET_NAME}/consumers/${userId}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${environment.ZP_DEVELOPER_API_KEY}`,
        },
      }
    );

    if (!getConsumerResponse.ok) {
      const error = "Failed to get consumer from Zuplo";
      context.log.error(error);
      return { success: false, userId, error };
    }

    const consumerResponse = await getConsumerResponse.json();
    const userSubFromTags = consumerResponse.tags?.sub;

    // Try to get email and name from Auth0 first
    let userEmail = consumerResponse.tags?.email;
    let userName = consumerResponse.name || userId;

    if (userSubFromTags && environment.AUTH0_CLIENT_ID && environment.AUTH0_CLIENT_SECRET) {
      context.log.info(`Fetching user info from Auth0 for sub: ${userSubFromTags}`);
      const auth0User = await getAuth0UserBySub(userSubFromTags, context);

      if (auth0User) {
        // Use Auth0 email if available (more reliable than consumer tags)
        if (auth0User.email) {
          userEmail = auth0User.email;
          context.log.info(`Using Auth0 email: ${userEmail}`);
        }

        // Use Auth0 name if available
        if (auth0User.name) {
          userName = auth0User.name;
          context.log.info(`Using Auth0 name: ${userName}`);
        } else if (auth0User.given_name || auth0User.family_name) {
          // Construct name from given_name and family_name
          userName = [auth0User.given_name, auth0User.family_name].filter(Boolean).join(" ");
          context.log.info(`Constructed name from Auth0: ${userName}`);
        }
      }
    }

    context.log.info(`Consumer email: ${userEmail}, name: ${userName}`);

    const lagoBase = (environment.LAGO_API_BASE || "https://lago-api.publicai.co").replace(/\/+$/, "");

    // Check if customer already exists in Lago
    const checkCustomerResponse = await fetch(
      `${lagoBase}/api/v1/customers/${userId}`,
      {
        method: "GET",
        headers: withOriginHeaders({
          "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
          "Content-Type": "application/json"
        })
      }
    );

    let customerExists = checkCustomerResponse.ok;

    if (!customerExists) {
      // Create customer
      const createCustomerResponse = await fetch(
        `${lagoBase}/api/v1/customers`,
        {
          method: "POST",
          headers: withOriginHeaders({
            "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
            "Content-Type": "application/json"
          }),
          body: JSON.stringify({
            customer: {
              external_id: userId,
              name: userName,
              email: userEmail || `${userId}@placeholder.com`,
              billing_configuration: {
                payment_provider: "stripe",
                payment_provider_code: environment.STRIPE_PAYMENT_PROVIDER_CODE || "stripe_test",
                sync_with_provider: true,
                sync: true
              }
            }
          })
        }
      );

      if (!createCustomerResponse.ok) {
        // If customer was created concurrently, treat as existing
        if (createCustomerResponse.status === 422) {
          const errText = await createCustomerResponse.text();
          if (errText.includes("already_exists") || errText.includes("taken")) {
            context.log.info(`Customer ${userId} was already created concurrently`);
            customerExists = true;
          } else {
            context.log.error(`Failed to create Lago customer (422): ${errText}`);
            return { success: false, userId, error: `Failed to create customer: ${errText}` };
          }
        } else {
          const error = await createCustomerResponse.text();
          context.log.error(`Failed to create Lago customer: ${error}`);
          return { success: false, userId, error: `Failed to create customer: ${error}` };
        }
      } else {
        context.log.info(`Created Lago customer: ${userId}`);
      }
    } else {
      context.log.info(`Customer ${userId} already exists in Lago`);
    }

    // Check if customer already has an active wallet before attempting creation
    const checkExistingWalletRes = await fetch(
      `${lagoBase}/api/v1/wallets?external_customer_id=${userId}`,
      {
        method: "GET",
        headers: withOriginHeaders({
          "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
          "Content-Type": "application/json"
        })
      }
    );

    let hasExistingWallet = false;
    if (checkExistingWalletRes.ok) {
      const walletList = await checkExistingWalletRes.json();
      const activeWallet = walletList.wallets?.find((w: any) => w.status === "active");
      if (activeWallet) {
        hasExistingWallet = true;
        context.log.info(`Customer ${userId} already has active wallet: ${activeWallet.lago_id}, skipping creation.`);
      }
    }

    if (!hasExistingWallet) {
      // Create wallet with $2 USD in credits
      const createWalletResponse = await fetch(
        `${lagoBase}/api/v1/wallets`,
        {
          method: "POST",
          headers: withOriginHeaders({
            "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
            "Content-Type": "application/json"
          }),
          body: JSON.stringify({
            wallet: {
              external_customer_id: userId,
              name: "Prepaid Credits",
              rate_amount: "1.0",
              currency: "USD",
              granted_credits: "2.0",
              transaction_name: "Welcome to Public AI!",
              invoice_requires_successful_payment: true
            }
          })
        }
      );

      if (createWalletResponse.ok) {
        const wallet = await createWalletResponse.json();
        context.log.info(`Created Lago wallet: ${wallet.wallet?.lago_id}`);
      } else {
        const error = await createWalletResponse.text();
        context.log.error(`Failed to create Lago wallet: ${error}`);
        // Continue even if wallet creation fails
      }
    }

    // Create subscription
    const createSubscriptionResponse = await fetch(
      `${lagoBase}/api/v1/subscriptions`,
      {
        method: "POST",
        headers: withOriginHeaders({
          "Authorization": `Bearer ${environment.LAGO_API_KEY}`,
          "Content-Type": "application/json"
        }),
        body: JSON.stringify({
          subscription: {
            external_customer_id: userId,
            external_id: userId,
            plan_code: "pay_as_you_go"
          }
        })
      }
    );

    if (createSubscriptionResponse.ok) {
      const subscription = await createSubscriptionResponse.json();
      context.log.info(`Created Lago subscription: ${subscription.subscription?.lago_id}`);
    } else {
      const error = await createSubscriptionResponse.text();
      context.log.error(`Failed to create Lago subscription: ${error}`);
      // Continue even if subscription creation fails
    }

    return { success: true, userId };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    context.log.error(`Error provisioning customer: ${errorMessage}`);
    return { success: false, userId, error: errorMessage };
  }
}
