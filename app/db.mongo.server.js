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
        await Promise.all([Product.init(), ProcessedWebhook.init(), SyncState.init()]);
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
    // Prices are the lowest across variants ("12.50"); sku is the first
    // variant's. inventoryQty is the total of tracked variants (null if none
    // are tracked), so multi-variant products are represented correctly.
    price: String,
    compareAtPrice: String,
    sku: String,
    inventoryQty: Number,
    variantCount: Number,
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

/** One document per shop: when the last full Shopify → MongoDB sync ran. */
const syncStateSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true, unique: true },
    lastSyncedAt: Date, // last completed full sync (changed or not)
    lastChangedAt: Date, // last full sync that actually changed something
    lastResult: {
      totalFetched: Number,
      upsertedCount: Number,
      modifiedCount: Number,
      deletedCount: Number,
      skippedStale: Number,
    },
    lastError: String,
  },
  { collection: "sync_state" },
);

/** Per-shop settings for alerts and forecasts. */
const shopSettingsSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true, unique: true },
    lowStockDefault: { type: Number, default: 5 },
    // productId -> alert level, overriding lowStockDefault
    thresholds: { type: Map, of: Number, default: {} },
    coverDays: { type: Number, default: 30 },
    salesWindowDays: { type: Number, default: 30 },
    slackWebhookUrl: { type: String, default: "" },
    dailyDigest: { type: Boolean, default: false },
    lastDigestAt: Date,
    // What the storefront blocks last received (alert levels), and the web pixel.
    storefrontHash: { type: String, default: "" },
    webPixelId: { type: String, default: "" },
  },
  { collection: "shop_settings" },
);

/** One row per changed field: the change history shown in the app. */
const productChangeSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true },
    productId: { type: String, required: true },
    title: String,
    field: String, // "created" | "deleted" | a product field
    from: mongoose.Schema.Types.Mixed,
    to: mongoose.Schema.Types.Mixed,
    source: String, // "app" | "webhook" | "sync"
    at: { type: Date, default: Date.now },
  },
  { collection: "product_changes" },
);
productChangeSchema.index({ shop: 1, at: -1 });
productChangeSchema.index({ shop: 1, productId: 1, at: -1 });
// Keep 180 days of history.
productChangeSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });

/**
 * Register a model, replacing any copy left by an earlier HMR load. Reusing
 * the old copy would keep the OLD schema, and Mongoose silently drops fields
 * the schema doesn't know (e.g. a newly added variantCount), so every sync
 * would see a difference and rewrite every product.
 */
export function defineModel(name, schema) {
  if (mongoose.models[name]) mongoose.deleteModel(name);
  return mongoose.model(name, schema);
}

export const Product = defineModel("Product", productSchema);
export const ProcessedWebhook = defineModel("ProcessedWebhook", processedWebhookSchema);
export const SyncState = defineModel("SyncState", syncStateSchema);
export const ShopSettings = defineModel("ShopSettings", shopSettingsSchema);
export const ProductChange = defineModel("ProductChange", productChangeSchema);

/* -------------------------------------------------------------------------- */
/*                                Sync helpers                                */
/* -------------------------------------------------------------------------- */

const isDuplicateKeyError = (error) => error?.code === 11000;

/* ------------------------------ Change history ---------------------------- */

/** Fields recorded in the change history, in display order. */
export const HISTORY_FIELDS = [
  "title",
  "status",
  "price",
  "compareAtPrice",
  "inventoryQty",
  "sku",
  "publishedToOnlineStore",
  "imageUrl",
  "description",
  "productType",
  "vendor",
];

const historyValue = (field, value) => {
  if (value === undefined || value === "") return null;
  if (field === "description" || field === "imageUrl") return value ? "set" : null;
  return value;
};

/**
 * Write one history row per field that differs between the stored doc and
 * the incoming product. Fields the stored doc never had are skipped, so new
 * schema fields don't flood the history. Never throws.
 */
async function recordChanges(before, after, source) {
  try {
    if (!before || before.deletedAt) return;
    const rows = [];
    for (const field of HISTORY_FIELDS) {
      if (!(field in after) || !(field in before)) continue;
      const from = historyValue(field, before[field]);
      const to = historyValue(field, after[field]);
      const changed =
        field === "description" || field === "imageUrl"
          ? (before[field] ?? "") !== (after[field] ?? "")
          : from !== to;
      if (!changed) continue;
      rows.push({
        shop: after.shop ?? before.shop,
        productId: after.shopifyId,
        title: after.title ?? before.title,
        field,
        from: field === "description" || field === "imageUrl" ? null : from,
        to: field === "description" || field === "imageUrl" ? (to ? "updated" : "removed") : to,
        source,
      });
    }
    if (rows.length) await ProductChange.insertMany(rows);
  } catch (error) {
    console.warn(`[history] couldn't record changes: ${error.message}`);
  }
}

/** Record a "created" or "deleted" event. Never throws. */
export async function recordProductEvent(shop, productId, title, event, source) {
  try {
    await ProductChange.create({ shop, productId, title, field: event, source });
  } catch (error) {
    console.warn(`[history] couldn't record ${event}: ${error.message}`);
  }
}

/** Latest history rows for a shop (optionally one product). */
export async function getHistory(shop, { productId = null, source = null, limit = 100, before = null } = {}) {
  await connectMongo();
  const filter = { shop };
  if (productId) filter.productId = productId;
  if (source) filter.source = source;
  if (before) filter.at = { $lt: before };
  return ProductChange.find(filter).sort({ at: -1 }).limit(limit).lean();
}

/* --------------------------------- Settings ------------------------------- */

const SETTINGS_DEFAULTS = {
  lowStockDefault: 5,
  thresholds: {},
  coverDays: 30,
  salesWindowDays: 30,
  slackWebhookUrl: "",
  dailyDigest: false,
  lastDigestAt: null,
};

/** Settings for a shop with defaults filled in (plain object). */
export async function getSettings(shop) {
  await connectMongo();
  const doc = await ShopSettings.findOne({ shop }).lean();
  const thresholds = doc?.thresholds instanceof Map
    ? Object.fromEntries(doc.thresholds)
    : { ...(doc?.thresholds ?? {}) };
  return { ...SETTINGS_DEFAULTS, ...(doc ?? {}), thresholds, shop };
}

export async function updateSettings(shop, values) {
  await connectMongo();
  await ShopSettings.updateOne({ shop }, { $set: values }, { upsert: true });
}

/** Set (n) or clear (null) one product's stock alert level. */
export async function setProductThreshold(shop, productId, value) {
  await connectMongo();
  // Map keys can't contain "."; product GIDs don't.
  const key = `thresholds.${productId}`;
  await ShopSettings.updateOne(
    { shop },
    value === null ? { $unset: { [key]: "" } } : { $set: { [key]: value } },
    { upsert: true },
  );
}

/** Shops that asked for a daily Slack digest. */
export async function shopsWithDigest() {
  await connectMongo();
  return ShopSettings.find({ dailyDigest: true, slackWebhookUrl: { $ne: "" } }).lean();
}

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

/** Same format from webhooks ("200.00") and GraphQL ranges ("200.0"). */
const money = (value) =>
  value === null || value === undefined || value === "" ? null : Number(value).toFixed(2);
const lowest = (values) => {
  const numbers = values.filter((v) => v !== null && v !== undefined && v !== "").map(Number);
  return numbers.length ? money(Math.min(...numbers)) : null;
};

/**
 * Map a products/create or products/update webhook payload (REST product
 * shape) to a Product. REST `published_at` is the Online Store publish date,
 * so null means "not published to the Online Store".
 */
export function productFromWebhookPayload(payload, shop) {
  const variants = payload.variants ?? [];
  // Older payloads say which variants are tracked (inventory_management
  // "shopify"). Current products/* payloads omit that field, so tracking is
  // unknown: leave inventoryQty out (never overwrite it with "untracked") and
  // let syncProductFromWebhook use the total only for products already known
  // to track stock.
  const trackingKnown = variants.some((v) => "inventory_management" in v);
  const tracked = variants.filter((v) => v.inventory_management === "shopify");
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
    price: variants.length ? lowest(variants.map((v) => v.price)) : undefined,
    compareAtPrice: variants.length ? lowest(variants.map((v) => v.compare_at_price)) : undefined,
    sku: variants.length ? variants[0].sku || null : undefined,
    inventoryQty:
      variants.length && trackingKnown
        ? tracked.length
          ? tracked.reduce((sum, v) => sum + (Number(v.inventory_quantity) || 0), 0)
          : null
        : undefined,
    variantCount: variants.length || undefined,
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
    price: money(product.priceMin),
    compareAtPrice: money(product.compareAtMin),
    sku: product.sku || null,
    inventoryQty: product.tracksInventory ? toNumberOrNull(product.totalInventory) : null,
    variantCount: product.variantsCount ?? undefined,
    imageUrl: product.imageUrl ?? null,
    publishedToOnlineStore: product.publishedToOnlineStore ?? undefined,
    shopifyUpdatedAt: product.updatedAt ? new Date(product.updatedAt) : null,
  });
}

// Later than any real updated_at, so the stale guard rejects every update
// that arrives after a delete. Shopify never reuses product IDs.
const TOMBSTONE_DATE = new Date(8.64e15);

/** Tombstone one product. Idempotent. */
export async function markProductDeleted(shopifyId, shop, now = new Date()) {
  const result = await Product.updateOne(
    { shopifyId },
    {
      $set: { shop, deletedAt: now, lastSyncedAt: now, shopifyUpdatedAt: TOMBSTONE_DATE },
      $setOnInsert: { shopifyId },
    },
    { upsert: true },
  );
  // A deleted product's own alert level is no longer needed.
  if (shop) {
    await ShopSettings.updateOne({ shop }, { $unset: { [`thresholds.${shopifyId}`]: "" } }).catch(() => {});
  }
  return result;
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
    const before = await Product.findOne({ shopifyId }).lean();
    await markProductDeleted(shopifyId, shop);
    if (before && !before.deletedAt) {
      await recordProductEvent(shop, shopifyId, before.title, "deleted", "webhook");
    }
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
    const before = await Product.findOne({ shopifyId: product.shopifyId }).lean();
    // Tracking unknown (see productFromWebhookPayload): a product we already
    // know tracks stock gets the payload's total; otherwise keep what we have.
    if (product.inventoryQty === undefined && before?.inventoryQty != null && payload.variants?.length) {
      product.inventoryQty = payload.variants.reduce((sum, v) => sum + (Number(v.inventory_quantity) || 0), 0);
    }
    let stale = false;
    try {
      await Product.bulkWrite([productUpsertOp(product)]);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      stale = true;
    }
    if (!stale) {
      if (!before) {
        await recordProductEvent(shop, product.shopifyId, product.title, "created", "webhook");
      } else {
        await recordChanges(before, product, "webhook");
      }
    }
    return { status: "processed", stale, shopifyId: product.shopifyId };
  } catch (error) {
    await releaseWebhook(webhookId);
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/*                       App-side sync (no webhook needed)                    */
/* -------------------------------------------------------------------------- */

/** Fields compared to decide whether a stored product really changed. */
const COMPARED_FIELDS = [
  "shop",
  "title",
  "handle",
  "description",
  "productType",
  "vendor",
  "status",
  "price",
  "compareAtPrice",
  "sku",
  "inventoryQty",
  "variantCount",
  "imageUrl",
  "publishedToOnlineStore",
  "shopifyUpdatedAt",
];

const normalize = (value) =>
  value instanceof Date ? value.getTime() : value === undefined ? null : value;

/** True if `incoming` has any value that differs from the stored doc. */
function hasChanges(stored, incoming) {
  return COMPARED_FIELDS.some(
    (key) => key in incoming && normalize(stored[key]) !== normalize(incoming[key]),
  );
}

/**
 * Write one page of Shopify products, skipping the ones MongoDB already has
 * with identical data, so an unchanged catalog causes zero writes.
 * Returns { upserted, modified, stale }.
 */
export async function reconcileBatch(shop, catalogProducts, syncedAt = new Date()) {
  const incoming = catalogProducts.map((p) => productFromCatalog(p, shop));
  const stored = await Product.find(
    { shopifyId: { $in: incoming.map((p) => p.shopifyId) } },
    Object.fromEntries(
      [...new Set([...COMPARED_FIELDS, ...HISTORY_FIELDS, "shopifyId", "deletedAt"])].map((k) => [k, 1]),
    ),
  ).lean();
  const byId = new Map(stored.map((doc) => [doc.shopifyId, doc]));

  const changed = incoming.filter((product) => {
    const doc = byId.get(product.shopifyId);
    return !doc || (!doc.deletedAt && hasChanges(doc, product));
  });
  if (!changed.length) return { upserted: 0, modified: 0, stale: 0 };

  // Edits a webhook missed show up here; they're recorded as "found by sync".
  for (const product of changed) {
    const doc = byId.get(product.shopifyId);
    if (doc) await recordChanges(doc, product, "sync");
  }

  try {
    const result = await Product.bulkWrite(
      changed.map((p) => productUpsertOp(p, syncedAt)),
      { ordered: false },
    );
    return { upserted: result.upsertedCount, modified: result.modifiedCount, stale: 0 };
  } catch (error) {
    // With ordered:false the other writes still apply; E11000 means MongoDB
    // already had a newer version (see productUpsertOp).
    const writeErrors = error.writeErrors ?? [];
    if (!writeErrors.length || !writeErrors.every((e) => e.code === 11000)) throw error;
    return {
      upserted: error.result?.upsertedCount ?? 0,
      modified: error.result?.modifiedCount ?? 0,
      stale: writeErrors.length,
    };
  }
}

/**
 * Upsert one product right after the app changed it, without waiting for the
 * webhook. Same stale guard as webhooks, so it never overwrites newer data.
 */
export async function upsertProductSnapshot(shop, catalogProduct) {
  await connectMongo();
  const product = productFromCatalog(catalogProduct, shop);
  const before = await Product.findOne({ shopifyId: product.shopifyId }).lean();
  try {
    await Product.bulkWrite([productUpsertOp(product)]);
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error; // stale: MongoDB already newer
    return;
  }
  // The products/create webhook may have recorded the creation already.
  if (!before) await recordProductEvent(shop, product.shopifyId, product.title, "created", "app");
  else await recordChanges(before, product, "app");
}

/** Record a completed full sync. */
export async function recordSync(shop, result, { changed }) {
  const now = new Date();
  await SyncState.updateOne(
    { shop },
    {
      $set: {
        lastSyncedAt: now,
        lastResult: result,
        lastError: null,
        ...(changed ? { lastChangedAt: now } : {}),
      },
    },
    { upsert: true },
  );
}

/** Record a failed full sync (shown on the sync health card). */
export async function recordSyncError(shop, message) {
  await SyncState.updateOne({ shop }, { $set: { lastError: message } }, { upsert: true });
}

/** Product count and last sync for the shop. */
export async function getSyncSummary(shop) {
  await connectMongo();
  const [count, state] = await Promise.all([
    Product.countDocuments({ shop, deletedAt: null }),
    SyncState.findOne({ shop }).lean(),
  ]);
  return {
    count,
    lastSyncedAt: state?.lastSyncedAt ?? null,
    lastError: state?.lastError ?? null,
  };
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * IDs of products without a featured image (Shopify search can't filter on
 * that, but MongoDB has imageUrl for every synced product). Newest first.
 * Returns { ids, total }.
 */
export async function findProductIdsWithoutImage(shop, { query = "", offset = 0, limit = 10 }) {
  await connectMongo();
  const filter = {
    shop,
    deletedAt: null,
    $or: [{ imageUrl: null }, { imageUrl: "" }],
  };
  const words = query.split(/\s+/).filter(Boolean);
  if (words.length) {
    filter.$and = words.map((w) => ({ title: { $regex: escapeRegex(w), $options: "i" } }));
  }
  const [docs, total] = await Promise.all([
    Product.find(filter, { shopifyId: 1 })
      .sort({ shopifyUpdatedAt: -1 })
      .skip(offset)
      .limit(limit)
      .lean(),
    Product.countDocuments(filter),
  ]);
  return { ids: docs.map((d) => d.shopifyId), total };
}

/** shop/redact: delete everything this app stored for a shop. */
export async function redactShopData(shop) {
  await connectMongo();
  await Promise.all([
    Product.deleteMany({ shop }),
    ProcessedWebhook.deleteMany({ shop }),
    SyncState.deleteMany({ shop }),
    ShopSettings.deleteMany({ shop }),
    ProductChange.deleteMany({ shop }),
  ]);
}
