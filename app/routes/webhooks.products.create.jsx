import { handleProductWebhook } from "../product-webhooks.server";
import { syncProductFromWebhook } from "../db.mongo.server";

/** products/create → upsert the product into MongoDB (HMAC-verified, idempotent). */
export const action = ({ request }) =>
  handleProductWebhook(request, syncProductFromWebhook);
