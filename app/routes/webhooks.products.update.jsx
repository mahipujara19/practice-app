import { handleProductWebhook } from "../product-webhooks.server";
import { syncProductFromWebhook } from "../db.mongo.server";

/**
 * products/update → upsert the product into MongoDB (HMAC-verified,
 * idempotent). Updates that arrive out of order (older updated_at than the
 * stored copy) are acknowledged but not applied.
 */
export const action = ({ request }) =>
  handleProductWebhook(request, syncProductFromWebhook);
