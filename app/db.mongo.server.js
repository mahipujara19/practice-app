/**
 * MongoDB (Mongoose) connection, models and product sync helpers.
 *
 * The connection is cached on globalThis so Vite HMR re-importing this module
 * in development reuses one connection instead of opening a new one each time.
 */
/* global globalThis */
import mongoose from "mongoose";

/* -------------------------------------------------------------------------- */
/*                                 Connection                                 */
/* -------------------------------------------------------------------------- */

const cache = (globalThis.__mongoose ??= { conn: null, promise: null });

/**
 * Connect once and reuse the connection. Also makes sure the unique indexes
 * exist before anything relies on them for idempotency.
 */
export async function connectMongo() {
  if (cache.conn) return cache.conn;

  if (!cache.promise) {
    // `shopify app dev` doesn't always pass .env values to the server, so
    // load it in development if MONGODB_URI is missing.
    if (!process.env.MONGODB_URI && process.env.NODE_ENV !== "production") {
      try {
        process.loadEnvFile(".env");
      } catch {
        // no .env file: fall through to the error below
      }
    }
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI is not set.");

    cache.promise = mongoose
      .connect(uri, {
        // Fail fast: Shopify gives a webhook 5 seconds to respond.
        serverSelectionTimeoutMS: 4000,
      })
      .then(async (conn) => {
        await Promise.all([Product.init(), ProcessedWebhook.init()]);
        return conn;
      })
      .catch((error) => {
        cache.promise = null; // let the next call retry
        throw error;
      });
  }

  cache.conn = await cache.promise;
  return cache.conn;
}

/* -------------------------------------------------------------------------- */
/*                                   Models                                   */
/* -------------------------------------------------------------------------- */

const productSchema = new mongoose.Schema(
  {
    // Admin GraphQL ID, e.g. gid://shopify/Product/123. Same format from
    // webhooks (admin_graphql_api_id) and from reconciliation (id).
    shopifyId: { type: String, required: true, unique: true },
    shop: { type: String, index: true }, // myshopify domain the product belongs to
    title: String,
    handle: String,
    description: String, // descriptionHtml / body_html
    productType: String,
    vendor: String,
    status: String, // ACTIVE | DRAFT | ARCHIVED (normalized to upper case)
    // Variant fields come from the product's first variant.
    price: String,
    compareAtPrice: String,
    sku: String,
    inventoryQty: Number,
    imageUrl: String, // featured image
    publishedToOnlineStore: Boolean,
    shopifyUpdatedAt: Date,
    lastSyncedAt: Date,
    // Set when the product is deleted in Shopify (tombstone; see markProductDeleted).
    deletedAt: { type: Date, default: null },
  },
  { collection: "product" },
);

const processedWebhookSchema = new mongoose.Schema(
  {
    webhookId: { type: String, required: true, unique: true },
    topic: String,
    shop: String,
    processedAt: { type: Date, default: Date.now },
  },
  { collection: "processed_webhooks" },
);

// Reuse compiled models across HMR reloads (avoids OverwriteModelError).
export const Product =
  mongoose.models.Product ?? mongoose.model("Product", productSchema);
export const ProcessedWebhook =
  mongoose.models.ProcessedWebhook ??
  mongoose.model("ProcessedWebhook", processedWebhookSchema);

/* -------------------------------------------------------------------------- */
/*                                Sync helpers                                */
/* -------------------------------------------------------------------------- */

const isDuplicateKeyError = (error) => error?.code === 11000;

/**
 * Build an upsert that only applies if the incoming data is at least as new
 * as what's stored. If a newer version is already stored, the filter matches
 * nothing, the upsert tries to insert a second doc with the same shopifyId,
 * and the unique index rejects it with E11000: we treat that as "stale".
 */
export function productUpsertOp(product, syncedAt = new Date()) {
  return {
    updateOne: {
      filter: {
        shopifyId: product.shopifyId,
        $or: [
          { shopifyUpdatedAt: { $lte: product.shopifyUpdatedAt } },
          { shopifyUpdatedAt: null },
        ],
      },
      update: { $set: { ...product, lastSyncedAt: syncedAt } },
      upsert: true,
    },
  };
}

/** Drop undefined keys so $set never writes fields the source didn't send. */
const defined = (obj) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

const toNumberOrNull = (value) =>
  value === null || value === undefined || value === "" ? null : Number(value);

/**
 * Map a products/create or products/update webhook payload (REST product
 * shape) to a Product. REST `published_at` is the Online Store publish date,
 * so null means "not published to the Online Store".
 */
export function productFromWebhookPayload(payload, shop) {
  const variant = payload.variants?.[0];
  const imageUrl =
    payload.image?.src ??
    payload.images?.[0]?.src ??
    payload.media?.[0]?.preview_image?.src ??
    null;

  return defined({
    shopifyId:
      payload.admin_graphql_api_id ?? `gid://shopify/Product/${payload.id}`,
    shop,
    title: payload.title,
    handle: payload.handle,
    description: payload.body_html ?? null,
    productType: payload.product_type ?? null,
    vendor: payload.vendor ?? null,
    status: payload.status?.toUpperCase(),
    price: variant?.price ?? null,
    compareAtPrice: variant?.compare_at_price ?? null,
    sku: variant?.sku ?? null,
    inventoryQty: toNumberOrNull(variant?.inventory_quantity),
    imageUrl,
    publishedToOnlineStore:
      "published_at" in payload ? payload.published_at != null : undefined,
    shopifyUpdatedAt: payload.updated_at ? new Date(payload.updated_at) : null,
  });
}

/**
 * Map a product from app/shopify-catalog.server.js flattenProduct() (Admin
 * GraphQL) to a Product. publishedToOnlineStore is null when the shop has no
 * Online Store channel; it's left out so a stored value isn't wiped.
 */
export function productFromCatalog(product, shop) {
  return defined({
    shopifyId: product.id,
    shop,
    title: product.title,
    handle: product.handle,
    description: product.descriptionHtml ?? null,
    productType: product.productType ?? null,
    vendor: product.vendor ?? null,
    status: product.status,
    price: product.price ?? null,
    compareAtPrice: product.compareAtPrice ?? null,
    sku: product.sku ?? null,
    inventoryQty: toNumberOrNull(product.inventoryQuantity),
    imageUrl: product.imageUrl ?? null,
    publishedToOnlineStore: product.publishedToOnlineStore ?? undefined,
    shopifyUpdatedAt: product.updatedAt ? new Date(product.updatedAt) : null,
  });
}

// Later than any real updated_at, so the stale guard rejects every update
// that arrives after a delete. Shopify never reuses product IDs.
const TOMBSTONE_DATE = new Date(8.64e15);

/** Tombstone one product. Idempotent. */
function markProductDeleted(shopifyId, shop, now = new Date()) {
  return Product.updateOne(
    { shopifyId },
    {
      $set: { shop, deletedAt: now, lastSyncedAt: now, shopifyUpdatedAt: TOMBSTONE_DATE },
      $setOnInsert: { shopifyId },
    },
    { upsert: true },
  );
}

/**
 * Claim a webhook ID. Returns false if this delivery was already processed.
 * The unique index makes this atomic across concurrent deliveries.
 */
async function claimWebhook({ webhookId, topic, shop }) {
  try {
    await ProcessedWebhook.create({ webhookId, topic, shop });
    return true;
  } catch (error) {
    if (isDuplicateKeyError(error)) return false;
    throw error;
  }
}

/** Release a claim so Shopify's retry is processed after a failure. */
const releaseWebhook = (webhookId) =>
  ProcessedWebhook.deleteOne({ webhookId }).catch(() => {});

/**
 * products/delete: tombstone the product. Returns { status: "duplicate" } or
 * { status: "processed", shopifyId }.
 */
export async function deleteProductFromWebhook({ webhookId, topic, shop, payload }) {
  await connectMongo();
  if (!(await claimWebhook({ webhookId, topic, shop }))) return { status: "duplicate" };

  try {
    const shopifyId = payload.admin_graphql_api_id ?? `gid://shopify/Product/${payload.id}`;
    await markProductDeleted(shopifyId, shop);
    return { status: "processed", shopifyId };
  } catch (error) {
    await releaseWebhook(webhookId);
    throw error;
  }
}

/**
 * Reconcile: tombstone products that MongoDB has but Shopify no longer does.
 * `seenIds` are the shopifyIds returned by the full Shopify pass for `shop`.
 */
export async function markMissingProductsDeleted(shop, seenIds) {
  const now = new Date();
  const result = await Product.updateMany(
    // Scoped to this shop: other shops' products are never touched.
    { shop, shopifyId: { $nin: [...seenIds] }, deletedAt: null },
    { $set: { deletedAt: now, lastSyncedAt: now, shopifyUpdatedAt: TOMBSTONE_DATE } },
  );
  return result.modifiedCount;
}

/**
 * Record a webhook delivery and upsert its product.
 *
 * Returns { status: "duplicate" } if this webhookId was already processed,
 * otherwise { status: "processed", stale } where `stale` means Shopify sent an
 * older version than the one stored (out-of-order delivery), so it was skipped.
 *
 * The webhookId claim is a single insert guarded by a unique index, so two
 * concurrent deliveries of the same webhook can't both get past it. If the
 * product write then fails, the claim is removed so Shopify's retry runs again.
 */
export async function syncProductFromWebhook({ webhookId, topic, shop, payload }) {
  await connectMongo();
  if (!(await claimWebhook({ webhookId, topic, shop }))) return { status: "duplicate" };

  try {
    const product = productFromWebhookPayload(payload, shop);
    let stale = false;
    try {
      await Product.bulkWrite([productUpsertOp(product)]);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      stale = true;
    }
    return { status: "processed", stale, shopifyId: product.shopifyId };
  } catch (error) {
    await releaseWebhook(webhookId);
    throw error;
  }
}
