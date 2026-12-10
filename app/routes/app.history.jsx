/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Change history: every price, stock, status and content change to a
 * product, whether made in this app, in Shopify admin / another app
 * (webhooks) or found by a sync. Kept for 180 days.
 */
import { useLoaderData, useNavigate } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { getHistory } from "../db.mongo.server";
import { errorMessage, getStoreContext } from "../shopify-catalog.server";
import { formatDateTime, formatUsd } from "../components/catalog-ui";

const LIMIT = 50;
const SOURCES = {
  app: { label: "This app", tone: "info" },
  // Shopify reports every change, including ones this app made if its report
  // arrives first, so this can't name the editor.
  webhook: { label: "Reported by Shopify", tone: "neutral" },
  sync: { label: "Found by sync", tone: "warning" },
};
const FIELD_LABELS = {
  created: "Product created",
  deleted: "Product deleted",
  title: "Title",
  status: "Status",
  price: "Price",
  compareAtPrice: "Compare-at price",
  inventoryQty: "Stock (total)",
  sku: "SKU",
  publishedToOnlineStore: "Online Store",
  imageUrl: "Image",
  description: "Description",
  productType: "Product type",
  vendor: "Vendor",
};

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  const productId = /^gid:\/\/shopify\/Product\/\d+$/.test(params.get("product") || "")
    ? params.get("product")
    : null;
  const source = params.get("source") in SOURCES ? params.get("source") : null;
  const beforeParam = params.get("before");
  const before = beforeParam && !Number.isNaN(Date.parse(beforeParam)) ? new Date(beforeParam) : null;
  try {
    const [rows, context] = await Promise.all([
      getHistory(session.shop, { productId, source, before, limit: LIMIT + 1 }),
      getStoreContext(admin, session.shop),
    ]);
    return {
      rows: rows.slice(0, LIMIT).map((r) => ({
        id: String(r._id),
        productId: r.productId,
        title: r.title,
        field: r.field,
        from: r.from ?? null,
        to: r.to ?? null,
        source: r.source,
        at: r.at.toISOString(),
      })),
      hasMore: rows.length > LIMIT,
      productId,
      source,
      timezone: context.timezone,
      loadError: null,
    };
  } catch (error) {
    return { rows: [], productId, source, timezone: "UTC", loadError: errorMessage(error) };
  }
};

function formatValue(field, value) {
  if (value === null || value === undefined) return "—";
  if (field === "price" || field === "compareAtPrice") return formatUsd(value);
  if (field === "publishedToOnlineStore") return value ? "Published" : "Not published";
  if (field === "status") return String(value).charAt(0) + String(value).slice(1).toLowerCase();
  return String(value);
}

function ChangeText({ row }) {
  if (row.field === "created" || row.field === "deleted") {
    return <s-text type="strong">{FIELD_LABELS[row.field]}</s-text>;
  }
  if (row.field === "description" || row.field === "imageUrl") {
    return <s-text>{`${FIELD_LABELS[row.field]} ${row.to ?? "updated"}`}</s-text>;
  }
  const up = row.field === "inventoryQty" && Number(row.to) > Number(row.from);
  return (
    <s-stack direction="inline" gap="small-200" alignItems="center">
      <s-text color="subdued">{FIELD_LABELS[row.field] ?? row.field}</s-text>
      <s-text>{formatValue(row.field, row.from)}</s-text>
      <s-icon type="arrow-right" />
      <s-text type="strong" tone={row.field === "inventoryQty" ? (up ? "success" : "caution") : "auto"}>
        {formatValue(row.field, row.to)}
      </s-text>
    </s-stack>
  );
}

export default function History() {
  const { rows, hasMore, productId, source, timezone, loadError } = useLoaderData();
  const navigate = useNavigate();
  const go = (params) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
    navigate(search ? `/app/history?${search}` : "/app/history");
  };
  const productTitle = productId ? rows.find((r) => r.productId === productId)?.title : null;

  return (
    <s-page heading="Change history" inlineSize="large">
      <s-stack direction="block" gap="base">
        {loadError && (
          <s-banner tone="critical" heading="Couldn't load history">
            {loadError}
          </s-banner>
        )}

        <s-section padding="none">
          <s-box padding="base">
            <s-stack direction="block" gap="small-200">
              <s-paragraph color="subdued">
                Price, stock, status and content changes from anywhere, kept for 180 days.
                &quot;Reported by Shopify&quot; covers edits in Shopify admin and other apps (and
                sometimes this app&apos;s own saves, when Shopify reports them first).
              </s-paragraph>
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-text color="subdued">Source</s-text>
                <s-clickable-chip color={source ? "subdued" : "base"} onClick={() => go({ product: productId })}>
                  {!source && <s-icon slot="graphic" type="check" />}
                  Anyone
                </s-clickable-chip>
                {Object.entries(SOURCES).map(([key, s]) => (
                  <s-clickable-chip
                    key={key}
                    color={source === key ? "base" : "subdued"}
                    onClick={() => go({ product: productId, source: key })}
                  >
                    {source === key && <s-icon slot="graphic" type="check" />}
                    {s.label}
                  </s-clickable-chip>
                ))}
              </s-stack>
              {productId && (
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text>{`Showing only ${productTitle ? `"${productTitle}"` : "one product"}.`}</s-text>
                  <s-button variant="tertiary" onClick={() => go({ source })}>
                    Show all products
                  </s-button>
                </s-stack>
              )}
            </s-stack>
          </s-box>

          {rows.length === 0 ? (
            <s-box padding="large-200">
              <s-stack direction="block" gap="small-200" alignItems="center">
                <s-heading>No changes recorded yet</s-heading>
                <s-paragraph color="subdued">
                  Price, stock, status and content changes appear here as they happen,
                  from this app and from Shopify admin.
                </s-paragraph>
              </s-stack>
            </s-box>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="secondary">When</s-table-header>
                <s-table-header listSlot="primary">Product</s-table-header>
                <s-table-header listSlot="labeled">Change</s-table-header>
                <s-table-header listSlot="inline">By</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {rows.map((row) => (
                  <s-table-row key={row.id}>
                    <s-table-cell>{formatDateTime(row.at, timezone)}</s-table-cell>
                    <s-table-cell>
                      <s-link onClick={() => go({ product: row.productId, source })}>{row.title || "Untitled"}</s-link>
                    </s-table-cell>
                    <s-table-cell>
                      <ChangeText row={row} />
                    </s-table-cell>
                    <s-table-cell>
                      <s-badge tone={SOURCES[row.source]?.tone ?? "neutral"}>
                        {SOURCES[row.source]?.label ?? row.source}
                      </s-badge>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>

        {hasMore && (
          <s-stack direction="inline" justifyContent="center">
            <s-button onClick={() => go({ product: productId, source, before: rows.at(-1).at })}>
              Show older changes
            </s-button>
          </s-stack>
        )}
      </s-stack>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
