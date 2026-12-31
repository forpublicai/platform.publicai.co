import { ZuploContext, ZuploRequest, environment } from "@zuplo/runtime";
import { withOriginHeaders } from "./origin-headers";

interface RawLiteLLMModelInfoEntry {
  model_name?: string;
  model_info?: {
    access_groups?: string[];
    input_cost_per_token?: number | string;
    output_cost_per_token?: number | string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface PublicPricingEntry {
  model_name: string;
  model_info: {
    input_cost_per_token: number | string | undefined;
    output_cost_per_token: number | string | undefined;
  };
}

export function sanitizePricingData(rawData: {
  data?: RawLiteLLMModelInfoEntry[];
}): { data: PublicPricingEntry[] } {
  const entries = Array.isArray(rawData?.data) ? rawData.data : [];
  const deduped = new Map<string, PublicPricingEntry>();

  for (const entry of entries) {
    const modelName = entry?.model_name;
    const info = entry?.model_info;
    if (!modelName || !info) {
      continue;
    }

    // Only expose models explicitly published to the public "api" access group
    if (!Array.isArray(info.access_groups) || !info.access_groups.includes("api")) {
      continue;
    }

    const projected: PublicPricingEntry = {
      model_name: modelName,
      model_info: {
        input_cost_per_token: info.input_cost_per_token,
        output_cost_per_token: info.output_cost_per_token,
      },
    };

    const existing = deduped.get(modelName);
    if (!existing) {
      deduped.set(modelName, projected);
    } else if (
      existing.model_info.input_cost_per_token === undefined &&
      projected.model_info.input_cost_per_token !== undefined
    ) {
      // Prefer a duplicate deployment entry that carries token pricing
      deduped.set(modelName, projected);
    }
  }

  return { data: Array.from(deduped.values()) };
}

export default async function (
  request: ZuploRequest,
  context: ZuploContext
) {
  context.log.info("Pricing handler called");

  try {
    const litellmBase = environment.LITELLM_API_BASE || "https://api-internal.publicai.co";

    // Fetch pricing data from the internal API
    const pricingResponse = await fetch(
      `${litellmBase}/v1/model/info`,
      {
        method: "GET",
        headers: withOriginHeaders({
          "Authorization": `Bearer ${environment.LITELLM_PRICING_KEY}`,
          "Content-Type": "application/json",
        })
      }
    );

    if (!pricingResponse.ok) {
      const errorText = await pricingResponse.text();
      context.log.error(`Failed to fetch pricing data: Status ${pricingResponse.status}, Error: ${errorText}`);

      return new Response(
        JSON.stringify({
          error: {
            message: "Failed to fetch pricing information",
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

    const rawPricingData = await pricingResponse.json();
    const sanitizedPricingData = sanitizePricingData(rawPricingData);
    context.log.info(
      `Pricing data retrieved successfully (${sanitizedPricingData.data.length} public API models)`
    );

    // Return strictly sanitized public pricing data
    return new Response(
      JSON.stringify(sanitizedPricingData),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=60"
        }
      }
    );
  } catch (error) {
    context.log.error(`Error fetching pricing data: ${error}`);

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
