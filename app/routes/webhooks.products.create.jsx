import { authenticate } from "../shopify.server";
import { syncProductFromWebhook } from "../db.mongo.server";

/**
 * products/create → upsert the product into MongoDB.
 *
 * authenticate.webhook verifies the HMAC (invalid → 401). Duplicate deliveries
 * (same X-Shopify-Webhook-Id) are skipped with 200. Errors return 500 so
 * Shopify retries.
 */
export const action = async ({ request }) => {
  const { webhookId, topic, shop, payload } = await authenticate.webhook(request);

  try {
    const result = await syncProductFromWebhook({ webhookId, topic, shop, payload });
    console.log(
      `[webhook] ${topic} ${webhookId} for ${shop}: ${result.status}` +
        (result.stale ? " (older than stored version, not applied)" : ""),
    );
    return new Response(null, {
      status: 200,
      headers: { "X-Webhook-Status": result.status },
    });
  } catch (error) {
    console.error(`[webhook] ${topic} ${webhookId} for ${shop}: failed`, error);
    return new Response(null, {
      status: 500,
      headers: { "X-Webhook-Status": "error" },
    });
  }
};
