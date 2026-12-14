/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Overview: the app's home. One screen that answers "what needs my attention
 * today?" using data the other pages already collect: stock (Restock),
 * catalog health (Product health), MongoDB sync and the change history.
 * Each source loads independently, so one failing never blanks the page.
 */
import { useLoaderData, useNavigate } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { buildRestockReport, canReadOrders, scanCatalogHealth } from "../insights.server";
import { getHistory, getSettings } from "../db.mongo.server";
import { getSyncHealth } from "../sync.server";
import { errorMessage, getStoreContext } from "../shopify-catalog.server";
import { formatDateTime } from "../components/catalog-ui";
import { ChangeText, SOURCES } from "../components/change-text";
import { REPORT_LABELS, useReportDownload } from "../components/csv-download";

const RECENT = 8;

const settled = (result) =>
  result.status === "fulfilled"
    ? { ok: true, value: result.value }
    : { ok: false, error: errorMessage(result.reason) };

export const loader = async ({ request }) => {
  const { admin, session, scopes } = await authenticate.admin(request);
  const shop = session.shop;
  // Only the restock report needs the scope check, so everything else starts
  // at once instead of waiting for it.
  const granted = canReadOrders(scopes);

  const [restock, health, sync, history, settings, context] = await Promise.allSettled([
    granted.then((canRead) => buildRestockReport(admin, shop, { canReadOrders: canRead })),
    scanCatalogHealth(admin, shop),
    getSyncHealth(admin, shop),
    getHistory(shop, { limit: RECENT }),
    getSettings(shop),
    getStoreContext(admin, shop),
  ]).then((results) => results.map(settled));
  const ordersGranted = await granted;

  return {
    shopName: shop.replace(/\.myshopify\.com$/, ""),
    timezone: context.ok ? context.value.timezone : "UTC",
    ordersGranted,
    restock: restock.ok
      ? {
          ok: true,
          summary: restock.value.summary,
          backInStock: restock.value.backInStock.length,
          backInStockShoppers: restock.value.backInStock.reduce((sum, v) => sum + v.waiting, 0),
          lowStockDefault: restock.value.settings.lowStockDefault,
          salesNeedsApproval: Boolean(restock.value.sales?.needsApproval),
        }
      : { ok: false, error: restock.error },
    health: health.ok
      ? {
          ok: true,
          checked: health.value.checked,
          healthy: health.value.healthy,
          counts: health.value.counts,
          truncated: health.value.truncated,
        }
      : { ok: false, error: health.error },
    sync: sync.ok ? sync.value : { available: false, error: sync.error },
    history: history.ok
      ? {
          ok: true,
          rows: history.value.map((r) => ({
            id: String(r._id),
            productId: r.productId,
            title: r.title,
            field: r.field,
            from: r.from ?? null,
            to: r.to ?? null,
            source: r.source,
            at: r.at.toISOString(),
          })),
        }
      : { ok: false, error: history.error, rows: [] },
    lowStockDefault: settings.ok ? settings.value.lowStockDefault : null,
  };
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Ordered to-do list built from every data source: most urgent first. */
function buildTasks({ restock, health, sync, ordersGranted }) {
  const tasks = [];
  const c = health.ok ? health.counts : {};
  const s = restock.ok ? restock.summary : {};

  if (c.not_live) {
    tasks.push({
      tone: "critical",
      title: `${plural(c.not_live, "Active product")} not on the Online Store`,
      detail: "Customers can't see or buy them.",
      action: "Publish",
      href: "/app/health?issue=not_live",
    });
  }
  if (s.soldOut) {
    tasks.push({
      tone: "critical",
      title: `${plural(s.soldOut, "variant")} sold out`,
      detail: s.waiting ? `${plural(s.waiting, "shopper")} asked to be told when sizes return.` : "Lost sales until restocked.",
      action: "Restock",
      href: "/app/restock",
    });
  }
  if (restock.ok && restock.backInStock) {
    tasks.push({
      tone: "caution",
      title: `${plural(restock.backInStock, "variant")} back in stock with shoppers waiting`,
      detail: `${plural(restock.backInStockShoppers, "shopper")} to tell.`,
      action: "View waitlists",
      href: "/app/restock",
    });
  }
  if (c.no_image || c.zero_price) {
    const parts = [c.no_image && plural(c.no_image, "product") + " without an image", c.zero_price && plural(c.zero_price, "product") + " priced $0.00"].filter(Boolean);
    tasks.push({
      tone: "critical",
      title: parts.join(" · "),
      detail: "These look broken on the storefront.",
      action: "Fix",
      href: `/app/health?issue=${c.no_image ? "no_image" : "zero_price"}`,
    });
  }
  if (s.low) {
    tasks.push({
      tone: "caution",
      title: `${plural(s.low, "variant")} running low`,
      detail: `At or below the alert level (store default ${restock.lowStockDefault}).`,
      action: "Review stock",
      href: "/app/restock",
    });
  }
  if (sync.available === false || sync.lastError) {
    tasks.push({
      tone: "critical",
      title: "MongoDB sync needs attention",
      detail: sync.lastError || sync.error || "The database is unreachable.",
      action: "Open products",
      href: "/app",
    });
  }
  if (c.no_description || c.no_sku) {
    const parts = [c.no_description && plural(c.no_description, "description") + " missing", c.no_sku && plural(c.no_sku, "SKU") + " missing"].filter(Boolean);
    tasks.push({
      tone: "warning",
      title: parts.join(" · "),
      detail: "Fill these in for better search results and easier stock counts.",
      action: "Review",
      href: `/app/health?issue=${c.no_description ? "no_description" : "no_sku"}`,
    });
  }
  if (!ordersGranted) {
    tasks.push({
      tone: "info",
      title: "Turn on sales forecasts",
      detail: "Days of stock left and suggested reorder amounts, from your sales speed.",
      action: "Turn on",
      href: "/app/restock",
    });
  } else if (restock.ok && restock.salesNeedsApproval) {
    tasks.push({
      tone: "info",
      title: "Finish turning on sales forecasts",
      detail: "Enable protected customer data (orders) for this app in the Dev Dashboard. One setting, no review.",
      action: "How to",
      href: "/app/restock",
    });
  }
  return tasks;
}

const TASK_BADGE = {
  critical: { tone: "critical", label: "Urgent" },
  caution: { tone: "caution", label: "Soon" },
  warning: { tone: "warning", label: "Improve" },
  info: { tone: "info", label: "Tip" },
};

function Metric({ label, value, tone, detail, href, linkLabel }) {
  const navigate = useNavigate();
  return (
    <s-section>
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{tone ? <s-text tone={tone}>{value}</s-text> : value}</s-heading>
        {detail && <s-text color="subdued">{detail}</s-text>}
        {href && (
          <s-box>
            <s-button variant="tertiary" onClick={() => navigate(href)}>
              {linkLabel}
            </s-button>
          </s-box>
        )}
      </s-stack>
    </s-section>
  );
}

function Unavailable({ label, error }) {
  return (
    <s-section>
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>—</s-heading>
        <s-text tone="critical">{`Couldn't load: ${error}`}</s-text>
      </s-stack>
    </s-section>
  );
}

function syncDetail(sync, timezone) {
  if (sync.syncing) return "Syncing now…";
  if (!sync.lastSyncedAt) return "First sync starting";
  return `Last checked ${formatDateTime(sync.lastSyncedAt, timezone)}`;
}

export default function Overview() {
  const data = useLoaderData();
  const { restock, health, sync, history, timezone, shopName } = data;
  const navigate = useNavigate();
  const tasks = buildTasks(data);
  const score = health.ok && health.checked ? Math.round((health.healthy / health.checked) * 100) : null;
  const atRisk = restock.ok ? restock.summary.soldOut + restock.summary.low : null;

  return (
    <s-page heading="Overview" inlineSize="large">
      <s-button slot="primary-action" variant="primary" onClick={() => navigate("/app")}>
        Manage products
      </s-button>
      <s-button slot="secondary-actions" onClick={() => navigate("/app/restock")}>
        Restock
      </s-button>

      <s-stack direction="block" gap="base">
        <s-text color="subdued">{`What needs attention in ${shopName} today, from live Shopify data.`}</s-text>

        <s-query-container>
        <s-grid
          gridTemplateColumns="@container (inline-size > 640px) 1fr 1fr 1fr 1fr, 1fr 1fr"
          gap="base"
        >
          {health.ok ? (
            <Metric
              label="Catalog health"
              value={score === null ? "—" : `${score}%`}
              tone={score === null ? undefined : score >= 90 ? "success" : score >= 70 ? "caution" : "critical"}
              detail={`${health.healthy} of ${plural(health.checked, "product")} have no problems`}
              href="/app/health"
              linkLabel="See checklist"
            />
          ) : (
            <Unavailable label="Catalog health" error={health.error} />
          )}
          {restock.ok ? (
            <Metric
              label="Stock at risk"
              value={atRisk}
              tone={restock.summary.soldOut ? "critical" : atRisk ? "caution" : "success"}
              detail={`${restock.summary.soldOut} sold out · ${restock.summary.low} running low`}
              href="/app/restock"
              linkLabel="Open restock list"
            />
          ) : (
            <Unavailable label="Stock at risk" error={restock.error} />
          )}
          {restock.ok ? (
            <Metric
              label="Shoppers waiting"
              value={restock.summary.waiting}
              tone={restock.summary.waiting ? "caution" : undefined}
              detail={'Asked to be told when a sold-out size returns'}
              href="/app/restock"
              linkLabel="See who's waiting"
            />
          ) : (
            <Unavailable label="Shoppers waiting" error={restock.error} />
          )}
          {sync.available ? (
            <Metric
              label="MongoDB sync"
              value={sync.lastError ? "Error" : plural(sync.count, "product")}
              tone={sync.lastError ? "critical" : "success"}
              detail={sync.lastError ? sync.lastError : syncDetail(sync, timezone)}
              href="/app"
              linkLabel="Sync now"
            />
          ) : (
            <Unavailable label="MongoDB sync" error={sync.error || "database unreachable"} />
          )}
        </s-grid>
        </s-query-container>

        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size > 680px) 2fr 1fr, 1fr"
            gap="base"
            alignItems="start"
          >
            <s-stack direction="block" gap="base">
            <s-section heading="Needs attention">
              {tasks.length === 0 ? (
                <s-banner tone="success" heading="All clear">
                  Every product is live and healthy, nothing is sold out, and no shoppers are waiting.
                </s-banner>
              ) : (
                <s-stack direction="block" gap="small-300">
                  {tasks.map((task, i) => (
                    <s-stack key={task.title} direction="block" gap="small-300">
                      {i > 0 && <s-divider />}
                      <s-grid gridTemplateColumns="auto 1fr auto" gap="base" alignItems="center">
                        <s-badge tone={TASK_BADGE[task.tone].tone}>{TASK_BADGE[task.tone].label}</s-badge>
                        <s-stack direction="block" gap="small-100">
                          <s-text type="strong">{task.title}</s-text>
                          <s-text color="subdued">{task.detail}</s-text>
                        </s-stack>
                        <s-button onClick={() => navigate(task.href)}>{task.action}</s-button>
                      </s-grid>
                    </s-stack>
                  ))}
                </s-stack>
              )}
            </s-section>
            </s-stack>
            <SidePanels data={data} />
          </s-grid>
        </s-query-container>

        <s-section heading="Recent changes">
          {!history.ok ? (
            <s-banner tone="critical">{`Couldn't load the change history: ${history.error}`}</s-banner>
          ) : history.rows.length === 0 ? (
            <s-paragraph color="subdued">
              No changes yet. Price, stock, status and content changes appear here as they happen, from this app or anywhere else in Shopify.
            </s-paragraph>
          ) : (
            <s-stack direction="block" gap="small-300">
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Product</s-table-header>
                  <s-table-header>Change</s-table-header>
                  <s-table-header>Source</s-table-header>
                  <s-table-header>When</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {history.rows.map((row) => (
                    <s-table-row key={row.id}>
                      <s-table-cell>
                        <s-link href={`/app/history?product=${encodeURIComponent(row.productId)}`}>{row.title}</s-link>
                      </s-table-cell>
                      <s-table-cell>
                        <ChangeText row={row} />
                      </s-table-cell>
                      <s-table-cell>
                        <s-badge tone={SOURCES[row.source]?.tone ?? "neutral"}>{SOURCES[row.source]?.label ?? row.source}</s-badge>
                      </s-table-cell>
                      <s-table-cell>{formatDateTime(row.at, timezone)}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
              <s-box>
                <s-button variant="tertiary" onClick={() => navigate("/app/history")}>
                  View full history
                </s-button>
              </s-box>
            </s-stack>
          )}
        </s-section>
      </s-stack>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);

/** Right column: report downloads and setup status (navigation lives in the app sidebar). */
function SidePanels({ data }) {
  const navigate = useNavigate();
  const { download, busy } = useReportDownload();
  const { sync, restock, ordersGranted, lowStockDefault } = data;
  const setup = [
    {
      label: "MongoDB sync",
      on: Boolean(sync.available && !sync.lastError),
      value: sync.available ? (sync.lastError ? "Error" : "Connected") : "Offline",
    },
    {
      label: "Sales forecasts",
      on: Boolean(ordersGranted && !restock.salesNeedsApproval),
      value: !ordersGranted ? "Off" : restock.salesNeedsApproval ? "Needs approval" : "On",
    },
    { label: "Low-stock alert at", on: true, value: lowStockDefault === null ? "—" : `${lowStockDefault} units` },
  ];

  return (
    <s-stack direction="block" gap="base">
      <s-section heading="Download reports">
        <s-stack direction="block" gap="base">
          <s-text color="subdued">CSV files for Excel or Google Sheets.</s-text>
          <s-stack direction="block" gap="small-200">
            {["products", "restock", "health", "history"].map((report) => (
              <s-button
                key={report}
                variant="tertiary"
                icon="export"
                onClick={() => download(report)}
                disabled={Boolean(busy) || undefined}
                loading={busy === report || undefined}
              >
                {REPORT_LABELS[report]}
              </s-button>
            ))}
          </s-stack>
        </s-stack>
      </s-section>

      <s-section heading="Setup">
        <s-stack direction="block" gap="small-300">
          {setup.map((item, i) => (
            <s-stack key={item.label} direction="block" gap="small-300">
              {i > 0 && <s-divider />}
              <s-stack direction="inline" gap="small-300" justifyContent="space-between" alignItems="center">
                <s-text>{item.label}</s-text>
                <s-badge tone={item.on ? "success" : "warning"}>{item.value}</s-badge>
              </s-stack>
            </s-stack>
          ))}
          <s-box paddingBlockStart="small-200">
            <s-button variant="tertiary" onClick={() => navigate("/app/settings")}>
              Open settings
            </s-button>
          </s-box>
        </s-stack>
      </s-section>
    </s-stack>
  );
}
