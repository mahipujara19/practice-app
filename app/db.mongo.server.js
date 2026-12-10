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
    title: String,
    handle: String,
    status: String, // ACTIVE | DRAFT | ARCHIVED (normalized to upper case)
    price: String, // first variant's price
    shopifyUpdatedAt: Date,
    lastSyncedAt: Date,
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

/** Map a products/create or products/update webhook payload to a Product. */
function productFromWebhookPayload(payload) {
  return {
    shopifyId:
      payload.admin_graphql_api_id ?? `gid://shopify/Product/${payload.id}`,
    title: payload.title,
    handle: payload.handle,
    status: payload.status?.toUpperCase(),
    price: payload.variants?.[0]?.price ?? null,
    shopifyUpdatedAt: payload.updated_at ? new Date(payload.updated_at) : null,
  };
}

/** Map an Admin GraphQL Product node to a Product. */
export function productFromGraphql(node) {
  return {
    shopifyId: node.id,
    title: node.title,
    handle: node.handle,
    status: node.status,
    price: node.variants?.nodes?.[0]?.price ?? null,
    shopifyUpdatedAt: node.updatedAt ? new Date(node.updatedAt) : null,
  };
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

  try {
    await ProcessedWebhook.create({ webhookId, topic, shop });
  } catch (error) {
    if (isDuplicateKeyError(error)) return { status: "duplicate" };
    throw error;
  }

  try {
    const product = productFromWebhookPayload(payload);
    let stale = false;
    try {
      await Product.bulkWrite([productUpsertOp(product)]);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      stale = true;
    }
    return { status: "processed", stale, shopifyId: product.shopifyId };
  } catch (error) {
    await ProcessedWebhook.deleteOne({ webhookId }).catch(() => {});
    throw error;
  }
}
