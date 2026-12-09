import { processWebhookOnce } from "../webhooks.server";

/**
 * products/update
 *
 * HMAC verification and duplicate-delivery skipping happen in
 * processWebhookOnce. Shopify can send updates out of order; compare
 * `payload.updated_at` against what you've stored before overwriting newer data.
 */
export const action = async ({ request }) =>
  processWebhookOnce(request, async ({ shop, topic, webhookId, payload }) => {
    console.log(
      `[webhook] ${topic} ${webhookId} for ${shop}: product ${payload.id} "${payload.title}" updated at ${payload.updated_at}`,
    );

    // TODO: your products/update logic, e.g. upsert the product in your database.
  });
