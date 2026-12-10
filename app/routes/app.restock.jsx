/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Restock: every low / sold-out variant, how fast it sells, how many days
 * are left and how many to reorder. Stock can be received right here, alert
 * levels set per product, the list exported as CSV or sent to Slack.
 *
 * Forecasts need the optional read_orders scope, requested in-app with
 * App Bridge (shopify.scopes.request) the first time the merchant asks.
 */
import { useEffect, useRef, useState } from "react";
import { Form, useFetcher, useLoaderData, useNavigate, useNavigation, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  buildRestockReport,
  canReadOrders,
  clearSalesCache,
  sendRestockDigest,
} from "../insights.server";
import { clampThreshold, errorMessage, getProduct, setVariantStock } from "../shopify-catalog.server";
import { setProductThreshold, upsertProductSnapshot } from "../db.mongo.server";
import { errorFor, useErrorToast, useMutationToast } from "../components/catalog-ui";

const RESTOCK_ID = "restock-modal";

export const loader = async ({ request }) => {
  const { admin, session, scopes } = await authenticate.admin(request);
  const query = (new URL(request.url).searchParams.get("query") || "").trim();
  const ordersGranted = await canReadOrders(scopes);
  try {
    const report = await buildRestockReport(admin, session.shop, {
      canReadOrders: ordersGranted,
      query,
    });
    return {
      ...report,
      settings: {
        lowStockDefault: report.settings.lowStockDefault,
        coverDays: report.settings.coverDays,
        salesWindowDays: report.settings.salesWindowDays,
        slackConfigured: Boolean(report.settings.slackWebhookUrl),
      },
      ordersGranted,
      query,
      loadError: null,
    };
  } catch (error) {
    return { rows: [], summary: null, sales: null, settings: null, ordersGranted, query, loadError: errorMessage(error) };
  }
};

export const action = async ({ request }) => {
  const { admin, session, scopes } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  const fail = (message, field = null) => ({ ok: false, intent, userErrors: [{ field: field && [field], message }] });

  try {
    if (intent === "restock") {
      const productId = String(form.get("productId") || "");
      const inventoryItemId = String(form.get("inventoryItemId") || "");
      const quantityText = String(form.get("quantity") ?? "").trim();
      const thresholdText = String(form.get("threshold") ?? "").trim();
      const previousThreshold = String(form.get("previousThreshold") ?? "");

      if (!/^gid:\/\/shopify\/InventoryItem\/\d+$/.test(inventoryItemId)) return fail("Invalid variant.");
      if (!/^\d+$/.test(quantityText)) return fail("Enter a whole number of 0 or more.", "quantity");
      if (thresholdText && !/^\d+$/.test(thresholdText)) return fail("Enter a whole number.", "threshold");

      const result = await setVariantStock(admin, shop, {
        inventoryItemId,
        quantity: Number(quantityText),
      });
      if (result.userErrors) return { ok: false, intent, userErrors: result.userErrors };

      if (thresholdText !== previousThreshold && /^gid:\/\/shopify\/Product\/\d+$/.test(productId)) {
        await setProductThreshold(shop, productId, thresholdText === "" ? null : clampThreshold(thresholdText));
      }
      try {
        const product = await getProduct(admin, shop, productId);
        if (product) await upsertProductSnapshot(shop, product);
      } catch (error) {
        console.warn(`[sync] ${shop}: couldn't mirror ${productId}: ${errorMessage(error)}`);
      }
      return { ok: true, intent, quantity: result.quantity, userErrors: [] };
    }

    if (intent === "slack") {
      const result = await sendRestockDigest(admin, shop, {
        canReadOrders: await canReadOrders(scopes),
        force: true,
      });
      return result.sent ? { ok: true, intent, userErrors: [] } : fail(result.reason);
    }

    if (intent === "refreshSales") {
      clearSalesCache(shop);
      return { ok: true, intent, userErrors: [] };
    }

    return fail(`Unknown action "${intent}".`);
  } catch (error) {
    return fail(errorMessage(error));
  }
};

/* -------------------------------------------------------------------------- */
/*                                     UI                                     */
/* -------------------------------------------------------------------------- */

function Stat({ label, value, detail, tone }) {
  return (
    <s-section>
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>
          {tone ? <s-text tone={tone}>{value ?? "—"}</s-text> : (value ?? "—")}
        </s-heading>
        {detail && <s-text color="subdued">{detail}</s-text>}
      </s-stack>
    </s-section>
  );
}

function ForecastCard({ sales, ordersGranted, settings }) {
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const refresh = useFetcher();
  const [asking, setAsking] = useState(false);

  const grant = async () => {
    setAsking(true);
    try {
      const response = await shopify.scopes.request(["read_orders"]);
      if (response.result === "granted-all") {
        shopify.toast.show("Order access granted — forecasts are on");
        refresh.submit({ intent: "refreshSales" }, { method: "post" });
        revalidator.revalidate();
      } else {
        shopify.toast.show("Forecasts stay off. You can turn them on any time.");
      }
    } catch (error) {
      shopify.toast.show(`Couldn't request access: ${error.message}`, { isError: true });
    } finally {
      setAsking(false);
    }
  };

  if (!ordersGranted) {
    return (
      <s-section>
        <s-stack direction="block" gap="small-200">
          <s-text color="subdued">Sales forecasts</s-text>
          <s-text>See days of stock left and how many to reorder, based on recent sales.</s-text>
          <s-stack direction="inline">
            <s-button icon="chart-vertical" loading={asking} onClick={grant}>
              Turn on forecasts
            </s-button>
          </s-stack>
          <s-text color="subdued">Asks for read-only access to orders.</s-text>
        </s-stack>
      </s-section>
    );
  }
  return (
    <Stat
      label="Sales forecasts"
      value={sales?.error ? "Unavailable" : `${sales?.orders ?? 0} orders`}
      tone={sales?.error ? "critical" : undefined}
      detail={
        sales?.error
          ? sales.error
          : `Last ${settings.salesWindowDays} days${sales?.truncated ? " (latest 500 orders)" : ""} · reorder covers ${settings.coverDays} days`
      }
    />
  );
}

function AvailableBadge({ row }) {
  if (row.available <= 0) return <s-badge tone="critical">Sold out</s-badge>;
  return <s-badge tone="warning">{`${row.available} left`}</s-badge>;
}

function RestockRow({ row, ordersGranted, onRestock }) {
  return (
    <s-table-row>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-thumbnail src={row.imageUrl ?? undefined} alt={row.productTitle} size="small" />
          <s-stack direction="block" gap="small-500">
            <s-text type="strong">{row.productTitle}</s-text>
            {row.title && <s-text>{row.title}</s-text>}
            <s-text color="subdued">
              {[row.sku && `SKU ${row.sku}`, row.productStatus !== "ACTIVE" && "Draft"]
                .filter(Boolean)
                .join(" · ") || "No SKU"}
            </s-text>
          </s-stack>
        </s-stack>
      </s-table-cell>
      <s-table-cell>
        <AvailableBadge row={row} />
      </s-table-cell>
      <s-table-cell>{`≤ ${row.threshold}`}</s-table-cell>
      {ordersGranted && (
        <s-table-cell>
          <s-stack direction="block" gap="small-500">
            <s-text>{row.sold ?? "—"}</s-text>
            {row.perDay !== null && <s-text color="subdued">{`${row.perDay}/day`}</s-text>}
          </s-stack>
        </s-table-cell>
      )}
      {ordersGranted && (
        <s-table-cell>
          {row.available <= 0 ? (
            <s-text tone="critical">Out now</s-text>
          ) : row.daysLeft === null ? (
            <s-text color="subdued">No recent sales</s-text>
          ) : (
            <s-text tone={row.daysLeft <= 7 ? "critical" : "auto"}>{`${row.daysLeft} days`}</s-text>
          )}
        </s-table-cell>
      )}
      <s-table-cell>
        <s-text type="strong">{row.reorder}</s-text>
      </s-table-cell>
      <s-table-cell>
        <s-button
          icon="inventory"
          commandFor={RESTOCK_ID}
          command="--show"
          onClick={() => onRestock(row)}
        >
          Restock
        </s-button>
      </s-table-cell>
    </s-table-row>
  );
}

/** Modal: receive stock for one variant and/or change the product's alert level. */
function RestockModal({ row, fetcher, defaultThreshold, thresholdIsCustom }) {
  const formRef = useRef(null);
  const saving = fetcher.state !== "idle";
  const errors = fetcher.data?.intent === "restock" && !fetcher.data.ok ? fetcher.data : null;
  const name = row ? (row.title ? `${row.productTitle} — ${row.title}` : row.productTitle) : "";

  const submit = (event) => {
    event.preventDefault();
    fetcher.submit(new FormData(event.currentTarget), { method: "post" });
  };

  return (
    <s-modal id={RESTOCK_ID} heading={row ? `Restock ${name}` : "Restock"}>
      {row && (
        <form ref={formRef} onSubmit={submit} key={row.id}>
          <input type="hidden" name="intent" value="restock" />
          <input type="hidden" name="productId" value={row.productId} />
          <input type="hidden" name="inventoryItemId" value={row.inventoryItemId} />
          <input
            type="hidden"
            name="previousThreshold"
            value={thresholdIsCustom ? String(row.threshold) : ""}
          />
          <s-stack direction="block" gap="base">
            {errors && !errorFor(errors, "quantity") && !errorFor(errors, "threshold") && (
              <s-banner tone="critical">{errors.userErrors[0]?.message}</s-banner>
            )}
            <s-paragraph>
              {`${Math.max(0, row.available)} available now. Suggested order: ${row.reorder}.`}
            </s-paragraph>
            <s-number-field
              label="New available quantity"
              name="quantity"
              value={String(Math.max(0, row.available) + row.reorder)}
              min={0}
              step={1}
              inputMode="numeric"
              details="Sets the quantity at your primary location (counted as stock received)."
              error={errorFor(errors, "quantity")}
            />
            <s-number-field
              label="Alert me at or below"
              name="threshold"
              value={thresholdIsCustom ? String(row.threshold) : ""}
              placeholder={`Store default (${defaultThreshold})`}
              min={0}
              step={1}
              inputMode="numeric"
              details="Applies to every variant of this product. Leave empty to use the store default."
              error={errorFor(errors, "threshold")}
            />
          </s-stack>
        </form>
      )}
      <s-button
        slot="primary-action"
        variant="primary"
        loading={saving}
        onClick={() => formRef.current?.requestSubmit()}
      >
        Save
      </s-button>
      <s-button slot="secondary-actions" commandFor={RESTOCK_ID} command="--hide">
        Cancel
      </s-button>
    </s-modal>
  );
}

/** Download the restock list as CSV (App Bridge adds the session token to fetch). */
function useCsvExport() {
  const shopify = useAppBridge();
  const [busy, setBusy] = useState(false);
  const exportCsv = async () => {
    setBusy(true);
    try {
      const response = await fetch("/api/restock-csv");
      if (!response.ok) throw new Error(`Export failed (${response.status})`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `restock-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      shopify.toast.show("Restock list downloaded");
    } catch (error) {
      shopify.toast.show(error.message, { isError: true });
    } finally {
      setBusy(false);
    }
  };
  return { exportCsv, busy };
}

export default function Restock() {
  const { rows, summary, sales, settings, ordersGranted, query, loadError } = useLoaderData();
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const [selected, setSelected] = useState(null);
  const restockFetcher = useFetcher();
  const slackFetcher = useFetcher();
  const { exportCsv, busy } = useCsvExport();

  useMutationToast(restockFetcher, (d) => `Stock set to ${d.quantity}`, () => {
    shopify.modal.hide(RESTOCK_ID);
  });
  useMutationToast(slackFetcher, "Restock report sent to Slack");
  useErrorToast(slackFetcher, "Couldn't send to Slack");

  // Thresholds the merchant set explicitly differ from the default (or the row says so).
  const isCustom = (row) => settings && row.threshold !== settings.lowStockDefault;

  useEffect(() => {
    if (restockFetcher.state === "idle" && restockFetcher.data?.ok) setSelected(null);
  }, [restockFetcher.state, restockFetcher.data]);

  const loading = navigation.state === "loading" && navigation.location?.pathname === "/app/restock";

  return (
    <s-page heading="Restock" inlineSize="large">
      <s-button slot="primary-action" variant="primary" icon="export" loading={busy} disabled={!rows.length} onClick={exportCsv}>
        Export CSV
      </s-button>
      {settings?.slackConfigured ? (
        <s-button
          slot="secondary-actions"
          icon="send"
          loading={slackFetcher.state !== "idle"}
          onClick={() => slackFetcher.submit({ intent: "slack" }, { method: "post" })}
        >
          Send to Slack
        </s-button>
      ) : (
        <s-button slot="secondary-actions" icon="settings" onClick={() => navigate("/app/settings")}>
          Set up Slack alerts
        </s-button>
      )}

      <s-stack direction="block" gap="base">
        {loadError && (
          <s-banner tone="critical" heading="Couldn't build the restock list">
            {loadError}
          </s-banner>
        )}

        {summary && (
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="base">
            <Stat
              label="Sold out"
              value={summary.soldOut}
              tone={summary.soldOut ? "critical" : undefined}
              detail="Variants customers can't buy"
            />
            <Stat
              label="Running low"
              value={summary.low}
              detail={`At or below the alert level (store default ${settings.lowStockDefault})`}
            />
            <ForecastCard sales={sales} ordersGranted={ordersGranted} settings={settings} />
          </s-grid>
        )}

        {summary?.draftProducts > 0 && (
          <s-banner tone="info">
            {`${summary.draftProducts} draft product${summary.draftProducts === 1 ? " is" : "s are"} also low. Customers can't see drafts, so they're listed last.`}
          </s-banner>
        )}
        {summary?.truncated && (
          <s-banner tone="info">More than 1,000 variants are low; this list shows the first 1,000.</s-banner>
        )}

        <s-section padding="none">
          <s-box padding="base">
            <Form method="get" key={query}>
              <s-grid gridTemplateColumns="1fr auto auto" gap="small-200" alignItems="end">
                <s-search-field
                  label="Search by product title"
                  labelAccessibilityVisibility="exclusive"
                  name="query"
                  placeholder="Search products by title"
                  value={query}
                />
                <s-button type="submit" loading={loading}>
                  Search
                </s-button>
                <s-button variant="tertiary" disabled={!query} onClick={() => navigate("/app/restock")}>
                  Clear
                </s-button>
              </s-grid>
            </Form>
          </s-box>

          {rows.length === 0 && !loadError ? (
            <s-box padding="large-200">
              <s-stack direction="block" gap="small-200" alignItems="center">
                <s-icon type="check-circle" tone="success" />
                <s-heading>{query ? "No low-stock products match" : "Everything is well stocked"}</s-heading>
                <s-paragraph color="subdued">
                  Variants appear here when their available quantity drops to their alert level.
                </s-paragraph>
              </s-stack>
            </s-box>
          ) : (
            <s-table loading={loading}>
              <s-table-header-row>
                <s-table-header listSlot="primary">Product</s-table-header>
                <s-table-header listSlot="inline">Stock</s-table-header>
                <s-table-header listSlot="labeled">Alert at</s-table-header>
                {ordersGranted && (
                  <s-table-header listSlot="labeled" format="numeric">
                    {`Sold (${settings?.salesWindowDays ?? 30}d)`}
                  </s-table-header>
                )}
                {ordersGranted && <s-table-header listSlot="labeled">Days left</s-table-header>}
                <s-table-header listSlot="labeled" format="numeric">
                  Reorder
                </s-table-header>
                <s-table-header>Action</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {rows.map((row) => (
                  <RestockRow key={row.id} row={row} ordersGranted={ordersGranted} onRestock={setSelected} />
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>
      </s-stack>

      <RestockModal
        row={selected}
        fetcher={restockFetcher}
        defaultThreshold={settings?.lowStockDefault ?? 5}
        thresholdIsCustom={selected ? isCustom(selected) : false}
      />
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
