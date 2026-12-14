/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Products (app home)
 *
 * - KPI cards: total products, Active & live, low/out of stock, MongoDB sync
 * - Health filters (All / Active / Draft / Low stock / Missing image) + search
 * - Table with 1-click Draft ↔ Active toggle and -1/+1 stock buttons
 * - One Product Editor modal for both "Add product" and "Edit"
 *   (image by URL, file upload, or a generated product card)
 *
 * Every change is mirrored to MongoDB right away; webhooks and the background
 * sync (sync.server.js) cover changes made elsewhere in Shopify.
 *
 * Form fields are uncontrolled and read through FormData (Polaris web
 * components are form-associated), which is reliable on React 18.
 */
import { useEffect, useRef, useState } from "react";
import {
  Form,
  useFetcher,
  useLoaderData,
  useNavigate,
  useNavigation,
  useRevalidator,
  useSearchParams,
} from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  PRODUCTS_PAGE_QUERY,
  adjustStock,
  applyThreshold,
  changeProductPrices,
  clampThreshold,
  setProductStock,
  createProduct,
  deleteProduct,
  errorMessage,
  flattenProduct,
  getKpis,
  getProduct,
  getProductsByIds,
  getStoreContext,
  getVariants,
  parseProductForm,
  parseVariantsForm,
  publicationVariables,
  publishProduct,
  saveVariants,
  scanLowStock,
  setProductStatus,
  updateProduct,
} from "../shopify-catalog.server";
import {
  connectMongo,
  findProductIdsWithoutImage,
  getSettings,
  markProductDeleted,
  setProductThreshold,
  recordProductEvent,
  upsertProductSnapshot,
} from "../db.mongo.server";
import { getSyncHealth } from "../sync.server";
import { thresholdsFrom } from "../insights.server";
import {
  DeleteProductModal,
  ErrorBanner,
  OnlineStoreBadge,
  STATUS_LABELS,
  StatusSelect,
  WarningBanner,
  errorFor,
  formatDate,
  formatUsd,
  generalErrors,
  useElementEvent,
  useErrorToast,
  useMutationToast,
  useStableCallback,
} from "../components/catalog-ui";
import { generateProductImage } from "../components/product-image";
import { syncStorefrontSetupInBackground } from "../storefront-setup.server";
import { htmlToText, isSimpleHtml, textToHtml } from "../components/description-text";
import { useReportDownload } from "../components/csv-download";

/* -------------------------------------------------------------------------- */
/*                                  Constants                                 */
/* -------------------------------------------------------------------------- */

const PAGE_SIZE = 10;
const EDITOR_ID = "product-editor";
const VARIANTS_ID = "variant-editor";
const BULK_PRICE_ID = "bulk-price-modal";
const BULK_STOCK_ID = "bulk-stock-modal";
const MAX_BULK = 50;

/**
 * Health filters. `search` is a Shopify product search clause. low_stock
 * scans variants (a product with one sold-out size counts); missing_image
 * uses MongoDB because Shopify search can't filter on images.
 */
const FILTERS = {
  all: { label: "All" },
  active: { label: "Active", search: "status:active" },
  draft: { label: "Draft", search: "status:draft" },
  low_stock: { label: "Low / sold out" },
  missing_image: { label: "Missing image" },
};

/**
 * Description editor. Simple descriptions are edited as plain text (blank
 * line = new paragraph) and saved as <p> HTML; formatted ones open as HTML so
 * nothing is lost. The hidden input carries the HTML that gets saved.
 */
function DescriptionField({ initialHtml, error }) {
  const [mode, setMode] = useState(() => (isSimpleHtml(initialHtml) ? "text" : "html"));
  const [html, setHtml] = useState(initialHtml);
  const [text, setText] = useState(() => htmlToText(initialHtml));
  const areaRef = useRef(null);
  const formatted = !isSimpleHtml(html);

  useElementEvent(areaRef, "input", (event) => {
    const next = event.currentTarget.value ?? "";
    if (mode === "text") {
      setText(next);
      setHtml(textToHtml(next));
    } else {
      setHtml(next);
      setText(htmlToText(next));
    }
  });

  return (
    <s-stack direction="block" gap="small-200">
      <input type="hidden" name="descriptionHtml" value={html} />
      <s-text-area
        ref={areaRef}
        label="Description"
        value={mode === "text" ? text : html}
        rows={4}
        details={
          mode === "text"
            ? "Leave a blank line to start a new paragraph."
            : "HTML, as shown to customers. Tags like <strong> and <ul> are kept."
        }
        error={error}
      />
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-button
          variant="tertiary"
          onClick={() => setMode(mode === "text" ? "html" : "text")}
        >
          {mode === "text" ? "Edit as HTML" : "Edit as plain text"}
        </s-button>
        {mode === "html" && formatted && (
          <s-text color="subdued">Switching to plain text removes formatting once you type.</s-text>
        )}
      </s-stack>
    </s-stack>
  );
}

/** Fields whose errors render inline in the editor. */
const FORM_FIELDS = [
  "title",
  "descriptionHtml",
  "productType",
  "vendor",
  "status",
  "price",
  "compareAtPrice",
  "sku",
  "inventoryQuantity",
  "imageUrl",
  "imageFile",
  "seoTitle",
  "seoDescription",
  "lowStockAlert",
];

/** Product-ID list → one page of products (offset paging). */
async function pageOfIds(admin, shop, ids, page) {
  const slice = ids.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const products = await getProductsByIds(admin, shop, slice);
  return {
    products,
    pageInfo: { hasPreviousPage: page > 1, hasNextPage: page * PAGE_SIZE < ids.length, page },
  };
}

/* -------------------------------------------------------------------------- */
/*                               Server helpers                               */
/* -------------------------------------------------------------------------- */

/** Escape characters that have meaning in Shopify search syntax. */
function escapeSearchTerm(term) {
  return term.replace(/[\\:()"'*]/g, (char) => `\\${char}`);
}

/** "red shirt" + low_stock → "title:*red* AND title:*shirt* AND (…)" */
function buildSearchQuery(query, filter) {
  const parts = query
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `title:*${escapeSearchTerm(word)}*`);
  if (FILTERS[filter]?.search) parts.push(`(${FILTERS[filter].search})`);
  return parts.length ? parts.join(" AND ") : null;
}

/** "3 min ago" style label, computed on the server so hydration matches. */
function ageLabel(date) {
  if (!date) return null;
  const minutes = Math.floor((Date.now() - new Date(date).getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

const success = (intent, extra = {}) => ({
  ok: true,
  intent,
  userErrors: [],
  warnings: [],
  ...extra,
});
const failure = (intent, userErrors, extra = {}) => ({ ok: false, intent, userErrors, ...extra });
const isProductId = (id) => /^gid:\/\/shopify\/Product\/\d+$/.test(id);

/**
 * Mirror a product to MongoDB right after the app changed it. A MongoDB
 * problem never fails the Shopify change; the webhook will sync it later.
 */
async function mirrorToMongo(admin, shop, id) {
  try {
    const product = await getProduct(admin, shop, id);
    if (product) await upsertProductSnapshot(shop, product);
    return product;
  } catch (error) {
    console.warn(`[sync] ${shop}: couldn't mirror ${id} to MongoDB: ${errorMessage(error)}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*                                   Loader                                   */
/* -------------------------------------------------------------------------- */

async function loadProductPage(
  admin,
  shop,
  context,
  { query, filter, cursor, direction, page, lowStock, thresholds },
) {
  if (filter === "low_stock") {
    const scan = query ? await scanLowStock(admin, { query, thresholds }) : await lowStock;
    if (!scan) throw new Error("Couldn't check variant stock levels. Try again.");
    return { ...(await pageOfIds(admin, shop, scan.productIds, page)), truncated: scan.truncated };
  }
  if (filter === "missing_image") {
    // Shopify search can't filter on images, so MongoDB (synced) finds them.
    const { ids, total } = await findProductIdsWithoutImage(shop, {
      query,
      offset: (page - 1) * PAGE_SIZE,
      limit: PAGE_SIZE,
    });
    const products = await getProductsByIds(admin, shop, ids);
    return {
      products,
      pageInfo: { hasPreviousPage: page > 1, hasNextPage: page * PAGE_SIZE < total, page },
    };
  }

  const pagination =
    cursor && direction === "prev"
      ? { last: PAGE_SIZE, before: cursor }
      : { first: PAGE_SIZE, after: cursor };
  const response = await admin.graphql(PRODUCTS_PAGE_QUERY, {
    variables: {
      ...pagination,
      ...publicationVariables(context),
      query: buildSearchQuery(query, filter),
    },
  });
  const json = await response.json();
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join(" "));
  return {
    products: json.data.products.nodes.map(flattenProduct),
    pageInfo: json.data.products.pageInfo,
  };
}

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const params = new URL(request.url).searchParams;
  // Loaders re-run after every save, so alert-level changes reach the storefront badge.
  syncStorefrontSetupInBackground(admin, shop);

  const filterParam = params.get("filter") || "all";
  const filters = {
    query: (params.get("query") || "").trim(),
    filter: filterParam in FILTERS ? filterParam : "all",
  };
  const paging = {
    cursor: params.get("cursor") || null,
    direction: params.get("direction") === "prev" ? "prev" : "next",
    page: Math.max(1, Number.parseInt(params.get("page") || "1", 10) || 1),
  };

  const result = {
    products: [],
    pageInfo: { hasNextPage: false, hasPreviousPage: false },
    filters,
    timezone: "UTC",
    lowStockDefault: 5,
    editProduct: null,
    onlineStoreAvailable: true,
    kpis: null,
    sync: { available: false },
    loadError: null,
  };

  try {
    const [context, settings] = await Promise.all([
      getStoreContext(admin, shop),
      getSettings(shop).catch(() => null), // MongoDB down: fall back to defaults
    ]);
    result.timezone = context.timezone;
    result.onlineStoreAvailable = Boolean(context.onlineStorePublicationId);
    const thresholds = thresholdsFrom(settings ?? { lowStockDefault: 5, thresholds: {} });
    result.lowStockDefault = thresholds.default;
    const thresholdFor = (id) => thresholds.byProduct[id] ?? thresholds.default;

    // Opened from another page (e.g. Product health → Fix): open its editor.
    const editId = params.get("edit");
    const editProduct = isProductId(editId || "")
      ? getProduct(admin, shop, editId).catch(() => null)
      : Promise.resolve(null);

    // One variant scan feeds both the Low stock KPI and (unsearched) filter.
    const lowStock = scanLowStock(admin, { thresholds }).catch(() => null);
    const [page, kpis, low, sync, edit] = await Promise.all([
      loadProductPage(admin, shop, context, { ...filters, ...paging, lowStock, thresholds }).catch(
        (error) => ({ error }),
      ),
      getKpis(admin).catch(() => null),
      lowStock,
      getSyncHealth(admin, shop), // also starts a background sync if stale
      editProduct,
    ]);

    result.editProduct = edit ? applyThreshold(edit, thresholdFor(edit.id)) : null;
    result.kpis = kpis && {
      ...kpis,
      // Customers can't see drafts, so the headline counts Active products only.
      lowStock: low ? low.activeProductIds.length : null,
      lowStockDrafts: low?.draftProducts ?? 0,
      soldOutVariants: low?.soldOutVariants ?? null,
      lowVariants: low?.lowVariants ?? null,
      lowStockTruncated: Boolean(low?.truncated),
    };
    result.sync = { ...sync, lastSyncedLabel: ageLabel(sync.lastSyncedAt) };
    if (page.error) {
      result.loadError =
        filters.filter === "missing_image" && !sync.available
          ? `The Missing image filter uses MongoDB, which isn't reachable: ${sync.error}`
          : errorMessage(page.error);
    } else {
      result.products = page.products.map((p) => applyThreshold(p, thresholdFor(p.id)));
      result.pageInfo = page.pageInfo;
      result.listTruncated = Boolean(page.truncated);
    }
  } catch (error) {
    result.loadError = errorMessage(error);
  }
  return result;
};

/* -------------------------------------------------------------------------- */
/*                                   Action                                   */
/* -------------------------------------------------------------------------- */

/**
 * The editor's "Low-stock alert" field: empty = store default. Returns an
 * error list, or a function that stores the level once the product exists.
 */
function parseAlertLevel(formData) {
  const text = String(formData.get("lowStockAlert") ?? "").trim();
  const previous = String(formData.get("previousAlert") ?? "");
  if (text && !/^\d+$/.test(text)) {
    return { errors: [{ field: ["lowStockAlert"], message: "Enter a whole number, or leave empty for the store default." }] };
  }
  return {
    errors: [],
    apply: async (shop, productId) => {
      if (text === previous) return;
      await setProductThreshold(shop, productId, text === "" ? null : clampThreshold(text)).catch((error) =>
        console.warn(`[settings] ${shop}: couldn't save alert level: ${errorMessage(error)}`),
      );
    },
  };
}

async function handleSave(admin, shop, formData) {
  const session = String(formData.get("session") || "");
  const id = String(formData.get("id") || "");
  const alert = parseAlertLevel(formData);

  // Create
  if (!id) {
    const { errors, input } = parseProductForm(formData);
    if (errors.length || alert.errors.length) return failure("save", [...errors, ...alert.errors], { session });
    const result = await createProduct(admin, shop, input);
    if (result.userErrors) return failure("save", result.userErrors, { session });
    await alert.apply(shop, result.product.id);
    const product = await mirrorToMongo(admin, shop, result.product.id);
    return success("save", { ...result, created: true, session, title: product?.title ?? input.title });
  }

  // Update: compare against Shopify's current state, not the browser's copy.
  if (!isProductId(id)) return failure("save", [{ field: null, message: "Invalid product." }], { session });
  const current = await getProduct(admin, shop, id);
  if (!current) {
    return failure("save", [{ field: null, message: "This product no longer exists in Shopify." }], {
      session,
    });
  }
  const { errors, input } = parseProductForm(formData, { allowArchived: true });
  if (errors.length || alert.errors.length) return failure("save", [...errors, ...alert.errors], { session });

  const result = await updateProduct(admin, shop, input, current);
  if (result.userErrors) return failure("save", result.userErrors, { session });
  await alert.apply(shop, id);
  await mirrorToMongo(admin, shop, id);
  return success("save", { ...result, session, title: input.title });
}

/* ------------------------------- Bulk actions ----------------------------- */

const BULK_INTENTS = new Set(["bulkStatus", "bulkPrice", "bulkStock", "restoreStatuses"]);

/**
 * Apply one change to many products. Each product is independent: failures
 * are reported per product and never stop the rest.
 * restoreStatuses (Undo) takes "id|STATUS" pairs.
 */
async function handleBulk(admin, shop, intent, formData) {
  const entries = formData.getAll("id").map(String).slice(0, MAX_BULK);
  const failed = [];
  const previous = []; // for Undo of a status change
  let changed = 0;

  // Validate the inputs once, before touching any product.
  let status;
  let percent;
  let sale;
  let quantity;
  if (intent === "bulkStatus") {
    status = String(formData.get("status"));
    if (!["ACTIVE", "DRAFT"].includes(status)) return failure(intent, [{ field: null, message: "Choose Active or Draft." }]);
  }
  if (intent === "bulkPrice") {
    const text = String(formData.get("percent") ?? "").trim();
    percent = Number(text);
    sale = String(formData.get("sale") || "keep");
    if (!/^-?\d+(\.\d+)?$/.test(text) || percent === 0 || percent < -90 || percent > 500) {
      return failure(intent, [{ field: ["percent"], message: "Enter a change between -90 and 500 (not 0)." }]);
    }
    if (!["keep", "markdown", "end"].includes(sale)) sale = "keep";
  }
  if (intent === "bulkStock") {
    const text = String(formData.get("quantity") ?? "").trim();
    quantity = Number(text);
    if (!/^\d+$/.test(text) || quantity > 1_000_000) {
      return failure(intent, [{ field: ["quantity"], message: "Enter a whole number of 0 or more." }]);
    }
  }

  for (const entry of entries) {
    const [productId, restoreTo] = intent === "restoreStatuses" ? entry.split("|") : [entry];
    if (!isProductId(productId)) continue;
    try {
      let result;
      if (intent === "bulkStatus" || intent === "restoreStatuses") {
        const current = await getProduct(admin, shop, productId);
        if (!current) result = { userErrors: [{ message: "No longer exists." }] };
        else {
          const target = intent === "bulkStatus" ? status : restoreTo;
          if (current.status === target || current.status === "ARCHIVED") continue;
          result = await setProductStatus(admin, shop, current, target);
          if (!result.userErrors) previous.push(`${productId}|${current.status}`);
        }
      } else if (intent === "bulkPrice") {
        result = await changeProductPrices(admin, productId, percent, sale);
      } else {
        result = await setProductStock(admin, shop, productId, quantity);
      }
      if (result.userErrors) {
        const product = await getProduct(admin, shop, productId).catch(() => null);
        failed.push({ field: null, message: `${product?.title ?? "A product"}: ${result.userErrors[0]?.message}` });
      } else {
        changed += 1;
        await mirrorToMongo(admin, shop, productId);
      }
    } catch (error) {
      failed.push({ field: null, message: errorMessage(error) });
    }
  }

  if (!changed && failed.length) return failure(intent, failed);
  return success(intent, { changed, failed, previous, status });
}

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const id = String(formData.get("id") || "");

  try {
    if (intent === "save") return await handleSave(admin, shop, formData);

    if (intent === "publishAll") {
      const ids = formData.getAll("id").map(String).filter(isProductId).slice(0, 50);
      const errors = [];
      let publishedCount = 0;
      for (const productId of ids) {
        const result = await publishProduct(admin, shop, productId);
        if (result.userErrors) errors.push(...result.userErrors);
        else {
          publishedCount += 1;
          await mirrorToMongo(admin, shop, productId);
        }
      }
      return publishedCount ? success(intent, { publishedCount }) : failure(intent, errors);
    }

    if (BULK_INTENTS.has(intent)) return await handleBulk(admin, shop, intent, formData);

    if (!isProductId(id)) return failure(intent, [{ field: null, message: "Missing product ID." }]);

    if (intent === "delete") {
      const title = String(formData.get("title") || "");
      const result = await deleteProduct(admin, id);
      if (result.userErrors) return failure(intent, result.userErrors);
      try {
        await connectMongo();
        await markProductDeleted(id, shop);
        await recordProductEvent(shop, id, title, "deleted", "app");
      } catch (error) {
        console.warn(`[sync] ${shop}: couldn't mark ${id} deleted: ${errorMessage(error)}`);
      }
      return success(intent);
    }

    if (intent === "publish") {
      const result = await publishProduct(admin, shop, id);
      if (result.userErrors) return failure(intent, result.userErrors);
      await mirrorToMongo(admin, shop, id);
      return success(intent);
    }

    // Quick actions need the product's current state.
    const current = intent === "saveVariants" ? null : await getProduct(admin, shop, id);
    if (intent !== "saveVariants" && !current) {
      return failure(intent, [{ field: null, message: "This product no longer exists." }]);
    }
    if (intent === "toggleStatus") {
      const status = current.status === "ACTIVE" ? "DRAFT" : "ACTIVE";
      const result = await setProductStatus(admin, shop, current, status);
      if (result.userErrors) return failure(intent, result.userErrors);
      await mirrorToMongo(admin, shop, id);
      return success(intent, { ...result, title: current.title });
    }

    if (intent === "saveVariants") {
      const session = String(formData.get("session") || "");
      const product = await getVariants(admin, id);
      if (!product) {
        return failure(intent, [{ field: null, message: "This product no longer exists." }], { session });
      }
      const { errors, rows } = parseVariantsForm(formData, product.variants.map((v) => v.id));
      if (errors.length) return failure(intent, errors, { session });
      const result = await saveVariants(admin, shop, product, rows);
      if (result.userErrors) return failure(intent, result.userErrors, { session });
      if (result.changedVariants) await mirrorToMongo(admin, shop, id);
      return success(intent, { ...result, title: product.title, session });
    }

    if (intent === "adjustStock") {
      const delta = Number(formData.get("delta"));
      const result = await adjustStock(admin, shop, current, delta);
      if (result.userErrors) return failure(intent, result.userErrors);
      await mirrorToMongo(admin, shop, id);
      return success(intent, result);
    }

    return failure(intent, [{ field: null, message: `Unknown action "${intent}".` }]);
  } catch (error) {
    return failure(intent, [{ field: null, message: errorMessage(error) }], {
      session: String(formData.get("session") || ""),
    });
  }
};

/* -------------------------------------------------------------------------- */
/*                                Client helpers                              */
/* -------------------------------------------------------------------------- */

function saveToast(data) {
  const name = data.title ? `"${data.title}"` : "Product";
  const verb = data.created ? "created" : "saved";
  if (data.published) return `${name} ${verb} and live on Online Store`;
  if (data.unpublished) return `${name} ${verb} and hidden from Online Store`;
  return `${name} ${verb}`;
}

/** Build a URL for the page with the given filter/search/paging. */
function pageUrl({ query = "", filter = "all", ...rest }) {
  const params = new URLSearchParams();
  if (query) params.set("query", query);
  if (filter !== "all") params.set("filter", filter);
  for (const [key, value] of Object.entries(rest)) {
    if (value != null && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `/app?${search}` : "/app";
}

/* -------------------------------------------------------------------------- */
/*                                 KPI cards                                  */
/* -------------------------------------------------------------------------- */

function KpiCard({ label, value, detail = undefined, children = undefined }) {
  return (
    <s-section>
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value ?? "—"}</s-heading>
        {detail && <s-text color="subdued">{detail}</s-text>}
        {children}
      </s-stack>
    </s-section>
  );
}

function SyncHealthCard({ sync, total }) {
  const fetcher = useFetcher();
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const running = fetcher.state !== "idle";
  const lastHandled = useRef(null);

  // Quiet toast for "nothing changed"; a summary when something did.
  useEffect(() => {
    const data = fetcher.data;
    if (fetcher.state !== "idle" || !data || lastHandled.current === data) return;
    lastHandled.current = data;
    if (!data.ok) return;
    if (data.unchanged) {
      shopify.toast.show("Already in sync — no changes detected");
    } else {
      const parts = [
        data.upsertedCount && `${data.upsertedCount} added`,
        data.modifiedCount && `${data.modifiedCount} updated`,
        data.deletedCount && `${data.deletedCount} removed`,
      ].filter(Boolean);
      shopify.toast.show(`MongoDB synced: ${parts.join(", ")}`);
    }
  }, [fetcher.state, fetcher.data, shopify]);

  // A background sync started with this page load: refresh when it's likely done.
  useEffect(() => {
    if (!sync.syncing) return undefined;
    const timer = setTimeout(() => revalidator.revalidate(), 4000);
    return () => clearTimeout(timer);
  }, [sync.syncing, revalidator]);

  let tone = "success";
  let label = "In sync";
  if (!sync.available) [tone, label] = ["critical", "Unavailable"];
  else if (sync.syncing || running) [tone, label] = ["info", "Syncing…"];
  else if (sync.lastError) [tone, label] = ["critical", "Last sync failed"];
  else if (total != null && sync.count !== total) [tone, label] = ["warning", "Out of sync"];

  const detail = !sync.available
    ? sync.error
    : `${sync.count} products in MongoDB · edits sync instantly${sync.lastSyncedLabel ? ` · full check ${sync.lastSyncedLabel}` : ""}`;

  return (
    <s-section>
      <s-stack direction="block" gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-text color="subdued">MongoDB sync</s-text>
          <s-badge tone={tone}>{label}</s-badge>
        </s-stack>
        <s-text color="subdued">{detail}</s-text>
        {fetcher.data?.ok === false && <s-text tone="critical">{fetcher.data.error}</s-text>}
        <s-stack direction="inline">
          <s-button
            variant="tertiary"
            icon="refresh"
            loading={running}
            disabled={!sync.available}
            onClick={() => fetcher.submit(null, { method: "post", action: "/api/reconcile" })}
          >
            Sync now
          </s-button>
        </s-stack>
      </s-stack>
    </s-section>
  );
}

function KpiRow({ kpis, sync, lowStockDefault }) {
  const navigate = useNavigate();
  return (
    <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="base">
      <KpiCard label="Total products" value={kpis?.total} />
      <KpiCard
        label="Active & live"
        value={kpis?.live}
        detail="Active and on the Online Store"
      />
      <KpiCard
        label="Low / sold out"
        value={kpis?.lowStock}
        detail={
          kpis?.lowStock == null
            ? `Active products with a variant at ${lowStockDefault} or fewer`
            : `${kpis.soldOutVariants} variants sold out · ${kpis.lowVariants} low${kpis.lowStockDrafts ? ` · +${kpis.lowStockDrafts} drafts` : ""}${kpis.lowStockTruncated ? " · first 1,000 checked" : ""}`
        }
      >
        <s-stack direction="inline">
          <s-button variant="tertiary" icon="inventory" onClick={() => navigate("/app/restock")}>
            Open Restock
          </s-button>
        </s-stack>
      </KpiCard>
      <SyncHealthCard sync={sync} total={kpis?.total} />
    </s-grid>
  );
}

/* -------------------------------------------------------------------------- */
/*                              Filters + search                              */
/* -------------------------------------------------------------------------- */

function FilterBar({ filters, lowStockDefault }) {
  const navigate = useNavigate();
  const navigation = useNavigation();
  const searching = navigation.state === "loading" && navigation.location?.pathname === "/app";

  return (
    <s-stack direction="block" gap="base">
      <s-stack direction="inline" gap="small-200">
        {Object.entries(FILTERS).map(([key, { label }]) => {
          const selected = filters.filter === key;
          return (
            <s-clickable-chip
              key={key}
              color={selected ? "base" : "subdued"}
              accessibilityLabel={`Show ${label.toLowerCase()} products`}
              onClick={() => navigate(pageUrl({ query: filters.query, filter: key }))}
            >
              {selected && <s-icon slot="graphic" type="check" />}
              {key === "low_stock" ? `${label} (≤ ${lowStockDefault})` : label}
            </s-clickable-chip>
          );
        })}
      </s-stack>

      <Form method="get" key={`${filters.query}|${filters.filter}`}>
        {filters.filter !== "all" && <input type="hidden" name="filter" value={filters.filter} />}
        <s-grid gridTemplateColumns="1fr auto auto" gap="small-200" alignItems="end">
          <s-search-field
            label="Search by title"
            labelAccessibilityVisibility="exclusive"
            name="query"
            placeholder="Search products by title"
            value={filters.query}
          />
          <s-button type="submit" loading={searching}>
            Search
          </s-button>
          <s-button
            variant="tertiary"
            disabled={!filters.query && filters.filter === "all"}
            onClick={() => navigate("/app")}
          >
            Clear
          </s-button>
        </s-grid>
      </Form>
    </s-stack>
  );
}

/* -------------------------------------------------------------------------- */
/*                               Product table                                */
/* -------------------------------------------------------------------------- */

/** Draft ↔ Active pill. Archived products show a plain badge. */
function StatusToggle({ product }) {
  const fetcher = useFetcher();
  const toggle = () => fetcher.submit({ intent: "toggleStatus", id: product.id }, { method: "post" });
  // Every toggle can be undone from the toast (a misclick can hide a live product).
  useMutationToast(fetcher, (d) => ({
    message:
      d.status === "ACTIVE"
        ? `"${d.title}" is Active${d.published ? " and live" : ""}`
        : `"${d.title}" set to Draft${d.unpublished ? " and hidden from Online Store" : ""}`,
    action: "Undo",
    onAction: toggle,
  }));
  useErrorToast(fetcher, "Status not changed");

  if (product.status === "ARCHIVED") return <s-badge>Archived</s-badge>;

  // Optimistic: show the new status while saving.
  const pending = fetcher.state !== "idle";
  const status = pending ? (product.status === "ACTIVE" ? "DRAFT" : "ACTIVE") : product.status;
  const next = status === "ACTIVE" ? "Draft" : "Active";

  return (
    <s-clickable-chip
      color={status === "ACTIVE" ? "base" : "subdued"}
      disabled={pending}
      accessibilityLabel={`${STATUS_LABELS[status]}. Click to set to ${next}`}
      onClick={toggle}
    >
      <s-icon slot="graphic" type={status === "ACTIVE" ? "status-active" : "circle-dashed"} />
      {STATUS_LABELS[status]}
    </s-clickable-chip>
  );
}

/** -1 / +1 stock buttons for tracked products. */
function StockAdjuster({ product }) {
  const fetcher = useFetcher();
  const adjustBy = (delta) =>
    fetcher.submit({ intent: "adjustStock", id: product.id, delta: String(delta) }, { method: "post" });
  useMutationToast(fetcher, (d) => ({
    message: `Stock ${d.delta > 0 ? "+" : ""}${d.delta}: now ${d.quantity}`,
    action: "Undo",
    onAction: () => adjustBy(-d.delta),
  }));
  useErrorToast(fetcher, "Stock not changed");

  if (!product.tracked) return <s-text color="subdued">Not tracked</s-text>;

  const pendingDelta = fetcher.formData ? Number(fetcher.formData.get("delta")) : 0;
  const quantity = (product.inventoryQuantity ?? 0) + pendingDelta;
  const busy = fetcher.state !== "idle";
  const adjust = adjustBy;

  return (
    <s-stack direction="inline" gap="small-300" alignItems="center">
      <s-button
        variant="tertiary"
        icon="minus"
        accessibilityLabel={`Remove one from ${product.title} stock`}
        disabled={busy || quantity <= 0}
        onClick={() => adjust(-1)}
      />
      <s-text tone={quantity <= 0 ? "critical" : quantity <= product.threshold ? "caution" : "auto"}>
        {quantity}
      </s-text>
      <s-button
        variant="tertiary"
        icon="plus"
        accessibilityLabel={`Add one to ${product.title} stock`}
        disabled={busy}
        onClick={() => adjust(1)}
      />
    </s-stack>
  );
}

/** "$12.50", or "$28.00 – $34.00" for variants with different prices. */
function PriceCell({ product }) {
  const range =
    product.priceMin && product.priceMax && product.priceMin !== product.priceMax
      ? `${formatUsd(product.priceMin)} – ${formatUsd(product.priceMax)}`
      : formatUsd(product.priceMin ?? product.price);
  const compareAt = product.hasOnlyDefaultVariant ? product.compareAtPrice : null;
  return (
    <s-stack direction="block" gap="small-500">
      <s-text>{range}</s-text>
      {compareAt && (
        <s-text color="subdued">
          <s>{formatUsd(compareAt)}</s>
        </s-text>
      )}
    </s-stack>
  );
}

/** Multi-variant stock: total, health badges and a Manage button. */
function VariantStockSummary({ product, onManage }) {
  const { soldOutVariants: soldOut, lowStockVariants: low } = product;
  return (
    <s-stack direction="block" gap="small-300">
      <s-text>
        {product.tracksInventory ? `${product.totalInventory ?? 0} in stock` : "Not tracked"}
      </s-text>
      {(soldOut > 0 || low > 0) && (
        <s-stack direction="inline" gap="small-300">
          {soldOut > 0 && <s-badge tone="critical">{soldOut} sold out</s-badge>}
          {low > 0 && <s-badge tone="warning">{low} low</s-badge>}
        </s-stack>
      )}
      <s-stack direction="inline">
        <s-button variant="tertiary" icon="variant" onClick={onManage}>
          Manage {product.variantsCount} variants
        </s-button>
      </s-stack>
    </s-stack>
  );
}

function OnlineStoreCell({ product, canPublish }) {
  const fetcher = useFetcher();
  useMutationToast(fetcher, `"${product.title}" is live on Online Store`);
  const needsPublish =
    canPublish && product.status === "ACTIVE" && product.publishedToOnlineStore === false;
  if (!needsPublish) return <OnlineStoreBadge published={product.publishedToOnlineStore} />;
  return (
    <s-button
      variant="tertiary"
      icon="globe"
      loading={fetcher.state !== "idle"}
      onClick={() => fetcher.submit({ intent: "publish", id: product.id }, { method: "post" })}
    >
      Publish
    </s-button>
  );
}

/** "SKU X · Updated 10/12/2026", or "5 variants · Updated …" for multi-variant products. */
function productMeta(product, timezone) {
  const first = product.hasOnlyDefaultVariant
    ? product.sku
      ? `SKU ${product.sku}`
      : null
    : `${product.variantsCount} variants`;
  return [first, `Updated ${formatDate(product.updatedAt, timezone)}`].filter(Boolean).join(" · ");
}

function ProductRow({
  product,
  timezone,
  canPublish,
  selected,
  onSelect,
  onEdit,
  onManageVariants,
  onRequestDelete,
}) {
  const checkboxRef = useRef(null);
  useElementEvent(checkboxRef, "change", (event) => onSelect(product.id, event.currentTarget.checked));
  return (
    <s-table-row>
      <s-table-cell>
        <s-checkbox ref={checkboxRef} checked={selected} accessibilityLabel={`Select ${product.title}`} />
      </s-table-cell>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-thumbnail
            src={product.imageUrl ?? undefined}
            alt={product.imageAlt || product.title}
            size="small"
          />
          <s-stack direction="block" gap="small-500">
            <s-link onClick={() => onEdit(product)} accessibilityLabel={`Edit ${product.title}`}>
              {product.title}
            </s-link>
            <s-text color="subdued">{productMeta(product, timezone)}</s-text>
          </s-stack>
        </s-stack>
      </s-table-cell>
      <s-table-cell>
        <s-stack direction="block" gap="small-300">
          <StatusToggle product={product} />
          <OnlineStoreCell product={product} canPublish={canPublish} />
        </s-stack>
      </s-table-cell>
      <s-table-cell>
        <PriceCell product={product} />
      </s-table-cell>
      <s-table-cell>
        {product.hasOnlyDefaultVariant ? (
          <StockAdjuster product={product} />
        ) : (
          <VariantStockSummary product={product} onManage={() => onManageVariants(product)} />
        )}
      </s-table-cell>
      <s-table-cell>
        <s-stack direction="inline" gap="small-300">
          <s-button
            icon="edit"
            accessibilityLabel={`Edit ${product.title}`}
            onClick={() => onEdit(product)}
          />
          <s-button
            icon="delete"
            tone="critical"
            accessibilityLabel={`Delete ${product.title}`}
            commandFor="delete-product-modal"
            command="--show"
            onClick={() => onRequestDelete(product)}
          />
        </s-stack>
      </s-table-cell>
    </s-table-row>
  );
}

function ProductTable({
  products,
  pageInfo,
  filters,
  timezone,
  canPublish,
  selectedIds,
  onSelect,
  onSelectAll,
  onEdit,
  onManageVariants,
  onRequestDelete,
  onAdd,
}) {
  const selectAllRef = useRef(null);
  useElementEvent(selectAllRef, "change", (event) => onSelectAll(event.currentTarget.checked));
  const allSelected = products.length > 0 && products.every((p) => selectedIds.has(p.id));
  const someSelected = !allSelected && products.some((p) => selectedIds.has(p.id));
  const navigate = useNavigate();
  const navigation = useNavigation();
  const paging = navigation.state === "loading" && navigation.location?.pathname === "/app";

  const goToPage = (direction) => {
    if (pageInfo.page != null) {
      navigate(pageUrl({ ...filters, page: pageInfo.page + (direction === "next" ? 1 : -1) }));
    } else {
      navigate(
        pageUrl({
          ...filters,
          direction,
          cursor: direction === "next" ? pageInfo.endCursor : pageInfo.startCursor,
        }),
      );
    }
  };

  if (products.length === 0) {
    const filtered = filters.query || filters.filter !== "all";
    return (
      <s-box padding="large-200">
        <s-stack direction="block" gap="base" alignItems="center">
          <s-heading>{filtered ? "No products match" : "Add your first product"}</s-heading>
          <s-paragraph color="subdued">
            {filtered
              ? "Try another filter or search."
              : "Products you add here appear in Shopify and, when Active, on your Online Store."}
          </s-paragraph>
          {!filtered && (
            <s-button variant="primary" icon="plus" onClick={onAdd}>
              Add product
            </s-button>
          )}
        </s-stack>
      </s-box>
    );
  }

  return (
    <s-stack direction="block" gap="base">
      <s-table loading={paging}>
        <s-table-header-row>
          <s-table-header>
            <s-checkbox
              ref={selectAllRef}
              checked={allSelected}
              indeterminate={someSelected}
              accessibilityLabel="Select all products on this page"
            />
          </s-table-header>
          <s-table-header listSlot="primary">Product</s-table-header>
          <s-table-header listSlot="inline">Status</s-table-header>
          <s-table-header listSlot="labeled">Price</s-table-header>
          <s-table-header listSlot="labeled">Stock</s-table-header>
          <s-table-header>Actions</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {products.map((product) => (
            <ProductRow
              key={product.id}
              product={product}
              timezone={timezone}
              canPublish={canPublish}
              selected={selectedIds.has(product.id)}
              onSelect={onSelect}
              onEdit={onEdit}
              onManageVariants={onManageVariants}
              onRequestDelete={onRequestDelete}
            />
          ))}
        </s-table-body>
      </s-table>

      {(pageInfo.hasPreviousPage || pageInfo.hasNextPage) && (
        <s-stack direction="inline" gap="base" justifyContent="center">
          <s-button
            icon="chevron-left"
            accessibilityLabel="Previous page"
            disabled={!pageInfo.hasPreviousPage || paging}
            onClick={() => goToPage("prev")}
          />
          <s-button
            icon="chevron-right"
            accessibilityLabel="Next page"
            disabled={!pageInfo.hasNextPage || paging}
            onClick={() => goToPage("next")}
          />
        </s-stack>
      )}
    </s-stack>
  );
}

/** Banner offering to publish Active products on this page that aren't live. */
function UnpublishedBanner({ products }) {
  const fetcher = useFetcher();
  useMutationToast(fetcher, (d) =>
    `${d.publishedCount} product${d.publishedCount === 1 ? "" : "s"} published to Online Store`,
  );
  const pending = products.filter((p) => p.status === "ACTIVE" && p.publishedToOnlineStore === false);
  if (!pending.length) return null;

  const publishAll = () => {
    const form = new FormData();
    form.set("intent", "publishAll");
    pending.forEach((p) => form.append("id", p.id));
    fetcher.submit(form, { method: "post" });
  };

  return (
    <s-banner tone="warning" heading="Active products not on your Online Store">
      <s-paragraph>
        {pending.length === 1
          ? `"${pending[0].title}" is Active but customers can't see it.`
          : `${pending.length} Active products on this page aren't published, so customers can't see them.`}
      </s-paragraph>
      <s-button slot="secondary-actions" loading={fetcher.state !== "idle"} onClick={publishAll}>
        Publish {pending.length === 1 ? "it" : "all"}
      </s-button>
    </s-banner>
  );
}

/* -------------------------------------------------------------------------- */
/*                               Product editor                               */
/* -------------------------------------------------------------------------- */

const IMAGE_MODES = [
  { key: "url", label: "Image URL", icon: "link" },
  { key: "upload", label: "Upload file", icon: "upload" },
  { key: "generate", label: "Generate", icon: "wand" },
];

const isHttps = (value) => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * Three ways to set the image. Reports the chosen mode and, for "generate",
 * the generated File through `onChange({ mode, generatedFile })`.
 */
function ImagePicker({ product, error, formRef, onChange }) {
  const [mode, setMode] = useState("url");
  const [urlPreview, setUrlPreview] = useState(null);
  const [upload, setUpload] = useState(null); // { name, size, preview }
  const [generated, setGenerated] = useState(null); // { file, preview }
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState(null);
  const variantRef = useRef(0);
  const urlFieldRef = useRef(null);

  // Revoke object URLs when replaced/unmounted.
  useEffect(() => () => upload?.preview && URL.revokeObjectURL(upload.preview), [upload]);
  useEffect(() => () => generated?.preview && URL.revokeObjectURL(generated.preview), [generated]);

  useElementEvent(urlFieldRef, "input", (event) => {
    const value = event.currentTarget.value?.trim() ?? "";
    setUrlPreview(isHttps(value) ? value : null);
  });

  const choose = (next) => {
    setMode(next);
    onChange({ mode: next, generatedFile: generated?.file ?? null });
  };

  const onFile = (event) => {
    const file = event.target.files?.[0];
    setUpload(file ? { name: file.name, size: file.size, preview: URL.createObjectURL(file) } : null);
  };

  const generate = async () => {
    const values = new FormData(formRef.current);
    setGenerating(true);
    setGenerateError(null);
    try {
      const file = await generateProductImage({
        title: String(values.get("title") || product?.title || ""),
        productType: String(values.get("productType") || ""),
        vendor: String(values.get("vendor") || ""),
        variant: variantRef.current,
      });
      variantRef.current += 1;
      setGenerated({ file, preview: URL.createObjectURL(file) });
      onChange({ mode: "generate", generatedFile: file });
    } catch (e) {
      setGenerateError(e.message);
    } finally {
      setGenerating(false);
    }
  };

  const preview =
    mode === "url" ? urlPreview : mode === "upload" ? upload?.preview : generated?.preview;

  return (
    <s-stack direction="block" gap="base">
      <s-stack direction="inline" gap="base" alignItems="center">
        <s-thumbnail
          src={preview ?? product?.imageUrl ?? undefined}
          alt={preview ? "New image preview" : "Current image"}
          size="large"
        />
        <s-text color="subdued">
          {preview
            ? "New image preview. It becomes the featured image when you save."
            : product?.imageUrl
              ? "Current featured image. A new image is added as the featured one; the others stay (manage them under All images)."
              : "No image yet."}
        </s-text>
      </s-stack>

      {/* All three options always visible; the selected one is highlighted. */}
      <s-stack direction="inline" gap="small-200">
        {IMAGE_MODES.map((m) => (
          <s-button
            key={m.key}
            icon={mode === m.key ? "check" : m.icon}
            variant={mode === m.key ? "primary" : "secondary"}
            accessibilityLabel={`${m.label}${mode === m.key ? " (selected)" : ""}`}
            onClick={() => choose(m.key)}
          >
            {m.label}
          </s-button>
        ))}
      </s-stack>

      {/* All three stay mounted (hidden) so switching tabs keeps what was entered. */}
      <s-box display={mode === "url" ? "auto" : "none"}>
        <s-url-field
          ref={urlFieldRef}
          label="Image URL"
          name="imageUrl"
          placeholder="https://example.com/product.jpg"
          autocomplete="off"
          details="Public https:// link to a JPG, PNG, GIF or WEBP."
          error={mode === "url" ? errorFor(error, "imageUrl") : undefined}
        />
      </s-box>

      <s-box display={mode === "upload" ? "auto" : "none"}>
        <s-stack direction="block" gap="small-200">
          <s-text type="strong">Choose an image file</s-text>
          <input
            type="file"
            name="imageFile"
            accept="image/png,image/jpeg,image/gif,image/webp"
            onChange={onFile}
          />
          <s-text color="subdued">
            {upload
              ? `${upload.name} · ${(upload.size / 1024 / 1024).toFixed(2)} MB`
              : "JPG, PNG, GIF or WEBP, up to 20 MB. Uploaded straight to Shopify."}
          </s-text>
          {mode === "upload" && errorFor(error, "imageFile") && (
            <s-text tone="critical">{errorFor(error, "imageFile")}</s-text>
          )}
        </s-stack>
      </s-box>

      <s-box display={mode === "generate" ? "auto" : "none"}>
        <s-stack direction="block" gap="small-200">
          <s-paragraph color="subdued">
            Creates a clean product card from the title, product type and vendor
            above, and uploads it to Shopify as a real product image.
          </s-paragraph>
          <s-stack direction="inline" gap="small-200">
            <s-button icon="wand" loading={generating} onClick={generate}>
              {generated ? "Regenerate" : "Generate product image"}
            </s-button>
          </s-stack>
          {generateError && <s-text tone="critical">{generateError}</s-text>}
          {mode === "generate" && errorFor(error, "imageFile") && (
            <s-text tone="critical">{errorFor(error, "imageFile")}</s-text>
          )}
        </s-stack>
      </s-box>
    </s-stack>
  );
}

/**
 * Every image on the product, with Make featured and Remove. Talks to the
 * /app/product-media resource route; removal asks for a second click.
 */
function ProductGallery({ productId }) {
  const list = useFetcher();
  const act = useFetcher();
  const [confirmId, setConfirmId] = useState(null);
  const { load } = list;
  const url = `/app/product-media?id=${encodeURIComponent(productId)}`;

  useEffect(() => {
    load(url);
  }, [load, url]);

  // Reload after a change (reordering finishes in the background, so wait a moment).
  const done = act.state === "idle" ? act.data : null;
  useEffect(() => {
    if (!done?.ok) return undefined;
    setConfirmId(null);
    const timer = setTimeout(() => load(url), done.intent === "feature" ? 1200 : 0);
    return () => clearTimeout(timer);
  }, [done, load, url]);

  const images = list.data?.images ?? [];
  const busyId = act.state !== "idle" ? String(act.formData?.get("mediaId") || "") : null;
  const failed = done && !done.ok ? done.userErrors?.[0]?.message : null;
  const send = (intent, mediaId) =>
    act.submit({ intent, id: productId, mediaId }, { method: "post", action: "/app/product-media" });

  return (
    <s-stack direction="block" gap="small-200">
      <s-text type="strong">{`All images${list.data ? ` (${images.length})` : ""}`}</s-text>
      {failed && <s-banner tone="critical">{failed}</s-banner>}
      {list.data?.error && <s-text tone="critical">{list.data.error}</s-text>}
      {!list.data && <s-text color="subdued">Loading images…</s-text>}
      {list.data && images.length === 0 && !list.data.error && <s-text color="subdued">This product has no images.</s-text>}
      <s-stack direction="inline" gap="base">
        {images.map((img, index) => (
          <s-box key={img.id} padding="small-200" border="base" borderRadius="base" inlineSize="168px">
            <s-stack direction="block" gap="small-200" alignItems="center">
              <s-thumbnail src={img.url ?? undefined} alt={img.alt || `Image ${index + 1}`} size="large" />
              {index === 0 ? <s-badge tone="info">Featured</s-badge> : <s-text color="subdued">{`Image ${index + 1}`}</s-text>}
              {img.status !== "READY" && <s-text color="subdued">Processing…</s-text>}
              {confirmId === img.id ? (
                <s-stack direction="inline" gap="small-200">
                  <s-button tone="critical" variant="primary" loading={busyId === img.id} onClick={() => send("remove", img.id)}>
                    Remove
                  </s-button>
                  <s-button variant="tertiary" disabled={busyId === img.id} onClick={() => setConfirmId(null)}>
                    Cancel
                  </s-button>
                </s-stack>
              ) : (
                <s-stack direction="inline" gap="small-200">
                  {index > 0 && (
                    <s-button variant="tertiary" loading={busyId === img.id} disabled={Boolean(busyId)} onClick={() => send("feature", img.id)}>
                      Make featured
                    </s-button>
                  )}
                  <s-button
                    variant="tertiary"
                    tone="critical"
                    icon="delete"
                    accessibilityLabel={`Remove image ${index + 1}`}
                    disabled={Boolean(busyId)}
                    onClick={() => setConfirmId(img.id)}
                  />
                </s-stack>
              )}
            </s-stack>
          </s-box>
        ))}
      </s-stack>
    </s-stack>
  );
}

/** The form inside the editor modal. Remounted (via key) for every open. */
function ProductEditorForm({ product, session, fetcher, formRef, onManageVariants, draft, onDirty, onDiscardDraft }) {
  const multiVariant = Boolean(product && !product.hasOnlyDefaultVariant);
  const image = useRef({ mode: "url", generatedFile: null });
  const data = fetcher.data?.intent === "save" && fetcher.data.session === String(session)
    ? fetcher.data
    : null;
  const rawErrors = data && !data.ok ? data : null;

  // A field's error disappears as soon as the merchant edits that field.
  const [edited, setEdited] = useState(() => new Set());
  useEffect(() => setEdited(new Set()), [rawErrors]);
  const errors = rawErrors && {
    ...rawErrors,
    userErrors: rawErrors.userErrors.filter((e) => !edited.has(e.field?.at(-1))),
  };
  const fieldErrorsLeft = errors && errors.userErrors.some((e) => FORM_FIELDS.includes(e.field?.at(-1)));

  useEffect(() => {
    const form = formRef.current;
    if (!form) return undefined;
    const onEdit = (event) => {
      onDirty();
      const name = event.target?.getAttribute?.("name") ?? event.target?.name;
      if (name) setEdited((prev) => (prev.has(name) ? prev : new Set(prev).add(name)));
    };
    form.addEventListener("input", onEdit);
    form.addEventListener("change", onEdit);
    return () => {
      form.removeEventListener("input", onEdit);
      form.removeEventListener("change", onEdit);
    };
  }, [formRef, onDirty]);

  // This product's own alert level ("" = the store default).
  const { lowStockDefault } = useLoaderData();
  const customAlert =
    product?.threshold != null && product.threshold !== lowStockDefault ? String(product.threshold) : "";

  // Initial field values: a restored draft wins over the product's values.
  const value = (name, fallback) => (draft && name in draft ? draft[name] : fallback);
  const saving = fetcher.state !== "idle" && fetcher.formData?.get("session") === String(session);
  // Saving/error banners sit at the top: scroll them into view so the
  // merchant sees them even if they pressed Save while scrolled down.
  const statusRef = useRef(null);
  useEffect(() => {
    if (saving || rawErrors) statusRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [saving, rawErrors]);
  const uploadingImage = saving && fetcher.formData?.get("imageMode") !== "url"
    ? Boolean(fetcher.formData?.get("imageFile"))
    : saving && Boolean(fetcher.formData?.get("imageUrl"));
  const statusOptions = product ? ["ACTIVE", "DRAFT", "ARCHIVED"] : ["ACTIVE", "DRAFT"];

  const submit = (event) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const { mode, generatedFile } = image.current;
    formData.set("imageMode", mode);
    if (mode !== "url") formData.delete("imageUrl");
    if (mode === "generate") {
      formData.delete("imageFile");
      if (generatedFile) formData.set("imageFile", generatedFile);
    }
    if (mode === "url") formData.delete("imageFile");
    fetcher.submit(formData, { method: "post", encType: "multipart/form-data" });
  };

  return (
    <form ref={formRef} onSubmit={submit}>
      <input type="hidden" name="intent" value="save" />
      <input type="hidden" name="session" value={session} />
      <input type="hidden" name="id" value={product?.id ?? ""} />

      <s-stack direction="block" gap="base">
        <div ref={statusRef} />
        {draft && (
          <s-banner tone="info" heading="Your unsaved changes were restored">
            <s-button slot="secondary-actions" onClick={onDiscardDraft}>
              Discard changes
            </s-button>
          </s-banner>
        )}
        {saving && (
          <s-banner tone="info" heading={uploadingImage ? "Saving and uploading the image…" : "Saving…"}>
            {uploadingImage && "Shopify processes new images before they appear; this can take up to 15 seconds."}
          </s-banner>
        )}
        <ErrorBanner
          heading={product ? "Product couldn't be saved" : "Product couldn't be created"}
          errors={generalErrors(errors, FORM_FIELDS)}
        />
        {fieldErrorsLeft && <s-banner tone="critical" heading="Fix the highlighted fields" />}

        <s-grid gridTemplateColumns="2fr 1fr" gap="base" alignItems="start">
          <s-text-field
            label="Title"
            name="title"
            value={value("title", product?.title ?? "")}
            placeholder="Short sleeve t-shirt"
            autocomplete="off"
            required
            error={errorFor(errors, "title")}
          />
          <StatusSelect
            label="Status"
            value={value("status", product?.status ?? "DRAFT")}
            options={statusOptions}
            error={errorFor(errors, "status")}
            details="Active = live on Online Store. Draft = hidden."
          />
        </s-grid>

        <DescriptionField
          key={`${session}-${product?.id ?? "new"}`}
          initialHtml={value("descriptionHtml", product?.descriptionHtml ?? "")}
          error={errorFor(errors, "descriptionHtml")}
        />

        <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
          <s-text-field
            label="Product type"
            name="productType"
            value={value("productType", product?.productType ?? "")}
            placeholder="T-shirts"
            autocomplete="off"
          />
          <s-text-field
            label="Vendor"
            name="vendor"
            value={value("vendor", product?.vendor ?? "")}
            placeholder="Your brand"
            autocomplete="off"
          />
        </s-grid>

        {multiVariant ? (
          <s-banner tone="info" heading={`This product has ${product.variantsCount} variants`}>
            <s-paragraph>
              Price, compare-at price, SKU and stock are set per variant, so they
              aren&apos;t edited here. Saving this form never changes them.
            </s-paragraph>
            <s-button slot="secondary-actions" icon="variant" onClick={() => onManageVariants(product)}>
              Manage variants
            </s-button>
          </s-banner>
        ) : (
          <>
        <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
          <s-money-field
            label="Price ($)"
            name="price"
            value={value("price", product?.price ?? "")}
            min={0}
            error={errorFor(errors, "price")}
          />
          <s-money-field
            label="Compare-at price ($)"
            name="compareAtPrice"
            value={value("compareAtPrice", product?.compareAtPrice ?? "")}
            min={0}
            details="Optional. Shown struck through."
            error={errorFor(errors, "compareAtPrice")}
          />
        </s-grid>

        <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
          <s-text-field
            label="SKU"
            name="sku"
            value={value("sku", product?.sku ?? "")}
            placeholder="TEE-001"
            autocomplete="off"
          />
          <s-number-field
            label="Available quantity"
            name="inventoryQuantity"
            value={value("inventoryQuantity", product?.tracked ? String(product.inventoryQuantity ?? "") : "")}
            min={0}
            step={1}
            inputMode="numeric"
            placeholder={product && !product.tracked ? "Not tracked" : ""}
            details="At your primary location. Entering a number turns on tracking."
            error={errorFor(errors, "inventoryQuantity")}
          />
        </s-grid>
          </>
        )}

        <input type="hidden" name="previousAlert" value={customAlert} />
        <s-number-field
          label="Low-stock alert at or below"
          name="lowStockAlert"
          value={value("lowStockAlert", customAlert)}
          placeholder={`Store default (${lowStockDefault})`}
          min={0}
          step={1}
          inputMode="numeric"
          details={`Used by the Low / sold out filter, Restock and Slack alerts${multiVariant ? " for every variant" : ""}. Leave empty for the store default.`}
          error={errorFor(errors, "lowStockAlert")}
        />

        <s-divider />
        <s-heading>Search engine listing</s-heading>
        <s-paragraph color="subdued">
          How the product appears in Google. Leave empty to use the title and description.
        </s-paragraph>
        <s-text-field
          label="Page title"
          name="seoTitle"
          value={value("seoTitle", product?.seoTitle ?? "")}
          maxLength={70}
          autocomplete="off"
          details="Up to 70 characters."
          error={errorFor(errors, "seoTitle")}
        />
        <s-text-area
          label="Meta description"
          name="seoDescription"
          value={value("seoDescription", product?.seoDescription ?? "")}
          rows={2}
          maxLength={320}
          details="Up to 320 characters. Shown under the title in search results."
          error={errorFor(errors, "seoDescription")}
        />

        <s-divider />
        <s-heading>Product image</s-heading>
        <ImagePicker
          product={product}
          error={errors}
          formRef={formRef}
          onChange={(value) => {
            image.current = value;
          }}
        />
        {product?.id && <ProductGallery productId={product.id} />}
      </s-stack>
    </form>
  );
}

/**
 * The modal. `editor` is { product (null = create), session } or null.
 * Closing it in any way (Cancel, ✕, Escape, after save) calls onClosed, so
 * the next open starts clean.
 */
function ProductEditorModal({ editor, fetcher, onClosed, onManageVariants, onDiscardDraft }) {
  const modalRef = useRef(null);
  const formRef = useRef(null);
  const dirty = useRef(false);
  const saving = fetcher.state !== "idle";
  const markDirty = useStableCallback(() => {
    dirty.current = true;
  });
  useEffect(() => {
    dirty.current = Boolean(editor?.draft);
  }, [editor]);
  // Hand the typed values to the page when it closes with unsaved changes.
  useElementEvent(modalRef, "afterhide", () => {
    const values =
      dirty.current && formRef.current
        ? Object.fromEntries(
            [...new FormData(formRef.current).entries()].filter(([, v]) => typeof v === "string"),
          )
        : null;
    dirty.current = false;
    onClosed(values);
  });

  const product = editor?.product ?? null;
  return (
    <s-modal
      ref={modalRef}
      id={EDITOR_ID}
      size="large"
      heading={product ? `Edit ${product.title}` : "Add product"}
    >
      {editor && (
        <ProductEditorForm
          key={editor.session}
          product={product}
          session={editor.session}
          fetcher={fetcher}
          formRef={formRef}
          onManageVariants={onManageVariants}
          draft={editor.draft}
          onDirty={markDirty}
          onDiscardDraft={onDiscardDraft}
        />
      )}
      <s-button
        slot="primary-action"
        variant="primary"
        loading={saving}
        onClick={() => formRef.current?.requestSubmit()}
      >
        {product ? "Save" : "Add product"}
      </s-button>
      <s-button slot="secondary-actions" disabled={saving} commandFor={EDITOR_ID} command="--hide">
        Cancel
      </s-button>
    </s-modal>
  );
}

/* -------------------------------------------------------------------------- */
/*                               Variant editor                               */
/* -------------------------------------------------------------------------- */

function VariantHealthBadge({ variant, threshold }) {
  if (!variant.tracked) return <s-badge>Not tracked</s-badge>;
  if ((variant.inventoryQuantity ?? 0) <= 0) return <s-badge tone="critical">Sold out</s-badge>;
  if (variant.inventoryQuantity <= threshold) return <s-badge tone="warning">Low</s-badge>;
  return null;
}

/** "Apply to all variants" row: fills every variant's field; nothing is saved until Save. */
function ApplyToAll({ formRef }) {
  const [values, setValues] = useState({ price: "", compareAtPrice: "", quantity: "" });
  const priceRef = useRef(null);
  const compareRef = useRef(null);
  const qtyRef = useRef(null);
  const track = (key) => (event) => setValues((v) => ({ ...v, [key]: event.currentTarget.value ?? "" }));
  useElementEvent(priceRef, "input", track("price"));
  useElementEvent(compareRef, "input", track("compareAtPrice"));
  useElementEvent(qtyRef, "input", track("quantity"));

  const apply = (key) => {
    const value = values[key];
    formRef.current?.querySelectorAll(`[name^="${key}:"]`).forEach((field) => {
      field.value = value;
    });
  };
  return (
    <s-box padding="base" background="subdued" borderRadius="base">
      <s-stack direction="block" gap="small-200">
        <s-text type="strong">Apply to all variants</s-text>
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(160px, 1fr))" gap="small-200" alignItems="end">
          <s-stack direction="block" gap="small-200">
            <s-money-field ref={priceRef} label="Price ($)" min={0} />
            <s-button disabled={!values.price} onClick={() => apply("price")}>Apply price</s-button>
          </s-stack>
          <s-stack direction="block" gap="small-200">
            <s-money-field ref={compareRef} label="Compare-at ($)" min={0} />
            <s-button disabled={!values.compareAtPrice} onClick={() => apply("compareAtPrice")}>
              Apply compare-at
            </s-button>
          </s-stack>
          <s-stack direction="block" gap="small-200">
            <s-number-field ref={qtyRef} label="Available" min={0} step={1} inputMode="numeric" />
            <s-button disabled={values.quantity === ""} onClick={() => apply("quantity")}>Apply stock</s-button>
          </s-stack>
        </s-grid>
        <s-text color="subdued">Fills the fields below. Review, then press Save variants.</s-text>
      </s-stack>
    </s-box>
  );
}

/**
 * Edit every variant's price, compare-at, SKU and stock on one screen.
 * Variants load fresh from Shopify each time it opens (/api/variants).
 * `target` is { product, session } or null.
 */
function VariantEditorModal({ target, fetcher, onClosed }) {
  const modalRef = useRef(null);
  const formRef = useRef(null);
  const variantsLoader = useFetcher();
  useElementEvent(modalRef, "afterhide", onClosed);

  const productId = target?.product.id;
  const session = target?.session;
  const { load } = variantsLoader;
  useEffect(() => {
    if (productId) load(`/api/variants?id=${encodeURIComponent(productId)}`);
  }, [productId, session, load]);

  const loaded = variantsLoader.data?.product?.id === productId ? variantsLoader.data : null;
  const loadError = variantsLoader.data && !variantsLoader.data.ok ? variantsLoader.data.error : null;
  const saving = fetcher.state !== "idle";
  const result =
    fetcher.data?.intent === "saveVariants" && fetcher.data.session === String(session)
      ? fetcher.data
      : null;
  const errors = result && !result.ok ? result : null;
  const fieldErrors = (errors?.userErrors ?? []).filter((e) => e.field?.[0]?.includes(":"));
  const otherErrors = (errors?.userErrors ?? []).filter((e) => !e.field?.[0]?.includes(":"));

  const submit = (event) => {
    event.preventDefault();
    fetcher.submit(new FormData(event.currentTarget), { method: "post" });
  };

  return (
    <s-modal
      ref={modalRef}
      id={VARIANTS_ID}
      size="large"
      heading={target ? `Variants: ${target.product.title}` : "Variants"}
    >
      {target && !loaded && !loadError && (
        <s-stack direction="inline" justifyContent="center">
          <s-spinner accessibilityLabel="Loading variants" />
        </s-stack>
      )}
      {loadError && (
        <s-banner tone="critical" heading="Couldn't load variants">
          {loadError}
        </s-banner>
      )}
      {loaded && (
        <form ref={formRef} onSubmit={submit} key={`${session}`}>
          <input type="hidden" name="intent" value="saveVariants" />
          <input type="hidden" name="id" value={productId} />
          <input type="hidden" name="session" value={session} />
          <s-stack direction="block" gap="base">
            <ErrorBanner heading="Variants couldn't be saved" errors={otherErrors} />
            {fieldErrors.length > 0 && (
              <s-banner tone="critical" heading="Fix the highlighted fields" />
            )}
            <s-paragraph color="subdued">
              Stock is the available quantity at your primary location. Only
              changed values are sent to Shopify.
              {loaded.product.truncated && " Showing the first 100 variants."}
            </s-paragraph>
            {loaded.product.variants.length > 1 && <ApplyToAll formRef={formRef} />}
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Variant and SKU</s-table-header>
                <s-table-header>Price ($)</s-table-header>
                <s-table-header>Compare-at ($)</s-table-header>
                <s-table-header>Available</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {loaded.product.variants.map((v) => (
                  <s-table-row key={v.id}>
                    <s-table-cell>
                      <s-stack direction="block" gap="small-300">
                        <s-stack direction="inline" gap="small-200" alignItems="center">
                          <s-text type="strong">{v.title}</s-text>
                          <VariantHealthBadge variant={v} threshold={target.product.threshold ?? 5} />
                        </s-stack>
                        <s-text-field
                          label={`SKU for ${v.title}`}
                          labelAccessibilityVisibility="exclusive"
                          name={`sku:${v.id}`}
                          value={v.sku}
                          placeholder="SKU"
                          autocomplete="off"
                        />
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>
                      <s-money-field
                        label={`Price for ${v.title}`}
                        labelAccessibilityVisibility="exclusive"
                        name={`price:${v.id}`}
                        value={v.price ?? ""}
                        min={0}
                        error={errorFor(errors, `price:${v.id}`)}
                      />
                    </s-table-cell>
                    <s-table-cell>
                      <s-money-field
                        label={`Compare-at price for ${v.title}`}
                        labelAccessibilityVisibility="exclusive"
                        name={`compareAtPrice:${v.id}`}
                        value={v.compareAtPrice ?? ""}
                        min={0}
                        error={errorFor(errors, `compareAtPrice:${v.id}`)}
                      />
                    </s-table-cell>
                    <s-table-cell>
                      <s-number-field
                        label={`Available quantity for ${v.title}`}
                        labelAccessibilityVisibility="exclusive"
                        name={`quantity:${v.id}`}
                        value={v.tracked ? String(v.inventoryQuantity ?? 0) : ""}
                        placeholder={v.tracked ? "" : "Not tracked"}
                        min={0}
                        step={1}
                        inputMode="numeric"
                        error={errorFor(errors, `quantity:${v.id}`)}
                      />
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-stack>
        </form>
      )}
      <s-button
        slot="primary-action"
        variant="primary"
        loading={saving}
        disabled={!loaded}
        onClick={() => formRef.current?.requestSubmit()}
      >
        Save variants
      </s-button>
      <s-button slot="secondary-actions" disabled={saving} commandFor={VARIANTS_ID} command="--hide">
        Cancel
      </s-button>
    </s-modal>
  );
}

/* -------------------------------------------------------------------------- */
/*                                Bulk actions                                */
/* -------------------------------------------------------------------------- */

function bulkToast(d) {
  const count = `${d.changed} product${d.changed === 1 ? "" : "s"}`;
  const failed = d.failed?.length ? ` (${d.failed.length} failed)` : "";
  if (d.intent === "bulkPrice") return `Prices updated for ${count}${failed}`;
  if (d.intent === "bulkStock") return `Stock set for ${count}${failed}`;
  if (d.intent === "restoreStatuses") return `Status restored for ${count}`;
  return null; // bulkStatus: toast with Undo is shown by the page
}

/** Bar shown above the table while products are selected. */
function BulkBar({ count, busy, onStatus, onClear }) {
  if (!count) return null;
  return (
    <s-box padding="small-200 base" background="subdued">
      <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
        <s-text type="strong">{`${count} selected`}</s-text>
        <s-stack direction="inline" gap="small-200">
          <s-button icon="status-active" disabled={busy} onClick={() => onStatus("ACTIVE")}>
            Set Active
          </s-button>
          <s-button icon="circle-dashed" disabled={busy} onClick={() => onStatus("DRAFT")}>
            Set Draft
          </s-button>
          <s-button icon="cash-dollar" disabled={busy} commandFor={BULK_PRICE_ID} command="--show">
            Change prices
          </s-button>
          <s-button icon="inventory" disabled={busy} commandFor={BULK_STOCK_ID} command="--show">
            Set stock
          </s-button>
          <s-button variant="tertiary" disabled={busy} onClick={onClear}>
            Clear
          </s-button>
        </s-stack>
      </s-stack>
    </s-box>
  );
}

/** Shared shape of the two bulk dialogs. */
function BulkModal({ id, heading, count, fetcher, intent, ids, children, submitLabel }) {
  const formRef = useRef(null);
  const busy = fetcher.state !== "idle" && fetcher.formData?.get("intent") === intent;
  const errors = fetcher.data?.intent === intent && !fetcher.data.ok ? fetcher.data : null;
  const submit = (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    ids.forEach((productId) => data.append("id", productId));
    fetcher.submit(data, { method: "post" });
  };
  return (
    <s-modal id={id} heading={heading}>
      <form ref={formRef} onSubmit={submit}>
        <input type="hidden" name="intent" value={intent} />
        <s-stack direction="block" gap="base">
          <s-paragraph color="subdued">{`Applies to the ${count} selected product${count === 1 ? "" : "s"} and all their variants.`}</s-paragraph>
          {errors && !errors.userErrors.some((e) => e.field) && (
            <ErrorBanner heading="Nothing was changed" errors={errors.userErrors} />
          )}
          {children(errors)}
        </s-stack>
      </form>
      <s-button slot="primary-action" variant="primary" loading={busy} onClick={() => formRef.current?.requestSubmit()}>
        {submitLabel}
      </s-button>
      <s-button slot="secondary-actions" commandFor={id} command="--hide">
        Cancel
      </s-button>
    </s-modal>
  );
}

function BulkPriceModal({ count, fetcher, ids }) {
  return (
    <BulkModal
      id={BULK_PRICE_ID}
      heading="Change prices"
      count={count}
      fetcher={fetcher}
      intent="bulkPrice"
      ids={ids}
      submitLabel="Update prices"
    >
      {(errors) => (
        <>
          <s-number-field
            label="Change by (%)"
            name="percent"
            placeholder="-20"
            step={1}
            min={-90}
            max={500}
            details="Use a minus sign to lower prices: -20 is 20% off, 10 is a 10% increase. Rounded to the cent."
            error={errorFor(errors, "percent")}
          />
          <s-choice-list label="Compare-at price" name="sale">
            <s-choice value="markdown" selected>
              Show as a sale (keep the old price as compare-at when lowering)
            </s-choice>
            <s-choice value="keep">Leave compare-at prices as they are</s-choice>
            <s-choice value="end">End a sale (remove compare-at prices)</s-choice>
          </s-choice-list>
        </>
      )}
    </BulkModal>
  );
}

function BulkStockModal({ count, fetcher, ids }) {
  return (
    <BulkModal
      id={BULK_STOCK_ID}
      heading="Set stock"
      count={count}
      fetcher={fetcher}
      intent="bulkStock"
      ids={ids}
      submitLabel="Set stock"
    >
      {(errors) => (
        <s-number-field
          label="Available quantity for every variant"
          name="quantity"
          min={0}
          step={1}
          inputMode="numeric"
          details="At your primary location. Turns on tracking where it's off."
          error={errorFor(errors, "quantity")}
        />
      )}
    </BulkModal>
  );
}

/* -------------------------------------------------------------------------- */
/*                                    Page                                    */
/* -------------------------------------------------------------------------- */

export default function Products() {
  const {
    products,
    pageInfo,
    filters,
    timezone,
    onlineStoreAvailable,
    kpis,
    sync,
    loadError,
    listTruncated,
    lowStockDefault,
    editProduct,
  } = useLoaderData();
  const shopify = useAppBridge();
  const navigate = useNavigate();

  // Editor: { product, session, draft } while open. `session` makes every open a fresh form.
  const [editor, setEditor] = useState(null);
  const sessionCounter = useRef(0);
  // Unsaved values per product ("new" for Add product), kept when the editor
  // is closed without saving, and restored the next time it opens.
  const drafts = useRef(new Map());
  const savedSession = useRef(null);
  const draftKey = (product) => product?.id ?? "new";
  const draftToast = useRef(null);
  const openEditor = (product) => {
    if (draftToast.current) {
      shopify.toast.hide(draftToast.current);
      draftToast.current = null;
    }
    sessionCounter.current += 1;
    setEditor({ product, session: sessionCounter.current, draft: drafts.current.get(draftKey(product)) ?? null });
  };
  useEffect(() => {
    if (editor) shopify.modal.show(EDITOR_ID);
  }, [editor, shopify]);
  const closeEditor = useStableCallback((values) => {
    const current = editor;
    setEditor(null);
    if (!current) return;
    const key = draftKey(current.product);
    if (savedSession.current === current.session) {
      drafts.current.delete(key);
    } else if (values) {
      drafts.current.set(key, values);
      draftToast.current = shopify.toast.show("Unsaved changes kept", {
        action: "Reopen",
        duration: 8000,
        onAction: () => openEditor(current.product),
      });
    }
  });
  const discardDraft = () => {
    if (!editor) return;
    drafts.current.delete(draftKey(editor.product));
    sessionCounter.current += 1;
    setEditor({ ...editor, session: sessionCounter.current, draft: null });
  };

  // Opened from Product health (?edit=…): open that product's editor once.
  const openedFromLink = useRef(null);
  useEffect(() => {
    if (!editProduct || openedFromLink.current === editProduct.id) return;
    openedFromLink.current = editProduct.id;
    openEditor(editProduct);
    navigate(pageUrl(filters), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editProduct]);

  // Opened from Overview's "Add a product" (?new=1): open an empty editor once.
  const [searchParams] = useSearchParams();
  const wantsNew = searchParams.get("new") === "1";
  useEffect(() => {
    if (!wantsNew) return;
    openEditor(null);
    navigate(pageUrl(filters), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsNew]);

  const { download, busy: exporting } = useReportDownload();

  // Bulk selection (this page only; cleared when the list changes).
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const productKey = products.map((p) => p.id).join(",");
  useEffect(() => setSelectedIds(new Set()), [productKey]);
  const onSelect = (id, checked) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const onSelectAll = (checked) => setSelectedIds(checked ? new Set(products.map((p) => p.id)) : new Set());

  const bulkFetcher = useFetcher();
  const runBulk = (intent, values, ids = [...selectedIds]) => {
    const data = new FormData();
    data.set("intent", intent);
    Object.entries(values).forEach(([k, v]) => data.set(k, v));
    ids.forEach((id) => data.append("id", id));
    bulkFetcher.submit(data, { method: "post" });
  };
  useMutationToast(
    bulkFetcher,
    (d) =>
      d.intent === "bulkStatus"
        ? {
            message: `${d.changed} product${d.changed === 1 ? "" : "s"} set to ${d.status === "ACTIVE" ? "Active" : "Draft"}${d.failed?.length ? ` (${d.failed.length} failed)` : ""}`,
            action: d.previous?.length ? "Undo" : undefined,
            onAction: () => runBulk("restoreStatuses", {}, d.previous),
          }
        : bulkToast(d),
    (d) => {
      setSelectedIds(new Set());
      shopify.modal.hide(BULK_PRICE_ID);
      shopify.modal.hide(BULK_STOCK_ID);
      setBulkFailures(d.failed?.length ? d.failed : null);
    },
  );
  useErrorToast(bulkFetcher, "Nothing was changed");
  const [bulkFailures, setBulkFailures] = useState(null);

  // Variant editor: { product, session } while open.
  const [variantTarget, setVariantTarget] = useState(null);
  const openVariants = (product) => {
    if (editor) shopify.modal.hide(EDITOR_ID);
    sessionCounter.current += 1;
    setVariantTarget({ product, session: sessionCounter.current });
  };
  useEffect(() => {
    if (variantTarget) shopify.modal.show(VARIANTS_ID);
  }, [variantTarget, shopify]);
  const closeVariants = useStableCallback(() => setVariantTarget(null));

  const saveFetcher = useFetcher();
  const [saveWarnings, setSaveWarnings] = useState(null);
  useMutationToast(saveFetcher, saveToast, (data) => {
    savedSession.current = Number(data.session);
    setSaveWarnings(data.warnings?.length ? { title: data.title, warnings: data.warnings } : null);
    shopify.modal.hide(EDITOR_ID);
  });

  const variantFetcher = useFetcher();
  useMutationToast(
    variantFetcher,
    (d) =>
      d.changedVariants
        ? `${d.changedVariants} variant${d.changedVariants === 1 ? "" : "s"} of "${d.title}" saved`
        : "No changes to save",
    (data) => {
      setSaveWarnings(data.warnings?.length ? { title: data.title, warnings: data.warnings } : null);
      shopify.modal.hide(VARIANTS_ID);
    },
  );

  const [productToDelete, setProductToDelete] = useState(null);
  const deleteFetcher = useFetcher();
  const deleteData = deleteFetcher.data?.intent === "delete" ? deleteFetcher.data : null;
  useMutationToast(deleteFetcher, "Product deleted");

  return (
    <s-page heading="Dashboard" inlineSize="large">
      <s-button slot="primary-action" variant="primary" icon="plus" onClick={() => openEditor(null)}>
        Add product
      </s-button>
      <s-button slot="secondary-actions" onClick={() => navigate("/app/import")}>
        Import
      </s-button>
      <s-button
        slot="secondary-actions"
        onClick={() => download("products")}
        loading={exporting === "products" || undefined}
      >
        Export
      </s-button>

      <s-stack direction="block" gap="base">
        <KpiRow kpis={kpis} sync={sync} lowStockDefault={lowStockDefault} />

        {loadError && (
          <s-banner tone="critical" heading="Couldn't load products">
            {loadError}
          </s-banner>
        )}
        {!loadError && !onlineStoreAvailable && (
          <s-banner tone="warning" heading="Online Store sales channel not installed">
            Products can&apos;t go live until you add the Online Store channel in
            Shopify admin → Settings → Apps and sales channels.
          </s-banner>
        )}
        {saveWarnings && (
          <WarningBanner
            heading={`"${saveWarnings.title}" was saved, but some steps didn't finish`}
            warnings={saveWarnings.warnings}
          />
        )}
        {bulkFailures && (
          <ErrorBanner heading="Some products weren't changed" errors={bulkFailures} />
        )}
        {deleteData && !deleteData.ok && (
          <ErrorBanner heading="Product couldn't be deleted" errors={deleteData.userErrors} />
        )}
        {onlineStoreAvailable && <UnpublishedBanner products={products} />}
        {listTruncated && (
          <s-banner tone="info">
            Your store has more than 1,000 low-stock variants; this list shows
            products from the first 1,000.
          </s-banner>
        )}

        <s-section padding="none">
          <s-box padding="base">
            <FilterBar filters={filters} lowStockDefault={lowStockDefault} />
          </s-box>
          <BulkBar
            count={selectedIds.size}
            busy={bulkFetcher.state !== "idle"}
            onStatus={(status) => runBulk("bulkStatus", { status })}
            onClear={() => setSelectedIds(new Set())}
          />
          <ProductTable
            products={products}
            pageInfo={pageInfo}
            filters={filters}
            timezone={timezone}
            canPublish={onlineStoreAvailable}
            selectedIds={selectedIds}
            onSelect={onSelect}
            onSelectAll={onSelectAll}
            onEdit={openEditor}
            onManageVariants={openVariants}
            onAdd={() => openEditor(null)}
            onRequestDelete={setProductToDelete}
          />
        </s-section>
      </s-stack>

      <ProductEditorModal
        editor={editor}
        fetcher={saveFetcher}
        onClosed={closeEditor}
        onManageVariants={openVariants}
        onDiscardDraft={discardDraft}
      />
      <BulkPriceModal count={selectedIds.size} fetcher={bulkFetcher} ids={[...selectedIds]} />
      <BulkStockModal count={selectedIds.size} fetcher={bulkFetcher} ids={[...selectedIds]} />
      <VariantEditorModal target={variantTarget} fetcher={variantFetcher} onClosed={closeVariants} />
      <DeleteProductModal product={productToDelete} fetcher={deleteFetcher} />
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
