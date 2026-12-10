/**
 * Shopify catalog operations (Admin GraphQL 2026-10).
 *
 * Used by the products page (app._index.jsx) and MongoDB sync
 * (sync.server.js). Every operation was validated against the 2026-10 schema
 * with the Shopify Dev MCP.
 *
 * Create / edit flow:
 *   1. productCreate / productUpdate        core fields
 *   2. productVariantsBulkUpdate            price, compare-at, SKU
 *   3. inventoryItemUpdate (tracked: true)  only when a quantity is entered
 *      + inventoryActivate + inventorySetQuantities @idempotent
 *   4. image: stagedUploadsCreate + upload (files) → productUpdate `media`
 *      → productReorderMedia (make it featured) → poll until processed
 *   5. publishablePublish / publishableUnpublish (Online Store) when the
 *      status becomes / stops being ACTIVE
 *
 * Step 1 failing fails the request. Steps 2–5 failing produce warnings: the
 * product exists, so we report what didn't apply instead of pretending
 * nothing happened.
 *
 * Variants: single-variant products are edited inline. Multi-variant products
 * are never touched by the product editor; their price/SKU/stock are edited
 * per variant (getVariants / saveVariants) so one size's values can't
 * overwrite the others.
 *
 * Images use the `media` argument of productCreate/productUpdate, not
 * productCreateMedia: that mutation is deprecated and takes the same
 * CreateMediaInput (originalSource + mediaContentType IMAGE).
 */
import { randomUUID } from "node:crypto";

/* -------------------------------------------------------------------------- */
/*                                  Constants                                 */
/* -------------------------------------------------------------------------- */

export const EDITABLE_STATUSES = ["ACTIVE", "DRAFT"];
export const LOW_STOCK_THRESHOLD = 5;
const MONEY_RE = /^\d+(\.\d{1,2})?$/;
const MAX_QUANTITY = 1_000_000_000;
const CONTEXT_TTL_MS = 10 * 60 * 1000;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // Shopify's product image limit
const MEDIA_POLL_ATTEMPTS = 8;
const MEDIA_POLL_DELAY_MS = 750;
const REFERENCE_URI = "app://practice-app/catalog";

const LIST_VARIANTS = 20; // variants loaded per product on the list page
const LOW_STOCK_SCAN_PAGES = 4; // × 250 variants

/** Shopify search strings for the KPI cards. */
export const SEARCH = {
  live: "status:active AND published_status:published",
};

/* -------------------------------------------------------------------------- */
/*                             GraphQL operations                             */
/* -------------------------------------------------------------------------- */

const STORE_CONTEXT_QUERY = `#graphql
  query StoreContext {
    shop {
      ianaTimezone
      myshopifyDomain
    }
    location {
      id
      name
    }
    publications(first: 50, catalogType: APP) {
      nodes {
        id
        catalog {
          title
        }
        channels(first: 5) {
          nodes {
            handle
            app {
              handle
            }
          }
        }
      }
    }
  }`;

const VARIANT_FIELDS = `
  id
  title
  sku
  price
  compareAtPrice
  inventoryQuantity
  selectedOptions {
    name
    value
  }
  inventoryItem {
    id
    tracked
  }
`;

/**
 * Fields shared by the product list, single-product reads and sync.
 * $variantsFirst: 20 on the list page, 1 for sync (keeps 100-product pages
 * under the 1000-point query cost limit; sync uses the product totals).
 */
const PRODUCT_FIELDS = `
  id
  title
  handle
  status
  descriptionHtml
  productType
  vendor
  updatedAt
  featuredMedia {
    preview {
      image {
        url
        altText
      }
    }
  }
  seo {
    title
    description
  }
  hasOnlyDefaultVariant
  tracksInventory
  totalInventory
  variantsCount {
    count
  }
  priceRangeV2 {
    minVariantPrice {
      amount
    }
    maxVariantPrice {
      amount
    }
  }
  compareAtPriceRange {
    minVariantCompareAtPrice {
      amount
    }
    maxVariantCompareAtPrice {
      amount
    }
  }
  variants(first: $variantsFirst) {
    nodes {
      ${VARIANT_FIELDS}
    }
  }
  publishedOnPublication(publicationId: $publicationId) @include(if: $withPublication)
`;

export const PRODUCTS_PAGE_QUERY = `#graphql
  query CatalogProducts(
    $first: Int
    $last: Int
    $after: String
    $before: String
    $query: String
    $publicationId: ID!
    $withPublication: Boolean!
    $variantsFirst: Int = 20
  ) {
    products(
      first: $first
      last: $last
      after: $after
      before: $before
      query: $query
      sortKey: UPDATED_AT
      reverse: true
    ) {
      nodes {
        ${PRODUCT_FIELDS}
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }`;

const PRODUCT_QUERY = `#graphql
  query CatalogProduct(
    $id: ID!
    $publicationId: ID!
    $withPublication: Boolean!
    $variantsFirst: Int = 20
  ) {
    product(id: $id) {
      ${PRODUCT_FIELDS}
    }
  }`;

const PRODUCT_NODES_QUERY = `#graphql
  query CatalogProductNodes(
    $ids: [ID!]!
    $publicationId: ID!
    $withPublication: Boolean!
    $variantsFirst: Int = 20
  ) {
    nodes(ids: $ids) {
      ... on Product {
        ${PRODUCT_FIELDS}
      }
    }
  }`;

const KPI_QUERY = `#graphql
  query CatalogKpis($live: String!) {
    total: productsCount(limit: null) {
      count
    }
    live: productsCount(query: $live, limit: null) {
      count
    }
  }`;

/** Variants at or below the low-stock threshold (filtered to tracked in code). */
const LOW_VARIANTS_QUERY = `#graphql
  query CatalogLowVariants($query: String!, $after: String) {
    productVariants(first: 250, after: $after, query: $query) {
      nodes {
        id
        title
        sku
        inventoryQuantity
        selectedOptions {
          name
          value
        }
        inventoryItem {
          id
          tracked
        }
        product {
          id
          title
          status
          featuredMedia {
            preview {
              image {
                url
              }
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }`;

/** All variants of one product, for the variant editor. */
const VARIANTS_QUERY = `#graphql
  query CatalogVariants($id: ID!) {
    product(id: $id) {
      id
      title
      hasOnlyDefaultVariant
      variantsCount {
        count
      }
      # Up to 100 variants (Shopify allows up to 2048; the editor notes truncation).
      variants(first: 100) {
        nodes {
          ${VARIANT_FIELDS}
        }
      }
    }
  }`;

const PRODUCT_CREATE = `#graphql
  mutation CatalogProductCreate($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product {
        id
        variants(first: 1) {
          nodes {
            id
            inventoryItem {
              id
              tracked
            }
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }`;

const PRODUCT_UPDATE = `#graphql
  mutation CatalogProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product {
        id
        variants(first: 1) {
          nodes {
            id
            inventoryItem {
              id
              tracked
            }
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }`;

const ADD_MEDIA = `#graphql
  mutation CatalogAddMedia($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
    productUpdate(product: $product, media: $media) {
      product {
        id
        # Newest media first (last: 1 is rejected without a before cursor).
        media(first: 1, reverse: true) {
          nodes {
            id
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }`;

const MEDIA_STATUS_QUERY = `#graphql
  query CatalogMediaStatus($id: ID!) {
    product(id: $id) {
      media(first: 5, reverse: true) {
        nodes {
          id
          status
          preview {
            image {
              url
            }
          }
          mediaErrors {
            message
          }
        }
      }
    }
  }`;

const STAGED_UPLOAD = `#graphql
  mutation CatalogStagedUpload($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets {
        url
        resourceUrl
        parameters {
          name
          value
        }
      }
      userErrors {
        field
        message
      }
    }
  }`;

const REORDER_MEDIA = `#graphql
  mutation CatalogReorderMedia($id: ID!, $moves: [MoveInput!]!) {
    productReorderMedia(id: $id, moves: $moves) {
      job {
        id
      }
      mediaUserErrors {
        field
        message
      }
    }
  }`;

const VARIANT_UPDATE = `#graphql
  mutation CatalogVariantUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants {
        id
      }
      userErrors {
        field
        message
      }
    }
  }`;

const TRACK_INVENTORY = `#graphql
  mutation CatalogTrackInventory($id: ID!) {
    inventoryItemUpdate(id: $id, input: { tracked: true }) {
      inventoryItem {
        id
        tracked
      }
      userErrors {
        field
        message
      }
    }
  }`;

// Like the quantity mutations below, inventoryActivate requires an
// @idempotent key since 2026-04 (the schema validator doesn't flag this).
const INVENTORY_ACTIVATE = `#graphql
  mutation CatalogInventoryActivate(
    $inventoryItemId: ID!
    $locationId: ID!
    $idempotencyKey: String!
  ) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId)
      @idempotent(key: $idempotencyKey) {
      inventoryLevel {
        id
      }
      userErrors {
        field
        message
      }
    }
  }`;

// Since 2026-04 the @idempotent key is required on both inventory mutations,
// and changeFromQuantity replaces ignoreCompareQuantity (null = no compare).
const INVENTORY_SET = `#graphql
  mutation CatalogInventorySet($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        id
      }
      userErrors {
        code
        field
        message
      }
    }
  }`;

const INVENTORY_ADJUST = `#graphql
  mutation CatalogAdjustStock($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
    inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        id
      }
      userErrors {
        field
        message
      }
    }
  }`;

const PUBLISH = `#graphql
  mutation CatalogPublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors {
        field
        message
      }
    }
  }`;

const UNPUBLISH = `#graphql
  mutation CatalogUnpublish($id: ID!, $input: [PublicationInput!]!) {
    publishableUnpublish(id: $id, input: $input) {
      userErrors {
        field
        message
      }
    }
  }`;

const PRODUCT_DELETE = `#graphql
  mutation CatalogProductDelete($input: ProductDeleteInput!) {
    productDelete(input: $input) {
      deletedProductId
      userErrors {
        field
        message
      }
    }
  }`;

/* -------------------------------------------------------------------------- */
/*                                GraphQL helper                              */
/* -------------------------------------------------------------------------- */

/** Turn any thrown GraphQL/network error into a readable message. */
export function errorMessage(error) {
  const gqlErrors = error?.body?.errors?.graphQLErrors ?? error?.body?.errors;
  if (Array.isArray(gqlErrors) && gqlErrors.length) {
    return gqlErrors.map((e) => e.message).join(" ");
  }
  return error?.message || "Something went wrong. Please try again.";
}

/**
 * Run an operation and return `{ data, payload, userErrors }`. Never throws on
 * a null payload or top-level GraphQL errors; those become userErrors.
 * `errorsKey` is "userErrors" for most mutations, "mediaUserErrors" for media.
 */
export async function run(admin, operation, variables, payloadKey, errorsKey = "userErrors") {
  const response = await admin.graphql(operation, { variables });
  const json = await response.json();

  const payload = payloadKey ? (json.data?.[payloadKey] ?? null) : null;

  // GraphQL errors on a nested field (path deeper than the payload) don't undo
  // the mutation: Shopify applied it and only that extra field failed. Log
  // them instead of reporting a failed save.
  const errors = json.errors ?? [];
  const isNested = (e) => payload && Array.isArray(e.path) && e.path.length > 2;
  errors.filter(isNested).forEach((e) =>
    console.warn(`[shopify] ${payloadKey}: ${e.message} at ${e.path.join(".")}`),
  );
  const topLevel = errors
    .filter((e) => !isNested(e))
    .map((e) => ({ field: null, message: e.message }));
  const userErrors = [...topLevel, ...(payload?.[errorsKey] ?? [])];

  if (payloadKey && !payload && userErrors.length === 0) {
    userErrors.push({ field: null, message: "No response from Shopify." });
  }
  return { data: json.data, payload, userErrors };
}

export const messages = (userErrors) => userErrors.map((e) => e.message).join(" ");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* -------------------------------------------------------------------------- */
/*                                Store context                               */
/* -------------------------------------------------------------------------- */

const contextCache = new Map(); // shop -> { value, expiresAt }

/**
 * Is this the Online Store publication? Its channel handle is
 * "online_store". (Publication.name is deprecated, and the catalog title is
 * "Channel Catalog <id> for Online Store", so the title is only a fallback.)
 */
function isOnlineStorePublication(publication) {
  const channels = publication.channels?.nodes ?? [];
  return (
    channels.some((c) => c.handle === "online_store" || c.app?.handle === "online_store") ||
    /for online store$/i.test(publication.catalog?.title ?? "")
  );
}

/**
 * Primary location, Online Store publication and shop timezone, cached per
 * shop for 10 minutes. A shop without the Online Store isn't cached, so
 * installing the channel takes effect on the next page load.
 * `onlineStorePublicationId` is null only if the channel genuinely isn't there.
 */
export async function getStoreContext(admin, shop) {
  const cached = contextCache.get(shop);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, userErrors } = await run(admin, STORE_CONTEXT_QUERY, {});
  if (userErrors.length) throw new Error(messages(userErrors));

  const onlineStore = (data.publications?.nodes ?? []).find(isOnlineStorePublication);
  const value = {
    timezone: data.shop?.ianaTimezone || "UTC",
    shopDomain: data.shop?.myshopifyDomain ?? shop,
    locationId: data.location?.id ?? null,
    locationName: data.location?.name ?? null,
    onlineStorePublicationId: onlineStore?.id ?? null,
  };
  if (value.onlineStorePublicationId) {
    contextCache.set(shop, { value, expiresAt: Date.now() + CONTEXT_TTL_MS });
  }
  return value;
}

/** Variables for the @include'd publishedOnPublication field. */
export function publicationVariables(context) {
  return {
    withPublication: Boolean(context.onlineStorePublicationId),
    // Not used when withPublication is false, but the variable is non-null.
    publicationId: context.onlineStorePublicationId ?? "gid://shopify/Publication/0",
  };
}

/* -------------------------------------------------------------------------- */
/*                               Product reads                                */
/* -------------------------------------------------------------------------- */

/** "200.0" (product ranges) and "200.00" (variants) → "200.00". */
export const money = (amount) =>
  amount === null || amount === undefined || amount === "" ? null : Number(amount).toFixed(2);

const isLow = (v) => v.tracked && v.inventoryQuantity > 0 && v.inventoryQuantity <= LOW_STOCK_THRESHOLD;
const isSoldOut = (v) => v.tracked && (v.inventoryQuantity ?? 0) <= 0;

/** One variant in the shape the UI uses. */
function flattenVariant(v) {
  const options = (v.selectedOptions ?? []).filter((o) => o.value !== "Default Title");
  return {
    id: v.id,
    title: options.length ? options.map((o) => o.value).join(" / ") : v.title,
    options,
    sku: v.sku ?? "",
    price: money(v.price),
    compareAtPrice: money(v.compareAtPrice),
    inventoryQuantity: v.inventoryQuantity ?? null,
    inventoryItemId: v.inventoryItem?.id ?? null,
    tracked: v.inventoryItem?.tracked ?? false,
  };
}

/**
 * Flatten a GraphQL product node into the shape the UI and MongoDB use.
 * The single-variant fields (price, sku, inventoryQuantity, …) come from the
 * first variant and are only edited inline when hasOnlyDefaultVariant.
 */
export function flattenProduct(node) {
  const variants = (node.variants?.nodes ?? []).map(flattenVariant);
  const first = variants[0];
  const variantsCount = node.variantsCount?.count ?? variants.length;
  return {
    id: node.id,
    title: node.title,
    handle: node.handle,
    status: node.status,
    descriptionHtml: node.descriptionHtml ?? "",
    productType: node.productType ?? "",
    vendor: node.vendor ?? "",
    updatedAt: node.updatedAt,
    imageUrl: node.featuredMedia?.preview?.image?.url ?? null,
    imageAlt: node.featuredMedia?.preview?.image?.altText ?? null,
    publishedToOnlineStore: node.publishedOnPublication ?? null,
    seoTitle: node.seo?.title ?? "",
    seoDescription: node.seo?.description ?? "",

    // Whole product
    hasOnlyDefaultVariant: node.hasOnlyDefaultVariant ?? variantsCount <= 1,
    variantsCount,
    tracksInventory: node.tracksInventory ?? Boolean(first?.tracked),
    totalInventory: node.totalInventory ?? null,
    priceMin: money(node.priceRangeV2?.minVariantPrice?.amount ?? first?.price),
    priceMax: money(node.priceRangeV2?.maxVariantPrice?.amount ?? first?.price),
    compareAtMin: money(node.compareAtPriceRange?.minVariantCompareAtPrice?.amount ?? first?.compareAtPrice),
    compareAtMax: money(node.compareAtPriceRange?.maxVariantCompareAtPrice?.amount ?? first?.compareAtPrice),

    // Stock health of the loaded variants (all of them unless variantsTruncated)
    variants,
    variantsTruncated: variantsCount > variants.length,
    lowStockVariants: variants.filter(isLow).length,
    soldOutVariants: variants.filter(isSoldOut).length,

    // First variant (the only one when hasOnlyDefaultVariant)
    variantId: first?.id ?? null,
    inventoryItemId: first?.inventoryItemId ?? null,
    price: first?.price ?? null,
    compareAtPrice: first?.compareAtPrice ?? null,
    sku: first?.sku ?? "",
    inventoryQuantity: first?.inventoryQuantity ?? null,
    tracked: first?.tracked ?? false,
  };
}

/** One product, flattened, or null if it doesn't exist. */
export async function getProduct(admin, shop, id) {
  const context = await getStoreContext(admin, shop);
  const { data, userErrors } = await run(admin, PRODUCT_QUERY, {
    id,
    variantsFirst: LIST_VARIANTS,
    ...publicationVariables(context),
  });
  if (userErrors.length) throw new Error(messages(userErrors));
  return data?.product ? flattenProduct(data.product) : null;
}

/** Several products by ID (deleted ones are skipped), in the given order. */
export async function getProductsByIds(admin, shop, ids) {
  if (!ids.length) return [];
  const context = await getStoreContext(admin, shop);
  const { data, userErrors } = await run(admin, PRODUCT_NODES_QUERY, {
    ids,
    variantsFirst: LIST_VARIANTS,
    ...publicationVariables(context),
  });
  if (userErrors.length) throw new Error(messages(userErrors));
  return (data?.nodes ?? []).filter((n) => n?.id).map(flattenProduct);
}

/** Total and Active & live counts for the KPI cards (null if unavailable). */
export async function getKpis(admin) {
  const { data, userErrors } = await run(admin, KPI_QUERY, SEARCH);
  if (userErrors.length) throw new Error(messages(userErrors));
  return {
    total: data?.total?.count ?? null,
    live: data?.live?.count ?? null,
  };
}

/** Clamp a stock alert level to 0–1000. */
export const clampThreshold = (n) => Math.min(1000, Math.max(0, Math.round(Number(n) || 0)));

/**
 * Every tracked variant at or below its product's alert level (sold out
 * included). Per-variant, so a product with one sold-out size is found even
 * when its total stock is high.
 *
 * thresholds: { default: 5, byProduct: { [productId]: n } }
 * Returns { variants, productIds, activeProductIds, soldOutVariants,
 * lowVariants, draftProducts, truncated }. productIds are most urgent first,
 * Active products before Drafts.
 */
export async function scanLowStock(admin, { query = "", thresholds = {} } = {}) {
  const fallback = clampThreshold(thresholds.default ?? LOW_STOCK_THRESHOLD);
  const byProduct = thresholds.byProduct ?? {};
  const limitFor = (productId) =>
    productId in byProduct ? clampThreshold(byProduct[productId]) : fallback;
  const max = Math.max(fallback, ...Object.values(byProduct).map(clampThreshold));

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const variants = [];
  const products = new Map(); // id -> { min, soldOut, active }
  let after = null;
  let pages = 0;

  do {
    const { data, userErrors } = await run(admin, LOW_VARIANTS_QUERY, {
      query: `inventory_quantity:<=${max}`,
      after,
    });
    if (userErrors.length) throw new Error(messages(userErrors));
    const connection = data?.productVariants;
    for (const v of connection?.nodes ?? []) {
      const product = v.product;
      if (!v.inventoryItem?.tracked || !product || product.status === "ARCHIVED") continue;
      const qty = v.inventoryQuantity ?? 0;
      const threshold = limitFor(product.id);
      if (qty > threshold) continue;
      const title = product.title.toLowerCase();
      if (!words.every((w) => title.includes(w))) continue;

      const options = (v.selectedOptions ?? []).filter((o) => o.value !== "Default Title");
      variants.push({
        id: v.id,
        title: options.length ? options.map((o) => o.value).join(" / ") : null,
        sku: v.sku ?? "",
        available: qty,
        threshold,
        inventoryItemId: v.inventoryItem.id,
        productId: product.id,
        productTitle: product.title,
        productStatus: product.status,
        imageUrl: product.featuredMedia?.preview?.image?.url ?? null,
      });
      const entry = products.get(product.id) ?? {
        min: qty,
        soldOut: 0,
        active: product.status === "ACTIVE",
      };
      entry.min = Math.min(entry.min, qty);
      if (qty <= 0) entry.soldOut += 1;
      products.set(product.id, entry);
    }
    after = connection?.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null;
    pages += 1;
  } while (after && pages < LOW_STOCK_SCAN_PAGES);

  const productIds = [...products.entries()]
    .sort(([, a], [, b]) => b.active - a.active || b.soldOut - a.soldOut || a.min - b.min)
    .map(([id]) => id);
  const activeVariants = variants.filter((v) => v.productStatus === "ACTIVE");
  return {
    variants,
    productIds,
    activeProductIds: productIds.filter((id) => products.get(id).active),
    soldOutVariants: activeVariants.filter((v) => v.available <= 0).length,
    lowVariants: activeVariants.filter((v) => v.available > 0).length,
    draftProducts: productIds.length - productIds.filter((id) => products.get(id).active).length,
    truncated: Boolean(after),
  };
}

/** Recount a listed product's low / sold-out variants against its alert level. */
export function applyThreshold(product, threshold) {
  const tracked = product.variants.filter((v) => v.tracked);
  return {
    ...product,
    threshold,
    lowStockVariants: tracked.filter((v) => v.inventoryQuantity > 0 && v.inventoryQuantity <= threshold)
      .length,
    soldOutVariants: tracked.filter((v) => (v.inventoryQuantity ?? 0) <= 0).length,
  };
}

/** Every variant of a product (up to 100), for the variant editor. */
export async function getVariants(admin, id) {
  const { data, userErrors } = await run(admin, VARIANTS_QUERY, { id });
  if (userErrors.length) throw new Error(messages(userErrors));
  const product = data?.product;
  if (!product) return null;
  const variants = product.variants.nodes.map(flattenVariant);
  return {
    id: product.id,
    title: product.title,
    hasOnlyDefaultVariant: product.hasOnlyDefaultVariant,
    variants,
    truncated: (product.variantsCount?.count ?? variants.length) > variants.length,
  };
}

/* -------------------------------------------------------------------------- */
/*                              Form validation                               */
/* -------------------------------------------------------------------------- */

const field = (formData, name) => String(formData.get(name) ?? "").trim();

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validate the editor form. Returns `{ errors, input }` where errors are
 * userError-shaped ({ field: [name], message }) so the UI shows them inline.
 *
 * Image: `imageMode` is "url" (imageUrl), "upload" or "generate" (imageFile,
 * a File). Anything else, or an empty value, leaves the image unchanged.
 */
export function parseProductForm(formData, { allowArchived = false } = {}) {
  const errors = [];
  const fail = (name, message) => errors.push({ field: [name], message });

  const input = {
    title: field(formData, "title"),
    descriptionHtml: field(formData, "descriptionHtml"),
    productType: field(formData, "productType"),
    vendor: field(formData, "vendor"),
    status: field(formData, "status") || "DRAFT",
    price: field(formData, "price"),
    compareAtPrice: field(formData, "compareAtPrice"),
    sku: field(formData, "sku"),
    inventoryQuantity: field(formData, "inventoryQuantity"),
    seoTitle: field(formData, "seoTitle"),
    seoDescription: field(formData, "seoDescription"),
    image: null,
  };

  if (input.seoTitle.length > 70) fail("seoTitle", "Keep the page title to 70 characters or fewer.");
  if (input.seoDescription.length > 320) {
    fail("seoDescription", "Keep the meta description to 320 characters or fewer.");
  }
  if (!input.title) fail("title", "Title is required.");
  else if (input.title.length > 255) fail("title", "Title must be 255 characters or fewer.");

  const statuses = allowArchived ? [...EDITABLE_STATUSES, "ARCHIVED"] : EDITABLE_STATUSES;
  if (!statuses.includes(input.status)) fail("status", "Choose Active or Draft.");

  if (input.price && !MONEY_RE.test(input.price)) fail("price", "Enter a price like 19.99.");
  if (input.compareAtPrice && !MONEY_RE.test(input.compareAtPrice)) {
    fail("compareAtPrice", "Enter a compare-at price like 29.99.");
  }
  if (
    MONEY_RE.test(input.price) &&
    MONEY_RE.test(input.compareAtPrice) &&
    Number(input.compareAtPrice) <= Number(input.price)
  ) {
    fail("compareAtPrice", "Compare-at price must be higher than the price.");
  }

  if (input.inventoryQuantity) {
    const qty = Number(input.inventoryQuantity);
    if (!Number.isInteger(qty) || qty < 0 || qty > MAX_QUANTITY) {
      fail("inventoryQuantity", "Enter a whole number of 0 or more.");
    }
  }

  const mode = field(formData, "imageMode");
  if (mode === "url") {
    const url = field(formData, "imageUrl");
    if (url && !isHttpsUrl(url)) fail("imageUrl", "Enter a full https:// image URL.");
    else if (url) input.image = { kind: "url", url };
  } else if (mode === "upload" || mode === "generate") {
    const file = formData.get("imageFile");
    const hasFile = file && typeof file === "object" && file.size > 0;
    if (hasFile && !IMAGE_TYPES.includes(file.type)) {
      fail("imageFile", "Use a JPG, PNG, GIF or WEBP image.");
    } else if (hasFile && file.size > MAX_IMAGE_BYTES) {
      fail("imageFile", "Images must be 20 MB or smaller.");
    } else if (hasFile) {
      input.image = { kind: "file", file };
    }
  }

  return { errors, input };
}

/* -------------------------------------------------------------------------- */
/*                         Steps shared by create/edit                        */
/* -------------------------------------------------------------------------- */

/** Price, compare-at and SKU on the product's single variant. */
async function updateVariant(admin, productId, variantId, input, { isEdit }) {
  const variant = { id: variantId };
  if (input.price) variant.price = input.price;
  // On edit an empty compare-at clears it; on create we just leave it unset.
  if (input.compareAtPrice) variant.compareAtPrice = input.compareAtPrice;
  else if (isEdit) variant.compareAtPrice = null;
  if (input.sku || isEdit) variant.inventoryItem = { sku: input.sku };

  if (Object.keys(variant).length === 1) return [];

  const { userErrors } = await run(
    admin,
    VARIANT_UPDATE,
    { productId, variants: [variant] },
    "productVariantsBulkUpdate",
  );
  return userErrors.length ? [`Price/SKU not saved: ${messages(userErrors)}`] : [];
}

/** Turn on inventory tracking and stock the item at the primary location. */
async function prepareInventory(admin, context, inventoryItemId, alreadyTracked) {
  if (!context.locationId) return ["no primary location found"];

  if (!alreadyTracked) {
    const tracked = await run(admin, TRACK_INVENTORY, { id: inventoryItemId }, "inventoryItemUpdate");
    if (tracked.userErrors.length) return [messages(tracked.userErrors)];
  }
  // Since 2026-04, setting a quantity at an unstocked location creates an
  // inactive level, so activate first (a no-op when already stocked).
  const activated = await run(
    admin,
    INVENTORY_ACTIVATE,
    { inventoryItemId, locationId: context.locationId, idempotencyKey: randomUUID() },
    "inventoryActivate",
  );
  return activated.userErrors.length ? [messages(activated.userErrors)] : [];
}

/** Set the available quantity at the primary location (absolute value). */
async function setAvailableQuantity(admin, context, inventoryItemId, quantity, alreadyTracked) {
  const prepared = await prepareInventory(admin, context, inventoryItemId, alreadyTracked);
  if (prepared.length) return [`Inventory not set: ${prepared.join(" ")}`];

  const { userErrors } = await run(
    admin,
    INVENTORY_SET,
    {
      idempotencyKey: randomUUID(), // fresh key per request
      input: {
        name: "available",
        reason: "correction",
        referenceDocumentUri: REFERENCE_URI,
        quantities: [
          {
            inventoryItemId,
            locationId: context.locationId,
            quantity: Number(quantity),
            changeFromQuantity: null, // the admin typed an absolute value
          },
        ],
      },
    },
    "inventorySetQuantities",
  );
  return userErrors.length ? [`Inventory not set: ${messages(userErrors)}`] : [];
}

/**
 * Keep Online Store visibility in step with status: publish when ACTIVE and
 * not yet published, unpublish when it stops being ACTIVE.
 */
async function syncOnlineStore(admin, context, productId, status, currentlyPublished) {
  const result = { warnings: [], published: false, unpublished: false };
  const wantLive = status === "ACTIVE";
  if (wantLive === Boolean(currentlyPublished)) return result;

  if (!context.onlineStorePublicationId) {
    if (wantLive) result.warnings.push("Not published: the Online Store channel isn't installed.");
    return result;
  }
  const { userErrors } = await run(
    admin,
    wantLive ? PUBLISH : UNPUBLISH,
    { id: productId, input: [{ publicationId: context.onlineStorePublicationId }] },
    wantLive ? "publishablePublish" : "publishableUnpublish",
  );
  if (userErrors.length) {
    result.warnings.push(
      `${wantLive ? "Not published to" : "Not removed from"} Online Store: ${messages(userErrors)}`,
    );
  } else if (wantLive) result.published = true;
  else result.unpublished = true;
  return result;
}

/* --------------------------------- Images --------------------------------- */

/**
 * Upload a File to Shopify's staged storage and return its resourceUrl.
 * stagedUploadsCreate → multipart POST of the target's parameters + file.
 */
async function uploadToShopify(admin, file) {
  const filename = (file.name || "product-image.png").replace(/[^\w.-]+/g, "-");
  const staged = await run(
    admin,
    STAGED_UPLOAD,
    {
      input: [
        {
          resource: "IMAGE",
          filename,
          mimeType: file.type,
          fileSize: String(file.size),
          httpMethod: "POST",
        },
      ],
    },
    "stagedUploadsCreate",
  );
  const target = staged.payload?.stagedTargets?.[0];
  if (staged.userErrors.length || !target?.url) {
    throw new Error(messages(staged.userErrors) || "Shopify didn't return an upload target.");
  }

  const body = new FormData();
  for (const { name, value } of target.parameters) body.append(name, value);
  body.append("file", file, filename); // must come after the parameters
  const response = await fetch(target.url, { method: "POST", body });
  if (!response.ok) throw new Error(`Upload to Shopify storage failed (HTTP ${response.status}).`);
  return target.resourceUrl;
}

/** Poll until Shopify has processed the media. */
async function waitForMedia(admin, productId, mediaId) {
  for (let attempt = 0; attempt < MEDIA_POLL_ATTEMPTS; attempt += 1) {
    await sleep(MEDIA_POLL_DELAY_MS);
    const { data } = await run(admin, MEDIA_STATUS_QUERY, { id: productId });
    const media = data?.product?.media?.nodes?.find((m) => m.id === mediaId);
    if (!media) continue;
    if (media.status === "READY") return { imageUrl: media.preview?.image?.url ?? null };
    if (media.status === "FAILED") {
      const reason = media.mediaErrors?.map((e) => e.message).join(" ");
      return { error: reason || "Shopify couldn't process this image." };
    }
  }
  return { pending: true };
}

/**
 * Attach an image as the product's featured image.
 * Returns { imageUrl, warnings }. imageUrl is null while Shopify still
 * processes it (the products/update webhook syncs it afterwards).
 */
async function attachImage(admin, productId, image, alt) {
  let source;
  try {
    source = image.kind === "file" ? await uploadToShopify(admin, image.file) : image.url;
  } catch (error) {
    return { imageUrl: null, warnings: [`Image not uploaded: ${errorMessage(error)}`] };
  }

  const added = await run(
    admin,
    ADD_MEDIA,
    {
      product: { id: productId },
      media: [{ originalSource: source, mediaContentType: "IMAGE", alt: alt.slice(0, 512) }],
    },
    "productUpdate",
  );
  const mediaId = added.payload?.product?.media?.nodes?.[0]?.id;
  if (added.userErrors.length || !mediaId) {
    return {
      imageUrl: null,
      warnings: [`Image not added: ${messages(added.userErrors) || "no media returned."}`],
    };
  }

  const warnings = [];
  // New media is appended; move it first so it's the featured image.
  const reordered = await run(
    admin,
    REORDER_MEDIA,
    { id: productId, moves: [{ id: mediaId, newPosition: "0" }] },
    "productReorderMedia",
    "mediaUserErrors",
  );
  if (reordered.userErrors.length) {
    warnings.push(`Image added but not set as featured: ${messages(reordered.userErrors)}`);
  }

  const processed = await waitForMedia(admin, productId, mediaId);
  if (processed.error) warnings.push(`Image rejected by Shopify: ${processed.error}`);
  if (processed.pending) warnings.push("Image is still processing; its thumbnail appears shortly.");
  return { imageUrl: processed.imageUrl ?? null, warnings };
}

/** ProductCreateInput / ProductUpdateInput core fields. */
function coreFields(input, { isEdit }) {
  const fields = { title: input.title, status: input.status };
  // On edit, empty strings clear the field; on create, empty fields are omitted.
  for (const key of ["descriptionHtml", "productType", "vendor"]) {
    if (input[key] || isEdit) fields[key] = input[key];
  }
  // Search engine listing: empty means "use Shopify's default from title/description".
  if (input.seoTitle || input.seoDescription || isEdit) {
    fields.seo = { title: input.seoTitle ?? "", description: input.seoDescription ?? "" };
  }
  return fields;
}

/* -------------------------------------------------------------------------- */
/*                               Public actions                               */
/* -------------------------------------------------------------------------- */

/**
 * Create a product end to end.
 * Returns { userErrors } or { product: { id }, warnings, published }.
 */
export async function createProduct(admin, shop, input) {
  const context = await getStoreContext(admin, shop);

  const created = await run(
    admin,
    PRODUCT_CREATE,
    { product: coreFields(input, { isEdit: false }) },
    "productCreate",
  );
  const product = created.payload?.product;
  if (created.userErrors.length || !product) return { userErrors: created.userErrors };

  const variant = product.variants?.nodes?.[0];
  const warnings = [];

  if (variant) {
    warnings.push(...(await updateVariant(admin, product.id, variant.id, input, { isEdit: false })));
    if (input.inventoryQuantity !== "" && variant.inventoryItem?.id) {
      warnings.push(
        ...(await setAvailableQuantity(
          admin,
          context,
          variant.inventoryItem.id,
          input.inventoryQuantity,
          variant.inventoryItem.tracked,
        )),
      );
    }
  } else {
    warnings.push("Price, SKU and inventory not set: the product has no default variant.");
  }

  if (input.image) {
    const image = await attachImage(admin, product.id, input.image, input.title);
    warnings.push(...image.warnings);
  }

  const publication = await syncOnlineStore(admin, context, product.id, input.status, false);
  warnings.push(...publication.warnings);

  return { product: { id: product.id }, warnings, published: publication.published };
}

/**
 * Update a product end to end. `current` is the product as Shopify has it
 * now (from getProduct), so inventory/publication decisions are correct.
 * Returns { userErrors } or { product, warnings, published, unpublished }.
 */
export async function updateProduct(admin, shop, input, current) {
  const context = await getStoreContext(admin, shop);
  const id = current.id;

  const updated = await run(
    admin,
    PRODUCT_UPDATE,
    { product: { id, ...coreFields(input, { isEdit: true }) } },
    "productUpdate",
  );
  const product = updated.payload?.product;
  if (updated.userErrors.length || !product) return { userErrors: updated.userErrors };

  const warnings = [];
  const variant = product.variants?.nodes?.[0];

  // Multi-variant products: price/SKU/stock belong to each variant and are
  // edited with saveVariants, never from the single-variant form fields.
  if (variant && current.hasOnlyDefaultVariant) {
    warnings.push(...(await updateVariant(admin, id, variant.id, input, { isEdit: true })));
    const currentQty = current.tracked ? String(current.inventoryQuantity ?? "") : "";
    if (input.inventoryQuantity !== "" && input.inventoryQuantity !== currentQty && variant.inventoryItem?.id) {
      warnings.push(
        ...(await setAvailableQuantity(
          admin,
          context,
          variant.inventoryItem.id,
          input.inventoryQuantity,
          variant.inventoryItem.tracked,
        )),
      );
    }
  }

  if (input.image) {
    const image = await attachImage(admin, id, input.image, input.title);
    warnings.push(...image.warnings);
  }

  const publication = await syncOnlineStore(
    admin,
    context,
    id,
    input.status,
    current.publishedToOnlineStore === true,
  );
  warnings.push(...publication.warnings);

  return {
    product: { id },
    warnings,
    published: publication.published,
    unpublished: publication.unpublished,
  };
}

/**
 * Quick status toggle (Draft ↔ Active), publishing or unpublishing to match.
 * Returns { userErrors } or { status, warnings, published, unpublished }.
 */
export async function setProductStatus(admin, shop, current, status) {
  if (!EDITABLE_STATUSES.includes(status)) {
    return { userErrors: [{ field: null, message: "Status must be Active or Draft." }] };
  }
  const context = await getStoreContext(admin, shop);
  const updated = await run(
    admin,
    PRODUCT_UPDATE,
    { product: { id: current.id, status } },
    "productUpdate",
  );
  if (updated.userErrors.length) return { userErrors: updated.userErrors };

  const publication = await syncOnlineStore(
    admin,
    context,
    current.id,
    status,
    current.publishedToOnlineStore === true,
  );
  return { status, ...publication };
}

/**
 * Quick ±N stock change at the primary location. Only for tracked products;
 * never goes below zero.
 * Returns { userErrors } or { quantity }.
 */
export async function adjustStock(admin, shop, current, delta) {
  const fail = (message) => ({ userErrors: [{ field: null, message }] });
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000) return fail("Invalid amount.");
  if (!current.hasOnlyDefaultVariant) return fail("This product has variants. Use Manage variants to change stock.");
  if (!current.inventoryItemId) return fail("This product has no variant to stock.");
  if (!current.tracked) return fail("Inventory isn't tracked. Set a quantity in the editor first.");
  const quantity = (current.inventoryQuantity ?? 0) + delta;
  if (quantity < 0) return fail("Stock can't go below zero.");

  const context = await getStoreContext(admin, shop);
  const prepared = await prepareInventory(admin, context, current.inventoryItemId, true);
  if (prepared.length) return fail(prepared.join(" "));

  const { userErrors } = await run(
    admin,
    INVENTORY_ADJUST,
    {
      idempotencyKey: randomUUID(),
      input: {
        name: "available",
        reason: "correction",
        referenceDocumentUri: REFERENCE_URI,
        changes: [
          {
            inventoryItemId: current.inventoryItemId,
            locationId: context.locationId,
            delta,
            changeFromQuantity: null, // a relative change, not a compare-and-swap
          },
        ],
      },
    },
    "inventoryAdjustQuantities",
  );
  return userErrors.length ? { userErrors } : { quantity, delta };
}

/** Publish to the Online Store. Returns { userErrors } or { published: true }. */
export async function publishProduct(admin, shop, id) {
  const context = await getStoreContext(admin, shop);
  if (!context.onlineStorePublicationId) {
    return {
      userErrors: [{ field: null, message: "The Online Store sales channel isn't installed." }],
    };
  }
  const { userErrors } = await run(
    admin,
    PUBLISH,
    { id, input: [{ publicationId: context.onlineStorePublicationId }] },
    "publishablePublish",
  );
  return userErrors.length ? { userErrors } : { published: true };
}

/** Delete a product. Returns { userErrors } or { deletedProductId }. */
export async function deleteProduct(admin, id) {
  const { payload, userErrors } = await run(admin, PRODUCT_DELETE, { input: { id } }, "productDelete");
  if (userErrors.length || !payload?.deletedProductId) {
    return {
      userErrors: userErrors.length ? userErrors : [{ field: null, message: "Product wasn't deleted." }],
    };
  }
  return { deletedProductId: payload.deletedProductId };
}

/* -------------------------------------------------------------------------- */
/*                               Variant editor                               */
/* -------------------------------------------------------------------------- */

/**
 * Read the variant editor form. Fields are named "<field>:<variantId>".
 * Returns { errors, rows } where each row is { id, price, compareAtPrice, sku, quantity }.
 */
export function parseVariantsForm(formData, variantIds) {
  const errors = [];
  const rows = variantIds.map((id) => {
    const get = (name) => String(formData.get(`${name}:${id}`) ?? "").trim();
    const row = {
      id,
      price: get("price"),
      compareAtPrice: get("compareAtPrice"),
      sku: get("sku"),
      quantity: get("quantity"),
    };
    const fail = (name, message) => errors.push({ field: [`${name}:${id}`], message });
    if (!MONEY_RE.test(row.price)) fail("price", "Enter a price like 19.99.");
    if (row.compareAtPrice && !MONEY_RE.test(row.compareAtPrice)) fail("compareAtPrice", "Enter a price like 29.99.");
    else if (
      row.compareAtPrice &&
      MONEY_RE.test(row.price) &&
      Number(row.compareAtPrice) <= Number(row.price)
    ) {
      fail("compareAtPrice", "Must be higher than the price.");
    }
    if (row.quantity !== "") {
      const qty = Number(row.quantity);
      if (!Number.isInteger(qty) || qty < 0 || qty > MAX_QUANTITY) fail("quantity", "Whole number, 0 or more.");
    }
    return row;
  });
  return { errors, rows };
}

/**
 * Save the variant editor. Only variants whose values differ from Shopify's
 * current ones are sent: one productVariantsBulkUpdate for price/compare-at/
 * SKU and one inventorySetQuantities for all stock changes.
 * Returns { userErrors } or { changedVariants, warnings }.
 */
export async function saveVariants(admin, shop, product, rows) {
  const context = await getStoreContext(admin, shop);
  const currentById = new Map(product.variants.map((v) => [v.id, v]));
  const warnings = [];

  const detailChanges = [];
  const stockChanges = [];
  for (const row of rows) {
    const current = currentById.get(row.id);
    if (!current) continue;
    const change = { id: row.id };
    if (money(row.price) !== current.price) change.price = row.price;
    if ((money(row.compareAtPrice) ?? null) !== (current.compareAtPrice ?? null)) {
      change.compareAtPrice = row.compareAtPrice || null;
    }
    if (row.sku !== (current.sku ?? "")) change.inventoryItem = { sku: row.sku };
    if (Object.keys(change).length > 1) detailChanges.push(change);

    const currentQty = current.tracked ? String(current.inventoryQuantity ?? 0) : "";
    if (row.quantity !== "" && row.quantity !== currentQty && current.inventoryItemId) {
      stockChanges.push({ current, quantity: Number(row.quantity) });
    }
  }

  if (detailChanges.length) {
    const { userErrors } = await run(
      admin,
      VARIANT_UPDATE,
      { productId: product.id, variants: detailChanges },
      "productVariantsBulkUpdate",
    );
    if (userErrors.length) return { userErrors };
  }

  if (stockChanges.length) {
    if (!context.locationId) {
      warnings.push("Stock not saved: no primary location found.");
    } else {
      // Untracked variants: turn tracking on and stock them at the location first.
      for (const { current } of stockChanges.filter((c) => !c.current.tracked)) {
        const prepared = await prepareInventory(admin, context, current.inventoryItemId, false);
        if (prepared.length) warnings.push(`${current.title}: ${prepared.join(" ")}`);
      }
      const { userErrors } = await run(
        admin,
        INVENTORY_SET,
        {
          idempotencyKey: randomUUID(),
          input: {
            name: "available",
            reason: "correction",
            referenceDocumentUri: REFERENCE_URI,
            quantities: stockChanges.map(({ current, quantity }) => ({
              inventoryItemId: current.inventoryItemId,
              locationId: context.locationId,
              quantity,
              changeFromQuantity: null,
            })),
          },
        },
        "inventorySetQuantities",
      );
      if (userErrors.length) warnings.push(`Stock not saved: ${messages(userErrors)}`);
    }
  }

  const changed = new Set([...detailChanges.map((c) => c.id), ...stockChanges.map((c) => c.current.id)]);
  return { changedVariants: changed.size, warnings };
}

/* -------------------------------------------------------------------------- */
/*                         Restock + bulk actions                             */
/* -------------------------------------------------------------------------- */

/**
 * Set one variant's available quantity at the primary location (turns on
 * tracking first if needed). Used by the Restock page's "Receive stock".
 * Returns { userErrors } or { quantity }.
 */
export async function setVariantStock(admin, shop, { inventoryItemId, quantity, tracked = true }) {
  const fail = (message) => ({ userErrors: [{ field: null, message }] });
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY) {
    return fail("Enter a whole number of 0 or more.");
  }
  const context = await getStoreContext(admin, shop);
  if (!context.locationId) return fail("No primary location found.");
  const prepared = await prepareInventory(admin, context, inventoryItemId, tracked);
  if (prepared.length) return fail(prepared.join(" "));
  const { userErrors } = await run(
    admin,
    INVENTORY_SET,
    {
      idempotencyKey: randomUUID(),
      input: {
        name: "available",
        reason: "received",
        referenceDocumentUri: REFERENCE_URI,
        quantities: [
          { inventoryItemId, locationId: context.locationId, quantity, changeFromQuantity: null },
        ],
      },
    },
    "inventorySetQuantities",
  );
  return userErrors.length ? { userErrors } : { quantity };
}

/** Round to cents, never below 0.01. */
const roundPrice = (n) => Math.max(0.01, Math.round(n * 100) / 100).toFixed(2);

/**
 * Change every variant price of one product by `percent` (−90 … +500).
 * sale: "markdown" keeps the old price as compare-at (shows as a sale),
 *       "keep" leaves compare-at alone (cleared if it would be ≤ new price),
 *       "end" clears compare-at (end a sale).
 * Returns { userErrors } or { changed }.
 */
export async function changeProductPrices(admin, productId, percent, sale) {
  const product = await getVariants(admin, productId);
  if (!product) return { userErrors: [{ field: null, message: "Product not found." }] };
  const factor = 1 + percent / 100;
  const variants = product.variants.map((v) => {
    const old = Number(v.price ?? 0);
    const price = roundPrice(old * factor);
    let compareAtPrice = v.compareAtPrice;
    if (sale === "markdown" && percent < 0) compareAtPrice = compareAtPrice ?? money(old);
    if (sale === "end") compareAtPrice = null;
    if (compareAtPrice && Number(compareAtPrice) <= Number(price)) compareAtPrice = null;
    return { id: v.id, price, compareAtPrice };
  });
  const { userErrors } = await run(
    admin,
    VARIANT_UPDATE,
    { productId, variants },
    "productVariantsBulkUpdate",
  );
  return userErrors.length ? { userErrors, title: product.title } : { changed: variants.length };
}

/**
 * Set the available quantity of every variant of one product (tracking is
 * turned on where needed). Returns { userErrors } or { changed }.
 */
export async function setProductStock(admin, shop, productId, quantity) {
  const product = await getVariants(admin, productId);
  if (!product) return { userErrors: [{ field: null, message: "Product not found." }] };
  const rows = product.variants.map((v) => ({
    id: v.id,
    price: v.price ?? "",
    compareAtPrice: v.compareAtPrice ?? "",
    sku: v.sku ?? "",
    quantity: String(quantity),
  }));
  const result = await saveVariants(admin, shop, product, rows);
  if (result.userErrors) return result;
  if (result.warnings.length) return { userErrors: result.warnings.map((message) => ({ field: null, message })) };
  return { changed: product.variants.length };
}
