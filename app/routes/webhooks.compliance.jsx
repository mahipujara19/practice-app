/**
 * Mandatory privacy (GDPR) webhooks: customers/data_request,
 * customers/redact and shop/redact. HMAC-verified by authenticate.webhook.
 *
 * The only shopper data this app stores is the email on a back-in-stock
 * request (no names, addresses or orders).
 */
import { authenticate } from "../shopify.server";
import { redactShopData } from "../db.mongo.server";
import { findShopperData, redactShopDemand, redactShopper } from "../restock-demand.server";

export const action = async ({ request }) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  const name = String(topic).toLowerCase().replace(/_/g, "/").replace("customers/data/request", "customers/data_request");
  const emails = [payload?.customer?.email].filter(Boolean);

  try {
    if (name === "customers/data_request") {
      const records = await findShopperData(shop, emails);
      // Nothing is sent automatically: the merchant answers the request. Log
      // what we hold (count only, never the email) so it can be exported.
      console.log(`[privacy] ${shop}: data request, ${records.length} back-in-stock request(s) held`);
    } else if (name === "customers/redact") {
      const deleted = await redactShopper(shop, emails);
      console.log(`[privacy] ${shop}: customer redacted, ${deleted} request(s) deleted`);
    } else if (name === "shop/redact") {
      await Promise.all([redactShopDemand(shop), redactShopData(shop)]);
      console.log(`[privacy] ${shop}: all shop data deleted`);
    }
  } catch (error) {
    console.error(`[privacy] ${shop}: ${topic} failed: ${error.message}`);
    return new Response(null, { status: 500 }); // Shopify retries
  }
  return new Response();
};
