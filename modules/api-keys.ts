import { ZuploContext, ZuploRequest } from "@zuplo/runtime";
import {
  createZuploErrorResponse,
  lookupConsumerBySub,
  zuploControlPlaneFetch,
} from "./zuplo-consumer";

export default async function (request: ZuploRequest, context: ZuploContext) {
  const sub = request.user?.sub;
  if (!sub) {
    context.log.warn("No user.sub found in API key request - authentication failed");
    return new Response(
      JSON.stringify({
        error: "Authentication required",
        type: "unauthorized",
        retryable: false,
      }),
      {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  let body: Record<string, any>;
  try {
    body = await request.json();
  } catch (err) {
    context.log.warn(`Invalid JSON in API key request for sub ${sub}: ${err}`);
    return new Response(
      JSON.stringify({
        error: "Invalid JSON request body",
        type: "invalid_request",
        retryable: false,
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    context.log.warn(`Non-object JSON body in API key request for sub ${sub}`);
    return new Response(
      JSON.stringify({
        error: "Request body must be a JSON object",
        type: "invalid_request",
        retryable: false,
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  // Validate email is present
  if (!body.email || typeof body.email !== "string") {
    return new Response(
      JSON.stringify({ error: "Email is required" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  context.log.info(`API key request received for sub: ${sub}`);

  // Check whether consumer exists by searching for consumer with tag.sub
  const lookupResult = await lookupConsumerBySub(sub, context);
  if (!lookupResult.ok) {
    return createZuploErrorResponse(lookupResult.error, "flat");
  }

  // Consumer Exists - issue API key to the consumer
  if (lookupResult.consumer) {
    const existingConsumer = lookupResult.consumer;
    context.log.info(
      `Found existing consumer: ${existingConsumer.name} for sub: ${sub}`
    );

    const createKeyResult = await zuploControlPlaneFetch({
      operation: "create_consumer_api_key",
      path: `/consumers/${encodeURIComponent(existingConsumer.name)}/keys`,
      method: "POST",
      body: {
        description: body.description ?? "API Key",
        // Add expiresOn if provided in body
        ...(body.expiresOn && { expiresOn: body.expiresOn }),
      },
      context,
      subject: existingConsumer.name,
      retryable: false,
    });

    if (!createKeyResult.ok) {
      return createZuploErrorResponse(createKeyResult.error, "flat");
    }

    const newApiKey = createKeyResult.data;
    context.log.info(
      `Created new API key: ${newApiKey?.id} for existing consumer: ${existingConsumer.name}`
    );

    return new Response(
      JSON.stringify(newApiKey),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  // Consumer does not exist - create new consumer with API key
  context.log.info(
    `No existing consumer found for sub: ${sub}, creating new consumer with API key`
  );

  const createConsumerResult = await zuploControlPlaneFetch({
    operation: "create_consumer_with_api_key",
    path: "/consumers?with-api-key=true",
    method: "POST",
    body: {
      name: crypto.randomUUID(),
      managers: [
        { email: body.email, sub: sub },
      ],
      description: body.description ?? "API Key",
      tags: {
        sub: sub,
        email: body.email,
      },
      metadata: {
        plan: "free",
      },
    },
    context,
    subject: sub,
    retryable: false,
  });

  if (!createConsumerResult.ok) {
    return createZuploErrorResponse(createConsumerResult.error, "flat");
  }

  context.log.info(`Created new consumer with API key for sub: ${sub}`);
  return createConsumerResult.data;
}