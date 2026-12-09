import { processWebhookOnce } from "../webhooks.server";

/**
 * products/create
 *
 * HMAC verification and duplicate-delivery skipping happen in
 * processWebhookOnce. Keep the work here fast: Shopify expects a response
 * within 5 seconds, so move anything slow to a background job.
 */
export const action = async ({ request }) =>
  processWebhookOnce(request, async ({ shop, topic, webhookId, payload }) => {
    console.log(
      `[webhook] ${topic} ${webhookId} for ${shop}: product ${payload.id} "${payload.title}" created (status: ${payload.status})`,
    );

    // TODO: your products/create logic, e.g. sync the product to your database.
  });
