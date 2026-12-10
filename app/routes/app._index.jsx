/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Products list (app home).
 *
 * - loader: products with cursor pagination, title search, status filter and
 *           each product's Online Store publication state
 * - action: delete, publish (one product) and publishAll (the Active,
 *           unpublished products on the current page)
 * - UI:     "Add product" and row clicks open /app/products/:id, where
 *           create and edit happen (app/routes/app.products.$id.jsx)
 */
import { useState } from "react";
import {
  Form,
  useFetcher,
  useLoaderData,
  useNavigate,
  useNavigation,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  PRODUCTS_PAGE_QUERY,
  deleteProduct,
  errorMessage,
  flattenProduct,
  getStoreContext,
  publicationVariables,
  setOnlineStorePublication,
} from "../shopify-catalog.server";
import {
  DeleteProductModal,
  ErrorBanner,
  OnlineStoreBadge,
  STATUSES,
  StatusBadge,
  StatusSelect,
  formatDate,
  formatUsd,
  productPath,
  useMutationToast,
} from "../components/catalog-ui";

const PAGE_SIZE = 10;
const STATUS_FILTERS = ["ALL", ...STATUSES];
const MAX_BULK_PUBLISH = 50;

/* -------------------------------------------------------------------------- */
/*                               Server helpers                               */
/* -------------------------------------------------------------------------- */

/** Escape characters that have meaning in Shopify search syntax. */
function escapeSearchTerm(term) {
  return term.replace(/[\\:()"'*]/g, (char) => `\\${char}`);
}

/** "red shirt" + DRAFT → "title:*red* AND title:*shirt* AND status:draft" */
function buildSearchQuery({ query, status }) {
  const parts = query
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `title:*${escapeSearchTerm(word)}*`);
  if (status !== "ALL") parts.push(`status:${status.toLowerCase()}`);
  return parts.length ? parts.join(" AND ") : null;
}

const success = (intent, extra = {}) => ({ ok: true, intent, userErrors: [], ...extra });
const failure = (intent, userErrors) => ({ ok: false, intent, userErrors });

/* -------------------------------------------------------------------------- */
/*                                   Loader                                   */
/* -------------------------------------------------------------------------- */

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;

  const cursor = params.get("cursor") || null;
  const direction = params.get("direction") === "prev" ? "prev" : "next";
  const query = (params.get("query") || "").trim();
  const statusParam = (params.get("status") || "ALL").toUpperCase();
  const status = STATUS_FILTERS.includes(statusParam) ? statusParam : "ALL";
  const filters = { query, status };

  const paginationVars =
    cursor && direction === "prev"
      ? { last: PAGE_SIZE, before: cursor }
      : { first: PAGE_SIZE, after: cursor };

  const empty = {
    products: [],
    pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    filters,
    timezone: "UTC",
    onlineStoreAvailable: false,
    loadError: null,
  };

  try {
    const context = await getStoreContext(admin, session.shop);
    const response = await admin.graphql(PRODUCTS_PAGE_QUERY, {
      variables: {
        ...paginationVars,
        ...publicationVariables(context),
        query: buildSearchQuery(filters),
      },
    });
    const json = await response.json();
    const connection = json.data?.products;

    return {
      ...empty,
      products: (connection?.nodes ?? []).map(flattenProduct),
      pageInfo: connection?.pageInfo ?? empty.pageInfo,
      timezone: context.timezone,
      onlineStoreAvailable: Boolean(context.onlineStorePublicationId),
      loadError: json.errors?.length ? json.errors.map((e) => e.message).join(" ") : null,
    };
  } catch (error) {
    return { ...empty, loadError: errorMessage(error) };
  }
};

/* -------------------------------------------------------------------------- */
/*                                   Action                                   */
/* -------------------------------------------------------------------------- */

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const isProductId = (id) => /^gid:\/\/shopify\/Product\/\d+$/.test(id);

  try {
    if (intent === "delete" || intent === "publish") {
      const id = String(formData.get("id") || "");
      if (!isProductId(id)) return failure(intent, [{ field: null, message: "Missing product ID." }]);

      const result =
        intent === "delete"
          ? await deleteProduct(admin, id)
          : await setOnlineStorePublication(admin, session.shop, id, true);
      return result.userErrors ? failure(intent, result.userErrors) : success(intent);
    }

    if (intent === "publishAll") {
      const ids = formData.getAll("id").map(String).filter(isProductId).slice(0, MAX_BULK_PUBLISH);
      const errors = [];
      let publishedCount = 0;
      for (const id of ids) {
        const result = await setOnlineStorePublication(admin, session.shop, id, true);
        if (result.userErrors) errors.push(...result.userErrors);
        else publishedCount += 1;
      }
      return errors.length && !publishedCount
        ? failure(intent, errors)
        : success(intent, { publishedCount, userErrors: errors });
    }

    return failure(intent, [{ field: null, message: `Unknown action "${intent}".` }]);
  } catch (error) {
    return failure(intent, [{ field: null, message: errorMessage(error) }]);
  }
};

/* -------------------------------------------------------------------------- */
/*                                     UI                                     */
/* -------------------------------------------------------------------------- */

/** GET form: updates ?query=&status= and drops the cursor (back to page 1). */
function FilterBar({ filters }) {
  const navigate = useNavigate();
  const navigation = useNavigation();
  const isSearching = navigation.state === "loading" && navigation.location?.pathname === "/app";
  const hasFilters = filters.query || filters.status !== "ALL";

  return (
    <Form method="get" key={`${filters.query}|${filters.status}`}>
      <s-grid gridTemplateColumns="1fr 200px auto auto" gap="base" alignItems="end">
        <s-search-field
          label="Search by title"
          name="query"
          placeholder="Search products"
          value={filters.query}
        />
        <StatusSelect label="Status" value={filters.status} options={STATUS_FILTERS} />
        <s-button type="submit" variant="secondary" loading={isSearching}>
          Search
        </s-button>
        <s-button variant="tertiary" disabled={!hasFilters} onClick={() => navigate("/app")}>
          Clear
        </s-button>
      </s-grid>
    </Form>
  );
}

/** Online Store cell: badge, plus a Publish button for Active products that aren't live. */
function OnlineStoreCell({ product, canPublish }) {
  const fetcher = useFetcher();
  useMutationToast(fetcher, `${product.title} published to Online Store`);
  const needsPublish = canPublish && product.status === "ACTIVE" && product.publishedToOnlineStore === false;

  if (!needsPublish) return <OnlineStoreBadge published={product.publishedToOnlineStore} />;
  return (
    <s-stack direction="inline" gap="small-200" alignItems="center">
      <OnlineStoreBadge published={false} />
      <s-button
        variant="tertiary"
        loading={fetcher.state !== "idle"}
        onClick={() => fetcher.submit({ intent: "publish", id: product.id }, { method: "post" })}
      >
        Publish
      </s-button>
    </s-stack>
  );
}

function ProductRow({ product, timezone, canPublish, onRequestDelete }) {
  const navigate = useNavigate();
  const open = () => navigate(productPath(product.id));

  return (
    <s-table-row>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-thumbnail
            src={product.imageUrl ?? undefined}
            alt={product.imageAlt || product.title}
            size="small"
          />
          <s-stack direction="block" gap="small-500">
            <s-link href={productPath(product.id)}>{product.title}</s-link>
            {product.sku && <s-text color="subdued">SKU {product.sku}</s-text>}
          </s-stack>
        </s-stack>
      </s-table-cell>
      <s-table-cell>
        <StatusBadge status={product.status} />
      </s-table-cell>
      <s-table-cell>
        <s-stack direction="block" gap="small-500">
          <s-text>{formatUsd(product.price)}</s-text>
          {product.compareAtPrice && (
            <s-text color="subdued">
              <s>{formatUsd(product.compareAtPrice)}</s>
            </s-text>
          )}
        </s-stack>
      </s-table-cell>
      <s-table-cell>
        {product.tracked ? `${product.inventoryQuantity ?? 0} in stock` : "Not tracked"}
      </s-table-cell>
      <s-table-cell>
        <OnlineStoreCell product={product} canPublish={canPublish} />
      </s-table-cell>
      <s-table-cell>{formatDate(product.updatedAt, timezone)}</s-table-cell>
      <s-table-cell>
        <s-button-group>
          <s-button slot="secondary-actions" icon="edit" onClick={open}>
            Edit
          </s-button>
          <s-button
            slot="secondary-actions"
            icon="delete"
            tone="critical"
            accessibilityLabel={`Delete ${product.title}`}
            commandFor="delete-product-modal"
            command="--show"
            onClick={() => onRequestDelete(product)}
          />
        </s-button-group>
      </s-table-cell>
    </s-table-row>
  );
}

function EmptyState({ hasFilters }) {
  const navigate = useNavigate();
  return (
    <s-box padding="large-200">
      <s-stack direction="block" gap="base" alignItems="center">
        <s-heading>{hasFilters ? "No products match" : "Add your first product"}</s-heading>
        <s-paragraph color="subdued">
          {hasFilters
            ? "Try a different search or status."
            : "Products you add here appear in Shopify and, when Active, on your Online Store."}
        </s-paragraph>
        {!hasFilters && (
          <s-button variant="primary" onClick={() => navigate("/app/products/new")}>
            Add product
          </s-button>
        )}
      </s-stack>
    </s-box>
  );
}

function ProductTable({ products, pageInfo, filters, timezone, canPublish, onRequestDelete }) {
  const navigate = useNavigate();
  const navigation = useNavigation();
  const isPaging = navigation.state === "loading" && navigation.location?.pathname === "/app";

  /** Next/previous page, keeping the active filters. */
  const goToPage = (direction) => {
    const params = new URLSearchParams();
    if (filters.query) params.set("query", filters.query);
    if (filters.status !== "ALL") params.set("status", filters.status);
    params.set("direction", direction);
    params.set("cursor", direction === "next" ? pageInfo.endCursor : pageInfo.startCursor);
    navigate(`/app?${params.toString()}`);
  };

  if (products.length === 0) {
    return <EmptyState hasFilters={Boolean(filters.query || filters.status !== "ALL")} />;
  }

  return (
    <s-stack direction="block" gap="base">
      <s-table loading={isPaging}>
        <s-table-header-row>
          <s-table-header listSlot="primary">Product</s-table-header>
          <s-table-header listSlot="inline">Status</s-table-header>
          <s-table-header listSlot="labeled" format="currency">Price</s-table-header>
          <s-table-header listSlot="labeled">Inventory</s-table-header>
          <s-table-header listSlot="labeled">Online Store</s-table-header>
          <s-table-header listSlot="labeled">Updated</s-table-header>
          <s-table-header>Actions</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {products.map((product) => (
            <ProductRow
              key={product.id}
              product={product}
              timezone={timezone}
              canPublish={canPublish}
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
            disabled={!pageInfo.hasPreviousPage || isPaging}
            onClick={() => goToPage("prev")}
          />
          <s-button
            icon="chevron-right"
            accessibilityLabel="Next page"
            disabled={!pageInfo.hasNextPage || isPaging}
            onClick={() => goToPage("next")}
          />
        </s-stack>
      )}
    </s-stack>
  );
}

/** Banner offering to publish Active products on this page that aren't live yet. */
function UnpublishedBanner({ products }) {
  const fetcher = useFetcher();
  useMutationToast(fetcher, (d) =>
    `${d.publishedCount} product${d.publishedCount === 1 ? "" : "s"} published to Online Store`,
  );
  const pending = products.filter(
    (p) => p.status === "ACTIVE" && p.publishedToOnlineStore === false,
  );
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

/** Re-syncs every Shopify product into MongoDB via /api/reconcile. */
function ReconcileSection() {
  const fetcher = useFetcher();
  const isRunning = fetcher.state !== "idle";
  const data = fetcher.data;
  useMutationToast(fetcher, "MongoDB is in sync with Shopify");

  return (
    <s-section heading="MongoDB sync">
      <s-stack direction="block" gap="base">
        <s-paragraph color="subdued">
          Product webhooks keep MongoDB up to date automatically. Run a sync if
          the app was offline or MongoDB was reset.
        </s-paragraph>

        {data?.ok === false && (
          <s-banner tone="critical" heading="Sync failed">
            {data.error}
          </s-banner>
        )}
        {data?.ok && (
          <s-banner tone="success" heading="Sync complete">
            Checked {data.totalFetched} products: {data.upsertedCount} added,{" "}
            {data.modifiedCount} updated
            {data.deletedCount > 0 && `, ${data.deletedCount} marked deleted`}
            {data.skippedStale > 0 && `, ${data.skippedStale} already newer in MongoDB`}.
          </s-banner>
        )}

        <s-stack direction="inline">
          <s-button
            icon="refresh"
            loading={isRunning}
            onClick={() => fetcher.submit(null, { method: "post", action: "/api/reconcile" })}
          >
            Sync MongoDB now
          </s-button>
        </s-stack>
      </s-stack>
    </s-section>
  );
}

export default function ProductList() {
  const { products, pageInfo, filters, loadError, timezone, onlineStoreAvailable } =
    useLoaderData();
  const navigate = useNavigate();
  const [productToDelete, setProductToDelete] = useState(null);

  // Page-level so its result survives the row disappearing after revalidation.
  const deleteFetcher = useFetcher();
  const deleteData = deleteFetcher.data?.intent === "delete" ? deleteFetcher.data : null;
  useMutationToast(deleteFetcher, "Product deleted");

  return (
    <s-page heading="Products" inlineSize="large">
      <s-button slot="primary-action" variant="primary" onClick={() => navigate("/app/products/new")}>
        Add product
      </s-button>

      <s-section padding="none">
        <s-stack direction="block" gap="base">
          <s-box padding="base">
            <FilterBar filters={filters} />
          </s-box>

          {loadError && (
            <s-banner tone="critical" heading="Couldn't load products">
              {loadError}
            </s-banner>
          )}
          {!loadError && !onlineStoreAvailable && (
            <s-banner tone="warning" heading="Online Store sales channel not installed">
              Products can&apos;t be published until you add the Online Store
              channel in Shopify admin → Settings → Apps and sales channels.
            </s-banner>
          )}
          {onlineStoreAvailable && <UnpublishedBanner products={products} />}
          {deleteData && !deleteData.ok && (
            <ErrorBanner heading="Product couldn't be deleted" errors={deleteData.userErrors} />
          )}

          <ProductTable
            products={products}
            pageInfo={pageInfo}
            filters={filters}
            timezone={timezone}
            canPublish={onlineStoreAvailable}
            onRequestDelete={setProductToDelete}
          />
        </s-stack>
      </s-section>

      <ReconcileSection />

      <DeleteProductModal product={productToDelete} fetcher={deleteFetcher} />
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
