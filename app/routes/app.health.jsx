/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Product health: a checklist of what's missing on each product (image,
 * description, SKU, search engine description, …) with one-click fixes.
 */
import { useFetcher, useLoaderData, useNavigate, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { scanCatalogHealth } from "../insights.server";
import { HEALTH_CHECKS } from "../components/health-checks";
import { errorMessage, getProduct, publishProduct } from "../shopify-catalog.server";
import { upsertProductSnapshot } from "../db.mongo.server";
import { StatusBadge, useErrorToast, useMutationToast } from "../components/catalog-ui";
import { useReportDownload } from "../components/csv-download";

const PAGE_SIZE = 25;
const SEVERITY_WEIGHT = { critical: 10, warning: 3, info: 0 };
const problems = (product) =>
  product.issues.reduce((sum, issue) => sum + SEVERITY_WEIGHT[HEALTH_CHECKS[issue].severity], 0);

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  const issue = params.get("issue") in HEALTH_CHECKS ? params.get("issue") : null;
  const page = Math.max(1, Number.parseInt(params.get("page") || "1", 10) || 1);
  try {
    const health = await scanCatalogHealth(admin, session.shop);
    const matching = health.products
      .filter((p) => (issue ? p.issues.includes(issue) : p.issues.length > 0))
      // Real problems before suggestions-only, Active (customer-visible) first,
      // then the most serious problems.
      .sort(
        (a, b) =>
          (problems(b) > 0) - (problems(a) > 0) ||
          (b.status === "ACTIVE") - (a.status === "ACTIVE") ||
          problems(b) - problems(a) ||
          b.issues.length - a.issues.length ||
          a.title.localeCompare(b.title),
      );
    return {
      products: matching.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      total: matching.length,
      page,
      pages: Math.max(1, Math.ceil(matching.length / PAGE_SIZE)),
      issue,
      counts: health.counts,
      checked: health.checked,
      healthy: health.healthy,
      truncated: health.truncated,
      canCheckPublication: health.canCheckPublication,
      loadError: null,
    };
  } catch (error) {
    return { products: [], counts: null, issue, loadError: errorMessage(error) };
  }
};

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const id = String(form.get("id") || "");
  if (form.get("intent") !== "publish" || !/^gid:\/\/shopify\/Product\/\d+$/.test(id)) {
    return { ok: false, userErrors: [{ field: null, message: "Invalid request." }] };
  }
  try {
    const result = await publishProduct(admin, session.shop, id);
    if (result.userErrors) return { ok: false, userErrors: result.userErrors };
    const product = await getProduct(admin, session.shop, id).catch(() => null);
    if (product) await upsertProductSnapshot(session.shop, product).catch(() => {});
    return { ok: true, userErrors: [] };
  } catch (error) {
    return { ok: false, userErrors: [{ field: null, message: errorMessage(error) }] };
  }
};

function ScoreCard({ checked, healthy, truncated }) {
  const score = checked ? Math.round((healthy / checked) * 100) : 100;
  const tone = score >= 80 ? "success" : score >= 50 ? "warning" : "critical";
  return (
    <s-section>
      <s-stack direction="inline" gap="large" alignItems="center">
        <s-stack direction="block" gap="small-200">
          <s-text color="subdued">Catalog health</s-text>
          <s-heading>{`${score}%`}</s-heading>
        </s-stack>
        <s-stack direction="block" gap="small-200">
          <s-badge tone={tone}>
            {score >= 80 ? "Looking good" : score >= 50 ? "Needs attention" : "Needs work"}
          </s-badge>
          <s-text color="subdued">
            {`${healthy} of ${checked} products have no problems${truncated ? " (first 500 checked)" : ""}. Suggestions don't lower the score.`}
          </s-text>
        </s-stack>
      </s-stack>
    </s-section>
  );
}

function PublishButton({ product }) {
  const fetcher = useFetcher();
  useMutationToast(fetcher, `"${product.title}" is live on Online Store`);
  useErrorToast(fetcher, "Couldn't publish");
  return (
    <s-button
      icon="globe"
      loading={fetcher.state !== "idle"}
      onClick={() => fetcher.submit({ intent: "publish", id: product.id }, { method: "post" })}
    >
      Publish
    </s-button>
  );
}

function HealthRow({ product, onEdit }) {
  return (
    <s-table-row>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-thumbnail src={product.imageUrl ?? undefined} alt={product.title} size="small" />
          <s-stack direction="block" gap="small-500">
            <s-link onClick={() => onEdit(product)}>{product.title}</s-link>
            <StatusBadge status={product.status} />
          </s-stack>
        </s-stack>
      </s-table-cell>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200">
          {product.issues.map((issue) => (
            <s-badge key={issue} tone={HEALTH_CHECKS[issue].severity}>
              {HEALTH_CHECKS[issue].label}
            </s-badge>
          ))}
        </s-stack>
      </s-table-cell>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200">
          {product.issues.includes("not_live") && <PublishButton product={product} />}
          <s-button icon="edit" onClick={() => onEdit(product)}>
            Fix in editor
          </s-button>
        </s-stack>
      </s-table-cell>
    </s-table-row>
  );
}

export default function Health() {
  const data = useLoaderData();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const loading = navigation.state === "loading" && navigation.location?.pathname === "/app/health";
  const go = (params) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
    navigate(search ? `/app/health?${search}` : "/app/health");
  };
  const edit = (product) => navigate(`/app?edit=${encodeURIComponent(product.id)}`);
  const { download, busy } = useReportDownload();

  if (data.loadError) {
    return (
      <s-page heading="Product health">
        <s-banner tone="critical" heading="Couldn't check your products">
          {data.loadError}
        </s-banner>
      </s-page>
    );
  }

  const { products, counts, issue, page, pages, total } = data;
  return (
    <s-page heading="Product health" inlineSize="large">
      <s-button slot="secondary-actions" onClick={() => download("health")} loading={busy === "health" || undefined}>
        Export CSV
      </s-button>
      <s-stack direction="block" gap="base">
        <ScoreCard checked={data.checked} healthy={data.healthy} truncated={data.truncated} />

        <s-section padding="none">
          <s-box padding="base">
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">Filter by what&apos;s missing</s-text>
              <s-stack direction="inline" gap="small-200">
                <s-clickable-chip color={issue ? "subdued" : "base"} onClick={() => go({})}>
                  {!issue && <s-icon slot="graphic" type="check" />}
                  All issues
                </s-clickable-chip>
                {Object.entries(HEALTH_CHECKS)
                  .filter(([key]) => counts[key] > 0)
                  .map(([key, check]) => (
                    <s-clickable-chip
                      key={key}
                      color={issue === key ? "base" : "subdued"}
                      onClick={() => go({ issue: key })}
                    >
                      {issue === key && <s-icon slot="graphic" type="check" />}
                      {`${check.label} (${counts[key]})`}
                    </s-clickable-chip>
                  ))}
              </s-stack>
            </s-stack>
          </s-box>

          {products.length === 0 ? (
            <s-box padding="large-200">
              <s-stack direction="block" gap="small-200" alignItems="center">
                <s-icon type="check-circle" tone="success" />
                <s-heading>Nothing to fix</s-heading>
                <s-paragraph color="subdued">Every checked product has what customers need.</s-paragraph>
              </s-stack>
            </s-box>
          ) : (
            <s-table loading={loading}>
              <s-table-header-row>
                <s-table-header listSlot="primary">Product</s-table-header>
                <s-table-header listSlot="labeled">Missing</s-table-header>
                <s-table-header>Fix</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {products.map((product) => (
                  <HealthRow key={product.id} product={product} onEdit={edit} />
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>

        {pages > 1 && (
          <s-stack direction="inline" gap="base" justifyContent="center" alignItems="center">
            <s-button
              icon="chevron-left"
              accessibilityLabel="Previous page"
              disabled={page <= 1}
              onClick={() => go({ issue, page: page - 1 })}
            />
            <s-text color="subdued">{`Page ${page} of ${pages} · ${total} products`}</s-text>
            <s-button
              icon="chevron-right"
              accessibilityLabel="Next page"
              disabled={page >= pages}
              onClick={() => go({ issue, page: page + 1 })}
            />
          </s-stack>
        )}
      </s-stack>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
