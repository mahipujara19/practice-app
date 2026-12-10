/**
 * Shared handler for the products/* webhook routes.
 *
 * 1. authenticate.webhook verifies the HMAC signature against the app secret.
 *    A bad signature throws a 401 Response before any of our code runs.
 * 2. `sync` claims X-Shopify-Webhook-Id in MongoDB (unique index), so a
 *    duplicate delivery returns "duplicate" without touching data.
 * 3. Errors return 500 so Shopify retries (the claim is released first).
 *
 * The X-Webhook-Status header (processed | duplicate | error) is for our test
 * script and Postman collection; Shopify ignores it.
 */
import { authenticate } from "./shopify.server";

export async function handleProductWebhook(request, sync) {
  const { webhookId, topic, shop, payload } = await authenticate.webhook(request);

  try {
    const result = await sync({ webhookId, topic, shop, payload });
    // Duplicates and out-of-order (stale) deliveries are expected and
    // harmless, so only real changes are logged.
    if (result.status === "processed" && !result.stale) {
      console.log(`[webhook] ${topic} for ${shop}: ${result.shopifyId ?? webhookId} synced`);
    }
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
}
