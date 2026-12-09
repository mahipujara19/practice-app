/**
 * Shared webhook handling: HMAC verification + idempotency.
 *
 * Shopify delivers webhooks "at least once": retries and redeliveries reuse the
 * same X-Shopify-Webhook-Id. We record each ID in the WebhookDelivery table
 * before doing any work. The primary key makes the claim atomic, so two
 * concurrent copies of one delivery can't both be processed.
 */
import { Prisma } from "@prisma/client";
import { authenticate } from "./shopify.server";
import db from "./db.server";

/** Response header the test script reads to tell processed vs skipped apart. */
const STATUS_HEADER = "X-Webhook-Status";

/**
 * Try to claim a delivery. Returns true if this is the first time we've seen
 * the webhook ID, false if it's a duplicate.
 */
async function claimDelivery({ webhookId, shop, topic }) {
  try {
    await db.webhookDelivery.create({ data: { webhookId, shop, topic } });
    return true;
  } catch (error) {
    // P2002 = unique constraint violation: this webhook ID is already recorded.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Verify a webhook, skip it if it's a duplicate, otherwise run `handler`.
 *
 * - Invalid HMAC: authenticate.webhook throws a 401 Response, which React
 *   Router returns as-is.
 * - Duplicate: 200 without running the handler, so Shopify stops retrying.
 * - Handler error: the claim is released and we return 500, so Shopify's
 *   retry gets processed instead of being skipped as a duplicate.
 *
 * @param {Request} request
 * @param {(context: Awaited<ReturnType<typeof authenticate.webhook>>) => Promise<void>} handler
 */
export async function processWebhookOnce(request, handler) {
  const context = await authenticate.webhook(request);
  const { webhookId, shop, topic } = context;

  const isFirstDelivery = await claimDelivery({ webhookId, shop, topic });
  if (!isFirstDelivery) {
    console.log(`[webhook] ${topic} ${webhookId} for ${shop}: duplicate, skipped`);
    return new Response(null, {
      status: 200,
      headers: { [STATUS_HEADER]: "duplicate" },
    });
  }

  try {
    await handler(context);
    await db.webhookDelivery.update({
      where: { webhookId },
      data: { processedAt: new Date() },
    });
  } catch (error) {
    console.error(`[webhook] ${topic} ${webhookId} for ${shop}: failed`, error);
    await db.webhookDelivery
      .delete({ where: { webhookId } })
      .catch(() => {}); // best effort; don't mask the original error
    return new Response(null, {
      status: 500,
      headers: { [STATUS_HEADER]: "error" },
    });
  }

  return new Response(null, {
    status: 200,
    headers: { [STATUS_HEADER]: "processed" },
  });
}
