import { handleProductWebhook } from "../product-webhooks.server";
import { deleteProductFromWebhook } from "../db.mongo.server";

/**
 * products/delete → mark the product deleted in MongoDB (HMAC-verified,
 * idempotent). It's kept as a tombstone so a late products/update can't
 * bring it back.
 */
export const action = ({ request }) =>
  handleProductWebhook(request, deleteProductFromWebhook);
