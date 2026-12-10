/**
 * Shopify catalog operations (Admin GraphQL 2026-10).
 *
 * Shared by the product page (app._index.jsx) and reconciliation
 * (api.reconcile.jsx). Every operation here was validated against the
 * 2026-10 schema with the Shopify Dev MCP.
 *
 * Create / edit flow:
 *   1. productCreate / productUpdate   (core fields + image via `media`)
 *   2. productVariantsBulkUpdate       (price, compare-at, SKU, tracking)
 *   3. inventoryActivate + inventorySetQuantities at the primary location
 *   4. productReorderMedia             (edit only: make a new image the featured one)
 *   5. publishablePublish              (Online Store, when the product becomes ACTIVE)
 *
 * Step 1 failing fails the request. Steps 2–5 failing produce warnings: the
 * product exists, so we report what didn't apply instead of pretending
 * nothing happened.
 */
import { randomUUID } from "node:crypto";

/* -------------------------------------------------------------------------- */
/*                                  Constants                                 */
/* -------------------------------------------------------------------------- */

export const EDITABLE_STATUSES = ["ACTIVE", "DRAFT"];
const MONEY_RE = /^\d+(\.\d{1,2})?$/;
const MAX_QUANTITY = 1_000_000_000;
const CONTEXT_TTL_MS = 10 * 60 * 1000;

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

/** Fields shared by the catalog list and reconciliation. */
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
  variants(first: 1) {
    nodes {
      id
      price
      compareAtPrice
      sku
      inventoryQuantity
      inventoryItem {
        id
        tracked
      }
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
  ) {
    product(id: $id) {
      ${PRODUCT_FIELDS}
      onlineStoreUrl
    }
  }`;

const PRODUCT_CREATE = `#graphql
  mutation CatalogProductCreate(
    $product: ProductCreateInput!
    $media: [CreateMediaInput!]
  ) {
    productCreate(product: $product, media: $media) {
      product {
        id
        handle
        variants(first: 1) {
          nodes {
            id
            inventoryItem {
              id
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
  mutation CatalogProductUpdate(
    $product: ProductUpdateInput!
    $media: [CreateMediaInput!]
  ) {
    productUpdate(product: $product, media: $media) {
      product {
        id
        # Newest media first. (last: 1 is rejected: "using last without before is not supported".)
        media(first: 1, reverse: true) {
          nodes {
            id
          }
        }
        variants(first: 1) {
          nodes {
            id
            inventoryItem {
              id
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

const VARIANT_UPDATE = `#graphql
  mutation CatalogVariantUpdate(
    $productId: ID!
    $variants: [ProductVariantsBulkInput!]!
  ) {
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

const INVENTORY_ACTIVATE = `#graphql
  mutation CatalogInventoryActivate($inventoryItemId: ID!, $locationId: ID!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) {
      inventoryLevel {
        id
      }
      userErrors {
        field
        message
      }
    }
  }`;

// 2026-04+: the @idempotent key is required, and changeFromQuantity replaces
// ignoreCompareQuantity (null = skip the compare-and-swap check).
const INVENTORY_SET = `#graphql
  mutation CatalogInventorySet(
    $input: InventorySetQuantitiesInput!
    $idempotencyKey: String!
  ) {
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
async function run(admin, operation, variables, payloadKey, errorsKey = "userErrors") {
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

const messages = (userErrors) => userErrors.map((e) => e.message).join(" ");

/* -------------------------------------------------------------------------- */
/*                                Store context                               */
/* -------------------------------------------------------------------------- */

const contextCache = new Map(); // shop -> { value, expiresAt }

/**
 * The Online Store publication's channel has the handle "online_store".
 * Its catalog title is "Channel Catalog <id> for Online Store", so the title
 * is only a fallback.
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
 * shop for 10 minutes (they almost never change).
 * `onlineStorePublicationId` is null if the Online Store channel isn't installed.
 */
export async function getStoreContext(admin, shop) {
  const cached = contextCache.get(shop);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { data, userErrors } = await run(admin, STORE_CONTEXT_QUERY, {});
  if (userErrors.length) throw new Error(messages(userErrors));

  const onlineStore = data.publications.nodes.find(isOnlineStorePublication);
  const value = {
    timezone: data.shop?.ianaTimezone || "UTC",
    shopDomain: data.shop?.myshopifyDomain ?? shop,
    locationId: data.location?.id ?? null,
    locationName: data.location?.name ?? null,
    onlineStorePublicationId: onlineStore?.id ?? null,
  };
  contextCache.set(shop, { value, expiresAt: Date.now() + CONTEXT_TTL_MS });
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
/*                               Product mapping                              */
/* -------------------------------------------------------------------------- */

/** Flatten a GraphQL product node into the shape the UI and MongoDB use. */
export function flattenProduct(node) {
  const variant = node.variants?.nodes?.[0];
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
    price: variant?.price ?? null,
    compareAtPrice: variant?.compareAtPrice ?? null,
    sku: variant?.sku ?? "",
    inventoryQuantity: variant?.inventoryQuantity ?? null,
    tracked: variant?.inventoryItem?.tracked ?? false,
    publishedToOnlineStore: node.publishedOnPublication ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/*                              Form validation                               */
/* -------------------------------------------------------------------------- */

const field = (formData, name) => String(formData.get(name) ?? "").trim();

/**
 * Validate the create/edit form. Returns `{ errors, input }` where errors are
 * userError-shaped ({ field: [name], message }) so the UI shows them inline.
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
    imageUrl: field(formData, "imageUrl"),
  };

  if (!input.title) fail("title", "Title is required.");
  else if (input.title.length > 255) fail("title", "Title must be 255 characters or fewer.");

  const statuses = allowArchived ? [...EDITABLE_STATUSES, "ARCHIVED"] : EDITABLE_STATUSES;
  if (!statuses.includes(input.status)) fail("status", "Choose Active or Draft.");

  if (input.price && !MONEY_RE.test(input.price)) {
    fail("price", "Enter a price like 19.99.");
  }
  if (input.compareAtPrice && !MONEY_RE.test(input.compareAtPrice)) {
    fail("compareAtPrice", "Enter a compare-at price like 29.99.");
  }
  if (
    input.price &&
    input.compareAtPrice &&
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

  if (input.imageUrl) {
    let url;
    try {
      url = new URL(input.imageUrl);
    } catch {
      url = null;
    }
    if (!url || url.protocol !== "https:") {
      fail("imageUrl", "Enter a full https:// image URL.");
    }
  }

  return { errors, input };
}

/* -------------------------------------------------------------------------- */
/*                         Steps shared by create/edit                        */
/* -------------------------------------------------------------------------- */

/** Price, compare-at, SKU and tracking on the product's single variant. */
async function updateVariant(admin, productId, variantId, input, { isEdit }) {
  const variant = { id: variantId };
  if (input.price) variant.price = input.price;
  // On edit an empty compare-at clears it; on create we just leave it unset.
  if (input.compareAtPrice) variant.compareAtPrice = input.compareAtPrice;
  else if (isEdit) variant.compareAtPrice = null;

  const inventoryItem = {};
  if (input.sku || isEdit) inventoryItem.sku = input.sku;
  if (input.inventoryQuantity !== "") inventoryItem.tracked = true;
  if (Object.keys(inventoryItem).length) variant.inventoryItem = inventoryItem;

  if (Object.keys(variant).length === 1) return [];

  const { userErrors } = await run(
    admin,
    VARIANT_UPDATE,
    { productId, variants: [variant] },
    "productVariantsBulkUpdate",
  );
  return userErrors.length ? [`Price/SKU not saved: ${messages(userErrors)}`] : [];
}

/**
 * Stock the item at the primary location and set its available quantity.
 * Since 2026-04, setting a quantity at an unstocked location creates an
 * inactive level, so we activate first (a no-op if already active).
 */
async function setAvailableQuantity(admin, context, inventoryItemId, quantity) {
  if (!context.locationId) return ["Inventory not set: no primary location found."];

  const activated = await run(
    admin,
    INVENTORY_ACTIVATE,
    { inventoryItemId, locationId: context.locationId },
    "inventoryActivate",
  );
  if (activated.userErrors.length) {
    return [`Inventory not set: ${messages(activated.userErrors)}`];
  }

  const { userErrors } = await run(
    admin,
    INVENTORY_SET,
    {
      idempotencyKey: randomUUID(),
      input: {
        name: "available",
        reason: "correction",
        referenceDocumentUri: "app://practice-app/catalog",
        quantities: [
          {
            inventoryItemId,
            locationId: context.locationId,
            quantity: Number(quantity),
            changeFromQuantity: null, // merchant typed an absolute value
          },
        ],
      },
    },
    "inventorySetQuantities",
  );
  return userErrors.length ? [`Inventory not set: ${messages(userErrors)}`] : [];
}

/** Publish to the Online Store. Returns warnings (empty on success). */
async function publishToOnlineStore(admin, context, productId) {
  if (!context.onlineStorePublicationId) {
    return ["Not published: the Online Store channel isn't installed on this shop."];
  }
  const { userErrors } = await run(
    admin,
    PUBLISH,
    { id: productId, input: [{ publicationId: context.onlineStorePublicationId }] },
    "publishablePublish",
  );
  return userErrors.length ? [`Not published to Online Store: ${messages(userErrors)}`] : [];
}

const imageMedia = (url, alt) => [
  { originalSource: url, mediaContentType: "IMAGE", alt: alt.slice(0, 512) },
];

/** ProductCreateInput / ProductUpdateInput core fields. */
function coreFields(input, { isEdit }) {
  const fields = { title: input.title, status: input.status };
  // On edit, empty strings clear the field; on create, empty fields are omitted.
  for (const key of ["descriptionHtml", "productType", "vendor"]) {
    if (input[key] || isEdit) fields[key] = input[key];
  }
  return fields;
}

/* -------------------------------------------------------------------------- */
/*                               Public actions                               */
/* -------------------------------------------------------------------------- */

/**
 * Create a product end to end.
 * Returns { userErrors } on failure, or { product, warnings, published }.
 */
export async function createProduct(admin, shop, input) {
  const context = await getStoreContext(admin, shop);

  const created = await run(
    admin,
    PRODUCT_CREATE,
    {
      product: coreFields(input, { isEdit: false }),
      media: input.imageUrl ? imageMedia(input.imageUrl, input.title) : null,
    },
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
        ...(await setAvailableQuantity(admin, context, variant.inventoryItem.id, input.inventoryQuantity)),
      );
    }
  } else {
    warnings.push("Price, SKU and inventory not set: the product has no default variant.");
  }

  let published = false;
  if (input.status === "ACTIVE") {
    const publishWarnings = await publishToOnlineStore(admin, context, product.id);
    published = publishWarnings.length === 0;
    warnings.push(...publishWarnings);
  }

  return { product: { id: product.id, handle: product.handle }, warnings, published };
}

/**
 * Update a product end to end. `original` carries the values the form was
 * opened with, so unchanged inventory/images aren't re-applied.
 * Returns { userErrors } on failure, or { product, warnings, published }.
 */
export async function updateProduct(admin, shop, id, input, original) {
  const context = await getStoreContext(admin, shop);
  const imageChanged = Boolean(input.imageUrl); // the edit form's image field is "replace with"

  const updated = await run(
    admin,
    PRODUCT_UPDATE,
    {
      product: { id, ...coreFields(input, { isEdit: true }) },
      media: imageChanged ? imageMedia(input.imageUrl, input.title) : null,
    },
    "productUpdate",
  );
  const product = updated.payload?.product;
  if (updated.userErrors.length || !product) return { userErrors: updated.userErrors };

  const warnings = [];
  const variant = product.variants?.nodes?.[0];

  if (variant) {
    warnings.push(...(await updateVariant(admin, id, variant.id, input, { isEdit: true })));
    const qtyChanged =
      input.inventoryQuantity !== "" && input.inventoryQuantity !== original.inventoryQuantity;
    if (qtyChanged && variant.inventoryItem?.id) {
      warnings.push(
        ...(await setAvailableQuantity(admin, context, variant.inventoryItem.id, input.inventoryQuantity)),
      );
    }
  }

  // productUpdate appends media; move the new image first so it's featured.
  // (Removing the old image needs write_files or a deprecated mutation, so it stays in the gallery.)
  const newMediaId = imageChanged ? product.media?.nodes?.[0]?.id : null;
  if (newMediaId) {
    const reordered = await run(
      admin,
      REORDER_MEDIA,
      { id, moves: [{ id: newMediaId, newPosition: "0" }] },
      "productReorderMedia",
      "mediaUserErrors",
    );
    if (reordered.userErrors.length) {
      warnings.push(`New image added but not set as featured: ${messages(reordered.userErrors)}`);
    }
  }

  // Active means live: publish if it's Active and not on the Online Store yet.
  // This covers switching Draft → Active and Active products that were never published.
  let published = false;
  if (input.status === "ACTIVE" && !original.published) {
    const publishWarnings = await publishToOnlineStore(admin, context, id);
    published = publishWarnings.length === 0;
    warnings.push(...publishWarnings);
  }

  return { product: { id }, warnings, published };
}

/**
 * Load one product for the product page. Returns null if it doesn't exist.
 * `storefrontUrl` falls back to https://<shop>/products/<handle> because
 * onlineStoreUrl is null on password-protected (e.g. development) stores.
 */
export async function getProduct(admin, shop, id) {
  const context = await getStoreContext(admin, shop);
  const { data, userErrors } = await run(admin, PRODUCT_QUERY, {
    id,
    ...publicationVariables(context),
  });
  if (userErrors.length) throw new Error(messages(userErrors));
  if (!data?.product) return null;

  const product = flattenProduct(data.product);
  return {
    ...product,
    storefrontUrl:
      data.product.onlineStoreUrl ??
      (product.publishedToOnlineStore && context.shopDomain
        ? `https://${context.shopDomain}/products/${product.handle}`
        : null),
  };
}

/**
 * Publish to or unpublish from the Online Store.
 * Returns { userErrors } on failure or { published } on success.
 */
export async function setOnlineStorePublication(admin, shop, id, publish) {
  const context = await getStoreContext(admin, shop);
  if (!context.onlineStorePublicationId) {
    return {
      userErrors: [{ field: null, message: "The Online Store sales channel isn't installed on this shop." }],
    };
  }
  const { userErrors } = await run(
    admin,
    publish ? PUBLISH : UNPUBLISH,
    { id, input: [{ publicationId: context.onlineStorePublicationId }] },
    publish ? "publishablePublish" : "publishableUnpublish",
  );
  return userErrors.length ? { userErrors } : { published: publish };
}

/** Delete a product. Returns { userErrors } or { deletedProductId }. */
export async function deleteProduct(admin, id) {
  const { payload, userErrors } = await run(
    admin,
    PRODUCT_DELETE,
    { input: { id } },
    "productDelete",
  );
  if (userErrors.length || !payload?.deletedProductId) {
    return { userErrors: userErrors.length ? userErrors : [{ field: null, message: "Product wasn't deleted." }] };
  }
  return { deletedProductId: payload.deletedProductId };
}
