/**
 * Restock forecasts, product health checks and the Slack restock digest.
 *
 * - Sales speed needs the optional `read_orders` scope (requested from the
 *   Restock page). Without it, the report still works, minus forecasts.
 * - Results of the order scan are cached per shop for 15 minutes.
 */
import {
  LOW_STOCK_THRESHOLD,
  getStoreContext,
  messages,
  publicationVariables,
  run,
  scanLowStock,
} from "./shopify-catalog.server";
import { getSettings, updateSettings } from "./db.mongo.server";
import { getDemand } from "./restock-demand.server";
import { HEALTH_CHECKS } from "./components/health-checks";

export { HEALTH_CHECKS };

/* -------------------------------------------------------------------------- */
/*                                 Sales speed                                */
/* -------------------------------------------------------------------------- */

const SALES_QUERY = `#graphql
  query SalesVelocity($query: String!, $after: String) {
    orders(first: 25, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
      nodes {
        cancelledAt
        test
        lineItems(first: 30) {
          nodes {
            currentQuantity
            variant {
              id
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

const MAX_ORDER_PAGES = 20; // 500 orders
const SALES_CACHE_MS = 15 * 60 * 1000;
const salesCache = new Map(); // `${shop}:${days}` -> { at, value }

/**
 * Units sold per variant over the last `days` days (cancelled and test
 * orders excluded, refunds/removals respected via currentQuantity).
 * Returns { soldByVariant: Map, orders, truncated } or throws.
 */
export async function getSalesByVariant(admin, shop, days) {
  const key = `${shop}:${days}`;
  const cached = salesCache.get(key);
  if (cached && Date.now() - cached.at < SALES_CACHE_MS) return cached.value;

  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const soldByVariant = new Map();
  let orders = 0;
  let after = null;
  let pages = 0;
  do {
    const { data, userErrors } = await run(admin, SALES_QUERY, {
      query: `created_at:>=${since}`,
      after,
    });
    if (userErrors.length) throw new Error(messages(userErrors));
    const connection = data?.orders;
    for (const order of connection?.nodes ?? []) {
      if (order.cancelledAt || order.test) continue;
      orders += 1;
      for (const line of order.lineItems.nodes) {
        if (!line.variant?.id || !line.currentQuantity) continue;
        soldByVariant.set(line.variant.id, (soldByVariant.get(line.variant.id) ?? 0) + line.currentQuantity);
      }
    }
    after = connection?.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null;
    pages += 1;
  } while (after && pages < MAX_ORDER_PAGES);

  const value = { soldByVariant, orders, truncated: Boolean(after) };
  salesCache.set(key, { at: Date.now(), value });
  return value;
}

/** Whether the optional read_orders scope is granted (false on any error). */
export async function canReadOrders(scopes) {
  try {
    const { granted } = await scopes.query();
    return granted.includes("read_orders");
  } catch {
    return false;
  }
}

/** Forget cached sales (after the merchant grants order access). */
export function clearSalesCache(shop) {
  for (const key of salesCache.keys()) if (key.startsWith(`${shop}:`)) salesCache.delete(key);
}

/* -------------------------------------------------------------------------- */
/*                               Restock report                               */
/* -------------------------------------------------------------------------- */

/** Settings → the thresholds argument of scanLowStock. */
export const thresholdsFrom = (settings) => ({
  default: settings.lowStockDefault ?? LOW_STOCK_THRESHOLD,
  byProduct: settings.thresholds ?? {},
});

/**
 * Every low / sold-out variant with a forecast.
 * `canReadOrders`: whether the optional read_orders scope is granted.
 * Returns { rows, summary, settings, sales: { available, orders, truncated, error } }.
 */
export async function buildRestockReport(admin, shop, { canReadOrders, query = "" } = {}) {
  const settings = await getSettings(shop);
  const scan = await scanLowStock(admin, { query, thresholds: thresholdsFrom(settings) });

  let sales = { available: false, orders: 0, truncated: false, error: null, needsApproval: false };
  let soldByVariant = new Map();
  if (canReadOrders) {
    try {
      const result = await getSalesByVariant(admin, shop, settings.salesWindowDays);
      soldByVariant = result.soldByVariant;
      sales = { available: true, orders: result.orders, truncated: result.truncated, error: null };
    } catch (error) {
      sales.error = error.message;
      // Scope granted, but protected customer data access not enabled in the Dev Dashboard.
      sales.needsApproval = /not approved to access the Order object|protected customer data/i.test(error.message);
    }
  }

  // Storefront demand: "Notify me" requests and sold-out views (30 days).
  const demand = await getDemand(shop).catch((error) => {
    console.warn(`[demand] ${shop}: ${error.message}`);
    return {};
  });

  const rows = scan.variants.map((v) => {
    const sold = sales.available ? (soldByVariant.get(v.id) ?? 0) : null;
    const perDay = sold === null ? null : sold / settings.salesWindowDays;
    const daysLeft =
      perDay === null ? null : v.available <= 0 ? 0 : perDay > 0 ? Math.floor(v.available / perDay) : null;
    // Enough to cover `coverDays` of sales, and at least back above the alert level.
    const target = Math.max(
      v.threshold + 1,
      perDay === null ? v.threshold + 1 : Math.ceil(perDay * settings.coverDays),
    );
    return {
      ...v,
      waiting: demand[v.id]?.waiting ?? 0,
      views: demand[v.id]?.views ?? 0,
      sold,
      perDay: perDay === null ? null : Math.round(perDay * 10) / 10,
      daysLeft,
      reorder: Math.max(0, target - Math.max(0, v.available)),
    };
  });

  // Most urgent first: Active before Draft, shoppers waiting, sold out, then fewest days left.
  rows.sort(
    (a, b) =>
      (b.productStatus === "ACTIVE") - (a.productStatus === "ACTIVE") ||
      b.waiting - a.waiting ||
      b.views - a.views ||
      (a.available > 0) - (b.available > 0) ||
      (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) ||
      a.available - b.available ||
      a.productTitle.localeCompare(b.productTitle),
  );

  // Shoppers still waiting for variants that are back in stock: time to tell them.
  const listed = new Set(rows.map((r) => r.id));
  const backIds = Object.keys(demand).filter((id) => demand[id].waiting > 0 && !listed.has(id));
  let backInStock = [];
  if (backIds.length) {
    try {
      backInStock = (await getWaitlistVariants(admin, backIds.slice(0, 100)))
        .filter((v) => v.availableForSale)
        .map((v) => ({ ...v, waiting: demand[v.id].waiting }))
        .sort((a, b) => b.waiting - a.waiting);
    } catch (error) {
      console.warn(`[demand] ${shop}: ${error.message}`);
    }
  }

  return {
    rows,
    settings,
    sales,
    backInStock,
    summary: {
      waiting: Object.values(demand).reduce((sum, d) => sum + d.waiting, 0),
      soldOut: scan.soldOutVariants,
      low: scan.lowVariants,
      products: scan.activeProductIds.length,
      draftProducts: scan.draftProducts,
      truncated: scan.truncated,
    },
  };
}

export const csvCell = (value) => {
  const text = value === null || value === undefined ? "" : String(value);
  // Quote, and neutralise spreadsheet formulas.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Header + rows (arrays) → CSV text. */
export const toCsv = (header, rows) =>
  [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";

/** Restock report rows → CSV (for suppliers / purchase orders). */
const WAITLIST_VARIANTS = `#graphql
  query WaitlistVariants($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        title
        availableForSale
        inventoryQuantity
        product {
          id
          title
          status
        }
      }
    }
  }`;

/** Variant details for waitlisted variants (missing/deleted ones are dropped). */
export async function getWaitlistVariants(admin, ids) {
  const response = await admin.graphql(WAITLIST_VARIANTS, { variables: { ids } });
  const json = await response.json();
  if (json.errors?.length && !json.data) throw new Error(json.errors[0].message);
  return (json.data?.nodes ?? [])
    .filter((n) => n?.id)
    .map((n) => ({
      id: n.id,
      title: n.title === "Default Title" ? null : n.title,
      availableForSale: n.availableForSale,
      available: n.inventoryQuantity,
      productId: n.product.id,
      productTitle: n.product.title,
      productStatus: n.product.status,
    }));
}

export function restockCsv(rows) {
  const header = [
    "Product",
    "Variant",
    "SKU",
    "Status",
    "Available",
    "Alert level",
    "Sold (window)",
    "Per day",
    "Days left",
    "Suggested reorder",
    "Shoppers waiting",
    "Sold-out views (30d)",
  ];
  const lines = rows.map((r) =>
    [
      r.productTitle,
      r.title ?? "",
      r.sku,
      r.productStatus,
      r.available,
      r.threshold,
      r.sold ?? "",
      r.perDay ?? "",
      r.daysLeft ?? "",
      r.reorder,
      r.waiting ?? 0,
      r.views ?? 0,
    ]
      .map(csvCell)
      .join(","),
  );
  return [header.join(","), ...lines].join("\n");
}

/* -------------------------------------------------------------------------- */
/*                                 Slack digest                               */
/* -------------------------------------------------------------------------- */

export const isSlackWebhook = (url) => /^https:\/\/hooks\.slack\.com\/services\/[\w/]+$/.test(url);

const variantName = (r) => (r.title ? `${r.productTitle} — ${r.title}` : r.productTitle);

/** Plain-text digest (Slack mrkdwn). Returns null when nothing needs restocking. */
export function digestText(report, shop) {
  const active = report.rows.filter((r) => r.productStatus === "ACTIVE");
  if (!active.length) return null;
  const soldOut = active.filter((r) => r.available <= 0);
  const low = active.filter((r) => r.available > 0);
  const line = (r) =>
    `• ${variantName(r)}${r.sku ? ` (${r.sku})` : ""}: *${r.available}* left` +
    (r.daysLeft !== null && r.available > 0 ? `, ~${r.daysLeft} days` : "") +
    ` → reorder ${r.reorder}`;
  const parts = [`*Restock report for ${shop}*`];
  if (soldOut.length) parts.push(`\n:red_circle: *Sold out (${soldOut.length})*`, ...soldOut.slice(0, 20).map(line));
  if (low.length) parts.push(`\n:large_yellow_circle: *Running low (${low.length})*`, ...low.slice(0, 20).map(line));
  if (soldOut.length > 20 || low.length > 20) parts.push("\n…open the app's Restock page for the full list.");
  return parts.join("\n");
}

/** POST a message to a Slack incoming webhook. Throws with a readable message. */
export async function postToSlack(url, text) {
  if (!isSlackWebhook(url)) throw new Error("That isn't a Slack incoming webhook URL.");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`Slack answered ${response.status}: ${(await response.text()).slice(0, 120)}`);
  }
}

/**
 * Build and send the digest for one shop. Returns { sent, reason }.
 * `canReadOrders` adds forecasts when the scope is granted.
 */
export async function sendRestockDigest(admin, shop, { canReadOrders = false, force = false } = {}) {
  const report = await buildRestockReport(admin, shop, { canReadOrders });
  const url = report.settings.slackWebhookUrl;
  if (!url) return { sent: false, reason: "No Slack webhook is set up." };
  const text = digestText(report, shop) ?? (force ? `*Restock report for ${shop}*\nNothing needs restocking. :white_check_mark:` : null);
  if (!text) return { sent: false, reason: "Nothing needs restocking." };
  await postToSlack(url, text);
  await updateSettings(shop, { lastDigestAt: new Date() });
  return { sent: true, reason: null };
}

/* -------------------------------------------------------------------------- */
/*                               Product health                               */
/* -------------------------------------------------------------------------- */

const HEALTH_QUERY = `#graphql
  query CatalogHealth($after: String, $publicationId: ID!, $withPublication: Boolean!) {
    products(first: 50, after: $after, sortKey: TITLE) {
      nodes {
        id
        title
        status
        descriptionHtml
        productType
        featuredMedia {
          preview {
            image {
              url
            }
          }
        }
        seo {
          title
          description
        }
        variantsCount {
          count
        }
        variants(first: 5) {
          nodes {
            sku
            price
          }
        }
        publishedOnPublication(publicationId: $publicationId) @include(if: $withPublication)
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }`;

const MAX_HEALTH_PAGES = 10; // 500 products

const stripHtml = (html) => (html ?? "").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();

function healthIssues(node, canCheckPublication) {
  const issues = [];
  const variants = node.variants?.nodes ?? [];
  if (canCheckPublication && node.status === "ACTIVE" && node.publishedOnPublication === false) {
    issues.push("not_live");
  }
  if (!node.featuredMedia) issues.push("no_image");
  if (variants.some((v) => Number(v.price) === 0)) issues.push("zero_price");
  if (stripHtml(node.descriptionHtml).length < 20) issues.push("no_description");
  if (variants.some((v) => !v.sku)) issues.push("no_sku");
  if (!node.seo?.description) issues.push("no_seo");
  if (!node.productType) issues.push("no_type");
  return issues;
}

/**
 * Check every product (up to 500, Archived skipped).
 * Returns { products: [{ id, title, status, imageUrl, issues }], counts,
 * checked, healthy, truncated }.
 */
export async function scanCatalogHealth(admin, shop) {
  const context = await getStoreContext(admin, shop);
  const canCheckPublication = Boolean(context.onlineStorePublicationId);
  const products = [];
  let after = null;
  let pages = 0;
  do {
    const { data, userErrors } = await run(admin, HEALTH_QUERY, {
      after,
      ...publicationVariables(context),
    });
    if (userErrors.length) throw new Error(messages(userErrors));
    for (const node of data?.products?.nodes ?? []) {
      if (node.status === "ARCHIVED") continue;
      products.push({
        id: node.id,
        title: node.title,
        status: node.status,
        imageUrl: node.featuredMedia?.preview?.image?.url ?? null,
        published: node.publishedOnPublication ?? null,
        issues: healthIssues(node, canCheckPublication),
      });
    }
    after = data?.products?.pageInfo?.hasNextPage ? data.products.pageInfo.endCursor : null;
    pages += 1;
  } while (after && pages < MAX_HEALTH_PAGES);

  const counts = Object.fromEntries(Object.keys(HEALTH_CHECKS).map((k) => [k, 0]));
  for (const p of products) for (const issue of p.issues) counts[issue] += 1;
  return {
    products,
    counts,
    checked: products.length,
    // Suggestions (severity "info") don't count against the score.
    healthy: products.filter((p) => !p.issues.some((issue) => HEALTH_CHECKS[issue].severity !== "info")).length,
    truncated: Boolean(after),
    canCheckPublication,
  };
}
