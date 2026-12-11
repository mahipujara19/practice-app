/**
 * GET /api/export?report=products|health|history — CSV reports.
 *
 *  - products: the catalogue from the MongoDB copy (fast, no Shopify calls).
 *  - health:   every product with what's missing (live Shopify scan).
 *  - history:  every recorded change, newest first (last 180 days).
 *
 * Called with fetch from the embedded app (App Bridge adds the session token).
 */
import { authenticate } from "../shopify.server";
import { scanCatalogHealth, toCsv } from "../insights.server";
import { Product, connectMongo, getHistory } from "../db.mongo.server";
import { errorMessage, getStoreContext } from "../shopify-catalog.server";
import { HEALTH_CHECKS } from "../components/health-checks";
import { FIELD_LABELS, SOURCES } from "../components/change-text";

export const REPORTS = ["products", "health", "history"];
const HISTORY_LIMIT = 20000;
const HEALTH_COLUMNS = {
  not_live: "Not on Online Store",
  no_image: "No image",
  zero_price: "Price $0.00",
  no_description: "No description",
  no_sku: "No SKU",
  no_seo: "No SEO description",
  no_type: "No product type",
};

const idNumber = (gid) => String(gid ?? "").split("/").pop();
const stripHtml = (html) => (html ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

function localTime(date, timezone) {
  // yyyy-mm-dd hh:mm in the shop's timezone: sorts correctly in spreadsheets.
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timezone,
    }).formatToParts(new Date(date)).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

async function productsCsv(shop, timezone) {
  await connectMongo();
  const products = await Product.find({ shop, deletedAt: null }).sort({ title: 1 }).lean();
  return toCsv(
    ["Product ID", "Title", "Handle", "Status", "Online Store", "Type", "Vendor", "Price", "Compare-at price", "SKU", "Stock (tracked total)", "Variants", "Image URL", "Description", "Last updated in Shopify"],
    products.map((p) => [
      idNumber(p.shopifyId), p.title, p.handle, p.status,
      p.publishedToOnlineStore === true ? "Published" : p.publishedToOnlineStore === false ? "Not published" : "",
      p.productType, p.vendor, p.price, p.compareAtPrice, p.sku, p.inventoryQty ?? "", p.variantCount ?? "",
      p.imageUrl, stripHtml(p.description).slice(0, 500),
      p.shopifyUpdatedAt ? localTime(p.shopifyUpdatedAt, timezone) : "",
    ]),
  );
}

async function healthCsv(admin, shop) {
  const health = await scanCatalogHealth(admin, shop);
  const keys = Object.keys(HEALTH_CHECKS);
  return toCsv(
    ["Product ID", "Title", "Status", "Problems", "Suggestions", ...keys.map((k) => HEALTH_COLUMNS[k] ?? HEALTH_CHECKS[k].label)],
    health.products.map((p) => [
      idNumber(p.id), p.title, p.status,
      p.issues.filter((i) => HEALTH_CHECKS[i].severity !== "info").length,
      p.issues.filter((i) => HEALTH_CHECKS[i].severity === "info").length,
      ...keys.map((k) => (p.issues.includes(k) ? "Yes" : "")),
    ]),
  );
}

async function historyCsv(shop, timezone) {
  const rows = await getHistory(shop, { limit: HISTORY_LIMIT });
  return toCsv(
    ["When", "Product ID", "Product", "Change", "From", "To", "Source"],
    rows.map((r) => [
      localTime(r.at, timezone), idNumber(r.productId), r.title, FIELD_LABELS[r.field] ?? r.field,
      r.from ?? "", r.to ?? "", SOURCES[r.source]?.label ?? r.source,
    ]),
  );
}

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const report = new URL(request.url).searchParams.get("report");
  if (!REPORTS.includes(report)) return new Response("Unknown report.", { status: 400 });
  try {
    const { timezone } = await getStoreContext(admin, session.shop).catch(() => ({ timezone: "UTC" }));
    const csv =
      report === "products"
        ? await productsCsv(session.shop, timezone)
        : report === "health"
          ? await healthCsv(admin, session.shop)
          : await historyCsv(session.shop, timezone);
    // BOM so Excel opens UTF-8 product names correctly.
    return new Response(String.fromCharCode(0xfeff) + csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${report}-${new Date().toISOString().slice(0, 10)}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return new Response(errorMessage(error), { status: 500 });
  }
};
