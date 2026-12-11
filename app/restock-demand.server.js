/**
 * Storefront demand for sold-out variants:
 *  - BackInStockRequest: a shopper asked to be told when a variant is back
 *    (from the "Back in stock alert" theme block, via the app proxy).
 *  - SoldOutView: daily count of views of a sold-out variant (from the web
 *    pixel, so it only counts shoppers who allowed analytics).
 *
 * Emails are used only to tell that shopper the variant is back; they are
 * never added to marketing lists, and the compliance webhooks delete them.
 */
import mongoose from "mongoose";
import { connectMongo, defineModel } from "./db.mongo.server";

const DAY_MS = 86400000;
export const DEMAND_WINDOW_DAYS = 30;

const backInStockSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true },
    variantId: { type: String, required: true }, // gid://shopify/ProductVariant/…
    productId: { type: String, required: true },
    email: { type: String, required: true }, // lower-cased
    createdAt: { type: Date, default: Date.now },
    // Set when the merchant marks the request as notified. Notified requests
    // are deleted automatically after 90 days (TTL index below).
    notifiedAt: { type: Date, default: null },
  },
  { collection: "back_in_stock_requests" },
);
backInStockSchema.index({ shop: 1, variantId: 1, email: 1 }, { unique: true });
backInStockSchema.index({ shop: 1, notifiedAt: 1 });
backInStockSchema.index({ notifiedAt: 1 }, { expireAfterSeconds: 90 * 86400 });

const soldOutViewSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true },
    variantId: { type: String, required: true },
    productId: { type: String, required: true },
    day: { type: Date, required: true }, // UTC midnight
    views: { type: Number, default: 0 },
  },
  { collection: "sold_out_views" },
);
soldOutViewSchema.index({ shop: 1, variantId: 1, day: 1 }, { unique: true });
soldOutViewSchema.index({ day: 1 }, { expireAfterSeconds: 90 * 86400 });

export const BackInStockRequest = defineModel("BackInStockRequest", backInStockSchema);
export const SoldOutView = defineModel("SoldOutView", soldOutViewSchema);

export const variantGid = (id) => `gid://shopify/ProductVariant/${id}`;
export const productGid = (id) => `gid://shopify/Product/${id}`;

// Deliberately simple: one @, a dot in the domain, no spaces, sane length.
export const isEmail = (value) =>
  typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);

/** Save a request. Returns { created } (false when this email already waits for it). */
export async function addBackInStockRequest(shop, { variantId, productId, email }) {
  await connectMongo();
  const result = await BackInStockRequest.updateOne(
    { shop, variantId, email: email.toLowerCase() },
    // Asking again after being notified starts a fresh wait.
    { $set: { productId, notifiedAt: null }, $setOnInsert: { createdAt: new Date() } },
    { upsert: true },
  );
  return { created: result.upsertedCount > 0 };
}

/** Count one view of a sold-out variant for today. */
export async function recordSoldOutView(shop, { variantId, productId }) {
  await connectMongo();
  const now = new Date();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  await SoldOutView.updateOne(
    { shop, variantId, day },
    { $inc: { views: 1 }, $setOnInsert: { productId } },
    { upsert: true },
  );
}

/**
 * Demand per variant: { [variantId]: { waiting, views } } — open back-in-stock
 * requests and sold-out views in the last DEMAND_WINDOW_DAYS days.
 */
export async function getDemand(shop) {
  await connectMongo();
  const since = new Date(Date.now() - DEMAND_WINDOW_DAYS * DAY_MS);
  const [waiting, views] = await Promise.all([
    BackInStockRequest.aggregate([
      { $match: { shop, notifiedAt: null } },
      { $group: { _id: "$variantId", count: { $sum: 1 } } },
    ]),
    SoldOutView.aggregate([
      { $match: { shop, day: { $gte: since } } },
      { $group: { _id: "$variantId", count: { $sum: "$views" } } },
    ]),
  ]);
  const demand = {};
  for (const row of waiting) demand[row._id] = { waiting: row.count, views: 0 };
  for (const row of views) demand[row._id] = { waiting: demand[row._id]?.waiting ?? 0, views: row.count };
  return demand;
}

/** Shoppers waiting for one variant (oldest first). */
export async function getWaitlist(shop, variantId) {
  await connectMongo();
  return BackInStockRequest.find({ shop, variantId, notifiedAt: null })
    .sort({ createdAt: 1 })
    .select({ email: 1, createdAt: 1, _id: 0 })
    .lean();
}

/** Mark everyone waiting for a variant as notified. Returns how many. */
export async function markWaitlistNotified(shop, variantId) {
  await connectMongo();
  const result = await BackInStockRequest.updateMany(
    { shop, variantId, notifiedAt: null },
    { $set: { notifiedAt: new Date() } },
  );
  return result.modifiedCount;
}

/* ------------------------------ Privacy (GDPR) ---------------------------- */

/** customers/data_request: what we hold for these emails. */
export async function findShopperData(shop, emails) {
  await connectMongo();
  const list = emails.filter(Boolean).map((e) => e.toLowerCase());
  if (!list.length) return [];
  return BackInStockRequest.find({ shop, email: { $in: list } })
    .select({ email: 1, variantId: 1, createdAt: 1, notifiedAt: 1, _id: 0 })
    .lean();
}

/** customers/redact: delete a shopper's requests. */
export async function redactShopper(shop, emails) {
  await connectMongo();
  const list = emails.filter(Boolean).map((e) => e.toLowerCase());
  if (!list.length) return 0;
  return (await BackInStockRequest.deleteMany({ shop, email: { $in: list } })).deletedCount;
}

/** shop/redact (48h after uninstall): delete everything for the shop. */
export async function redactShopDemand(shop) {
  await connectMongo();
  await Promise.all([BackInStockRequest.deleteMany({ shop }), SoldOutView.deleteMany({ shop })]);
}
