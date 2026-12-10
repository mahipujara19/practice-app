/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Product Catalog Manager
 *
 * - loader: lists products with cursor pagination, title search and status filter
 * - action: create / update / delete products via the Admin GraphQL API
 * - UI:     Polaris web components + App Bridge toasts
 *
 * Form fields are uncontrolled and read through FormData. Polaris web
 * components are form-associated, so they submit like native inputs. This
 * avoids relying on React 18 custom-element event handling for field values.
 */
import { useEffect, useRef, useState } from "react";
import {
  Form,
  useFetcher,
  useLoaderData,
  useNavigate,
  useNavigation,
} from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";

/* -------------------------------------------------------------------------- */
/*                                  Constants                                 */
/* -------------------------------------------------------------------------- */

const PAGE_SIZE = 10;
const STATUSES = ["ACTIVE", "DRAFT", "ARCHIVED"];
const STATUS_FILTERS = ["ALL", ...STATUSES];

const STATUS_LABELS = {
  ALL: "All statuses",
  ACTIVE: "Active",
  DRAFT: "Draft",
  ARCHIVED: "Archived",
};

const STATUS_TONES = {
  ACTIVE: "success",
  DRAFT: "info",
  ARCHIVED: "neutral",
};

/* -------------------------------------------------------------------------- */
/*                             GraphQL operations                             */
/* -------------------------------------------------------------------------- */

const PRODUCTS_QUERY = `#graphql
  query CatalogProducts(
    $first: Int
    $last: Int
    $after: String
    $before: String
    $query: String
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
        id
        title
        status
        productType
        totalInventory
        priceRangeV2 {
          minVariantPrice {
            amount
            currencyCode
          }
        }
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }`;

const PRODUCT_CREATE_MUTATION = `#graphql
  mutation CatalogProductCreate($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product {
        id
        title
        variants(first: 1) {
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

const VARIANT_PRICE_MUTATION = `#graphql
  mutation CatalogVariantPrice(
    $productId: ID!
    $variants: [ProductVariantsBulkInput!]!
  ) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants {
        id
        price
      }
      userErrors {
        field
        message
      }
    }
  }`;

const PRODUCT_UPDATE_MUTATION = `#graphql
  mutation CatalogProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product {
        id
        title
        status
      }
      userErrors {
        field
        message
      }
    }
  }`;

const PRODUCT_DELETE_MUTATION = `#graphql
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
/*                               Server helpers                               */
/* -------------------------------------------------------------------------- */

/** Escape characters that have meaning in Shopify search syntax. */
function escapeSearchTerm(term) {
  return term.replace(/[\\:()"'*]/g, (char) => `\\${char}`);
}

/**
 * Build a Shopify search query string, e.g.
 *   "red shirt" + DRAFT  ->  "title:*red* AND title:*shirt* AND status:draft"
 */
function buildSearchQuery({ query, status }) {
  const parts = query
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `title:*${escapeSearchTerm(word)}*`);

  if (status !== "ALL") parts.push(`status:${status.toLowerCase()}`);

  return parts.length ? parts.join(" AND ") : null;
}

/** Turn any thrown GraphQL/network error into a readable message. */
function errorMessage(error) {
  // GraphqlQueryError from @shopify/shopify-api carries the response body.
  const gqlErrors = error?.body?.errors?.graphQLErrors ?? error?.body?.errors;
  if (Array.isArray(gqlErrors) && gqlErrors.length) {
    return gqlErrors.map((e) => e.message).join(" ");
  }
  return error?.message || "Something went wrong. Please try again.";
}

/**
 * Run a mutation and return its payload plus normalized userErrors.
 * Never throws on null payloads; callers always get `{ payload, userErrors }`.
 */
async function runMutation(admin, mutation, variables, payloadKey) {
  const response = await admin.graphql(mutation, { variables });
  const json = await response.json();

  const topLevelErrors = (json.errors ?? []).map((e) => ({
    field: null,
    message: e.message,
  }));
  const payload = json.data?.[payloadKey] ?? null;
  const userErrors = [...topLevelErrors, ...(payload?.userErrors ?? [])];

  if (!payload && userErrors.length === 0) {
    userErrors.push({ field: null, message: "No response from Shopify." });
  }

  return { payload, userErrors };
}

/** Standard action response shapes. */
const success = (intent, extra = {}) => ({ ok: true, intent, userErrors: [], ...extra });
const failure = (intent, userErrors) => ({ ok: false, intent, userErrors });
const fieldError = (intent, field, message) =>
  failure(intent, [{ field: [field], message }]);

/* -------------------------------------------------------------------------- */
/*                                   Loader                                   */
/* -------------------------------------------------------------------------- */

export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const params = new URL(request.url).searchParams;

  // Normalize and whitelist incoming params.
  const cursor = params.get("cursor") || null;
  const direction = params.get("direction") === "prev" ? "prev" : "next";
  const query = (params.get("query") || "").trim();
  const statusParam = (params.get("status") || "ALL").toUpperCase();
  const status = STATUS_FILTERS.includes(statusParam) ? statusParam : "ALL";

  const filters = { query, status };

  // Forward: first/after. Backward: last/before.
  const paginationVars =
    cursor && direction === "prev"
      ? { last: PAGE_SIZE, before: cursor }
      : { first: PAGE_SIZE, after: cursor };

  const emptyPageInfo = {
    hasNextPage: false,
    hasPreviousPage: false,
    startCursor: null,
    endCursor: null,
  };

  try {
    const response = await admin.graphql(PRODUCTS_QUERY, {
      variables: { ...paginationVars, query: buildSearchQuery(filters) },
    });
    const json = await response.json();
    const connection = json.data?.products;

    return {
      products: connection?.nodes ?? [],
      pageInfo: connection?.pageInfo ?? emptyPageInfo,
      filters,
      loadError: json.errors?.length
        ? json.errors.map((e) => e.message).join(" ")
        : null,
    };
  } catch (error) {
    return {
      products: [],
      pageInfo: emptyPageInfo,
      filters,
      loadError: errorMessage(error),
    };
  }
};

/* -------------------------------------------------------------------------- */
/*                                   Action                                   */
/* -------------------------------------------------------------------------- */

async function createProduct(admin, formData) {
  const title = String(formData.get("title") || "").trim();
  const status = String(formData.get("status") || "DRAFT");
  const productType = String(formData.get("productType") || "").trim();
  const price = String(formData.get("price") || "").trim();

  if (!title) return fieldError("create", "title", "Title is required.");
  if (!STATUSES.includes(status)) {
    return fieldError("create", "status", "Choose a valid status.");
  }
  if (price && (!/^\d+(\.\d{1,2})?$/.test(price) || Number(price) < 0)) {
    return fieldError("create", "price", "Price must be a positive amount, e.g. 19.99.");
  }

  const created = await runMutation(
    admin,
    PRODUCT_CREATE_MUTATION,
    { product: { title, status, ...(productType && { productType }) } },
    "productCreate",
  );
  const product = created.payload?.product;
  if (created.userErrors.length || !product) {
    return failure("create", created.userErrors);
  }

  // Optionally set the price on the product's default variant.
  const warnings = [];
  const variantId = product.variants?.nodes?.[0]?.id;
  if (price && variantId) {
    const priced = await runMutation(
      admin,
      VARIANT_PRICE_MUTATION,
      { productId: product.id, variants: [{ id: variantId, price }] },
      "productVariantsBulkUpdate",
    );
    warnings.push(
      ...priced.userErrors.map((e) => `Price not set: ${e.message}`),
    );
  }

  return success("create", {
    product: { id: product.id, title: product.title },
    warnings,
  });
}

async function updateProduct(admin, formData) {
  const id = String(formData.get("id") || "");
  const title = String(formData.get("title") || "").trim();
  const status = String(formData.get("status") || "");

  if (!id) return fieldError("update", "id", "Missing product ID.");
  if (!title) return fieldError("update", "title", "Title is required.");
  if (!STATUSES.includes(status)) {
    return fieldError("update", "status", "Choose a valid status.");
  }

  const { payload, userErrors } = await runMutation(
    admin,
    PRODUCT_UPDATE_MUTATION,
    { product: { id, title, status } },
    "productUpdate",
  );
  if (userErrors.length || !payload?.product) {
    return failure("update", userErrors);
  }
  return success("update", { product: payload.product });
}

async function deleteProduct(admin, formData) {
  const id = String(formData.get("id") || "");
  if (!id) return fieldError("delete", "id", "Missing product ID.");

  const { payload, userErrors } = await runMutation(
    admin,
    PRODUCT_DELETE_MUTATION,
    { input: { id } },
    "productDelete",
  );
  if (userErrors.length || !payload?.deletedProductId) {
    return failure("delete", userErrors);
  }
  return success("delete", { deletedProductId: payload.deletedProductId });
}

const INTENT_HANDLERS = {
  create: createProduct,
  update: updateProduct,
  delete: deleteProduct,
};

export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const handler = INTENT_HANDLERS[intent];

  if (!handler) {
    return failure(intent, [{ field: null, message: `Unknown intent "${intent}".` }]);
  }

  try {
    return await handler(admin, formData);
  } catch (error) {
    return failure(intent, [{ field: null, message: errorMessage(error) }]);
  }
};

/* -------------------------------------------------------------------------- */
/*                                Client hooks                                */
/* -------------------------------------------------------------------------- */

/**
 * Watch a fetcher and show an App Bridge toast once per successful response.
 * Calls `onSuccess` after the toast (e.g. to reset a form or exit edit mode).
 */
function useMutationToast(fetcher, message, onSuccess) {
  const shopify = useAppBridge();
  const lastHandled = useRef(null);

  useEffect(() => {
    const data = fetcher.data;
    if (fetcher.state !== "idle" || !data || lastHandled.current === data) return;
    lastHandled.current = data;

    if (data.ok) {
      shopify.toast.show(message);
      onSuccess?.(data);
    }
  }, [fetcher.state, fetcher.data, message, onSuccess, shopify]);
}

/** Pick the first userError for a given input field (for inline field errors). */
function errorFor(data, field) {
  return data?.userErrors?.find((e) => e.field?.at(-1) === field)?.message;
}

/** userErrors that aren't tied to a field we render inline. */
function generalErrors(data, inlineFields) {
  return (data?.userErrors ?? []).filter(
    (e) => !inlineFields.includes(e.field?.at(-1)),
  );
}

/* -------------------------------------------------------------------------- */
/*                               UI components                                */
/* -------------------------------------------------------------------------- */

/** Banner listing userErrors; renders nothing when there are none. */
function ErrorBanner({ heading, errors }) {
  if (!errors?.length) return null;
  return (
    <s-banner tone="critical" heading={heading}>
      <s-unordered-list>
        {errors.map((error, index) => (
          <s-list-item key={index}>{error.message}</s-list-item>
        ))}
      </s-unordered-list>
    </s-banner>
  );
}

/** Status <s-select>. Uncontrolled: the initial value is set via `value`. */
function StatusSelect({
  label,
  name = "status",
  value,
  options,
  error = undefined,
}) {
  return (
    <s-select label={label} name={name} value={value} error={error}>
      {options.map((status) => (
        <s-option key={status} value={status}>
          {STATUS_LABELS[status]}
        </s-option>
      ))}
    </s-select>
  );
}

function formatPrice(priceRange) {
  const money = priceRange?.minVariantPrice;
  if (!money) return "—";
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: money.currencyCode,
  }).format(Number(money.amount));
}

/* ------------------------------ Filter bar -------------------------------- */

/**
 * GET form: submitting updates the URL (?query=&status=) and drops the cursor,
 * so a new search always starts on the first page.
 */
function FilterBar({ filters }) {
  const navigate = useNavigate();
  const navigation = useNavigation();
  const isSearching =
    navigation.state === "loading" && navigation.location?.pathname === "/app";
  const hasFilters = filters.query || filters.status !== "ALL";

  return (
    // `key` remounts the uncontrolled fields when the URL filters change (e.g. Clear).
    <Form method="get" key={`${filters.query}|${filters.status}`}>
      <s-grid gridTemplateColumns="1fr 220px auto auto" gap="base" alignItems="end">
        <s-search-field
          label="Search by title"
          name="query"
          placeholder="Search products"
          value={filters.query}
        />
        <StatusSelect
          label="Status"
          value={filters.status}
          options={STATUS_FILTERS}
        />
        <s-button type="submit" variant="secondary" loading={isSearching}>
          Search
        </s-button>
        <s-button
          variant="tertiary"
          disabled={!hasFilters}
          onClick={() => navigate("/app")}
        >
          Clear
        </s-button>
      </s-grid>
    </Form>
  );
}

/* ---------------------------- Create product ------------------------------ */

function CreateProductForm() {
  const fetcher = useFetcher();
  const [formKey, setFormKey] = useState(0);
  const isSubmitting = fetcher.state !== "idle";
  const data = fetcher.data?.intent === "create" ? fetcher.data : null;

  // On success: toast + reset the form by remounting it.
  const resetForm = useStableCallback(() => setFormKey((key) => key + 1));
  useMutationToast(fetcher, "Product created", resetForm);

  return (
    <s-section heading="Create product">
      <fetcher.Form method="post" key={formKey}>
        <input type="hidden" name="intent" value="create" />
        <s-stack direction="block" gap="base">
          <ErrorBanner
            heading="Product couldn't be created"
            errors={generalErrors(data, ["title", "status", "price"])}
          />
          {data?.warnings?.length > 0 && (
            <s-banner tone="warning" heading="Product created with warnings">
              {data.warnings.join(" ")}
            </s-banner>
          )}

          <s-grid gridTemplateColumns="2fr 1fr 1fr 1fr" gap="base" alignItems="start">
            <s-text-field
              label="Title"
              name="title"
              placeholder="e.g. Classic Tee"
              autocomplete="off"
              required
              error={errorFor(data, "title")}
            />
            <s-text-field
              label="Product type"
              name="productType"
              placeholder="e.g. Shirts"
              autocomplete="off"
            />
            <StatusSelect
              label="Status"
              value="DRAFT"
              options={STATUSES}
              error={errorFor(data, "status")}
            />
            <s-money-field
              label="Price (optional)"
              name="price"
              min={0}
              error={errorFor(data, "price")}
            />
          </s-grid>

          <s-stack direction="inline" justifyContent="end">
            <s-button type="submit" variant="primary" loading={isSubmitting}>
              Create product
            </s-button>
          </s-stack>
        </s-stack>
      </fetcher.Form>
    </s-section>
  );
}

/* ------------------------------ Product row ------------------------------- */

/** One product row: read-only view, or inline edit form when `isEditing`. */
function ProductRow({ product, isEditing, onEdit, onDoneEditing, onRequestDelete }) {
  const fetcher = useFetcher();
  const isSaving = fetcher.state !== "idle";
  const data = fetcher.data?.intent === "update" ? fetcher.data : null;

  useMutationToast(fetcher, "Product updated", onDoneEditing);

  if (isEditing) {
    return (
      <s-table-row>
        <s-table-cell>
          <fetcher.Form method="post" id={`edit-${product.id}`}>
            <input type="hidden" name="intent" value="update" />
            <input type="hidden" name="id" value={product.id} />
            <s-stack direction="block" gap="small-200">
              <ErrorBanner
                heading="Product couldn't be updated"
                errors={generalErrors(data, ["title", "status"])}
              />
              <s-grid gridTemplateColumns="2fr 1fr" gap="base" alignItems="start">
                <s-text-field
                  label="Title"
                  name="title"
                  value={product.title}
                  autocomplete="off"
                  required
                  error={errorFor(data, "title")}
                />
                <StatusSelect
                  label="Status"
                  value={product.status}
                  options={STATUSES}
                  error={errorFor(data, "status")}
                />
              </s-grid>
              <s-stack direction="inline" gap="small-200">
                <s-button type="submit" variant="primary" loading={isSaving}>
                  Save
                </s-button>
                <s-button variant="tertiary" disabled={isSaving} onClick={onDoneEditing}>
                  Cancel
                </s-button>
              </s-stack>
            </s-stack>
          </fetcher.Form>
        </s-table-cell>
        <s-table-cell>{product.productType || "—"}</s-table-cell>
        <s-table-cell>{formatPrice(product.priceRangeV2)}</s-table-cell>
        <s-table-cell>{product.totalInventory ?? "—"}</s-table-cell>
        <s-table-cell />
      </s-table-row>
    );
  }

  return (
    <s-table-row>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-text type="strong">{product.title}</s-text>
          <s-badge tone={STATUS_TONES[product.status] ?? "neutral"}>
            {STATUS_LABELS[product.status] ?? product.status}
          </s-badge>
        </s-stack>
      </s-table-cell>
      <s-table-cell>{product.productType || "—"}</s-table-cell>
      <s-table-cell>{formatPrice(product.priceRangeV2)}</s-table-cell>
      <s-table-cell>{product.totalInventory ?? "—"}</s-table-cell>
      <s-table-cell>
        <s-button-group>
          <s-button slot="secondary-actions" icon="edit" onClick={onEdit}>
            Edit
          </s-button>
          <s-button
            slot="secondary-actions"
            icon="delete"
            tone="critical"
            commandFor="delete-product-modal"
            command="--show"
            onClick={() => onRequestDelete(product)}
          >
            Delete
          </s-button>
        </s-button-group>
      </s-table-cell>
    </s-table-row>
  );
}

/* ------------------------------ Product table ----------------------------- */

function ProductTable({ products, pageInfo, filters, onRequestDelete }) {
  const navigate = useNavigate();
  const navigation = useNavigation();
  const [editingId, setEditingId] = useState(null);
  const stopEditing = useStableCallback(() => setEditingId(null));

  /** Navigate to the next/previous page, keeping the active filters. */
  const goToPage = (direction) => {
    const params = new URLSearchParams();
    if (filters.query) params.set("query", filters.query);
    if (filters.status !== "ALL") params.set("status", filters.status);
    params.set("direction", direction);
    params.set(
      "cursor",
      direction === "next" ? pageInfo.endCursor : pageInfo.startCursor,
    );
    navigate(`/app?${params.toString()}`);
  };

  const isPaging = navigation.state === "loading";

  if (products.length === 0) {
    return (
      <s-box padding="large-200">
        <s-stack direction="block" gap="small-200" alignItems="center">
          <s-heading>No products found</s-heading>
          <s-paragraph color="subdued">
            Try a different search or status, or create a new product above.
          </s-paragraph>
        </s-stack>
      </s-box>
    );
  }

  return (
    <s-stack direction="block" gap="base">
      <s-table loading={isPaging}>
        <s-table-header-row>
          <s-table-header listSlot="primary">Product</s-table-header>
          <s-table-header listSlot="labeled">Type</s-table-header>
          <s-table-header listSlot="labeled" format="currency">Price</s-table-header>
          <s-table-header listSlot="labeled" format="numeric">Inventory</s-table-header>
          <s-table-header>Actions</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {products.map((product) => (
            <ProductRow
              key={product.id}
              product={product}
              isEditing={editingId === product.id}
              onEdit={() => setEditingId(product.id)}
              onDoneEditing={stopEditing}
              onRequestDelete={onRequestDelete}
            />
          ))}
        </s-table-body>
      </s-table>

      {/* Cursor pagination controls. */}
      <s-stack direction="inline" gap="base" justifyContent="center">
        <s-button
          icon="chevron-left"
          disabled={!pageInfo.hasPreviousPage || isPaging}
          onClick={() => goToPage("prev")}
        >
          Previous
        </s-button>
        <s-button
          icon="chevron-right"
          disabled={!pageInfo.hasNextPage || isPaging}
          onClick={() => goToPage("next")}
        >
          Next
        </s-button>
      </s-stack>
    </s-stack>
  );
}

/** Returns a callback with stable identity that always calls the latest fn. */
function useStableCallback(fn) {
  const ref = useRef(fn);
  ref.current = fn;
  const [stable] = useState(() => (...args) => ref.current(...args));
  return stable;
}

/* --------------------------- MongoDB reconcile ---------------------------- */

/** Button that re-syncs every Shopify product into MongoDB via /api/reconcile. */
function ReconcileSection() {
  const fetcher = useFetcher();
  const isRunning = fetcher.state !== "idle";
  const data = fetcher.data;

  useMutationToast(fetcher, "MongoDB reconciled");

  const reconcile = () =>
    fetcher.submit(null, { method: "post", action: "/api/reconcile" });

  return (
    <s-section heading="MongoDB sync">
      <s-stack direction="block" gap="base">
        <s-paragraph color="subdued">
          Webhooks keep MongoDB up to date. Reconcile fetches every product from
          Shopify and upserts it, to fill gaps from missed webhooks.
        </s-paragraph>

        {data?.ok === false && (
          <s-banner tone="critical" heading="Reconciliation failed">
            {data.error}
          </s-banner>
        )}
        {data?.ok && (
          <s-banner tone="success" heading="Reconciliation complete">
            Fetched {data.totalFetched} products: {data.upsertedCount} new,{" "}
            {data.modifiedCount} updated
            {data.skippedStale > 0 &&
              `, ${data.skippedStale} skipped (MongoDB already had a newer version)`}
            .
          </s-banner>
        )}

        <s-stack direction="inline">
          <s-button onClick={reconcile} loading={isRunning}>
            Reconcile MongoDB
          </s-button>
        </s-stack>
      </s-stack>
    </s-section>
  );
}

/* ----------------------------- Delete modal ------------------------------- */

/** Confirmation modal. The row's Delete button opens it via commandFor. */
function DeleteProductModal({ product, fetcher }) {
  const isDeleting = fetcher.state !== "idle";

  const confirmDelete = () => {
    if (!product) return;
    fetcher.submit({ intent: "delete", id: product.id }, { method: "post" });
  };

  return (
    <s-modal id="delete-product-modal" heading="Delete product?">
      <s-paragraph>
        Are you sure you want to delete{" "}
        <s-text type="strong">{product?.title ?? "this product"}</s-text>? This
        can&apos;t be undone.
      </s-paragraph>

      <s-button
        slot="primary-action"
        variant="primary"
        tone="critical"
        loading={isDeleting}
        commandFor="delete-product-modal"
        command="--hide"
        onClick={confirmDelete}
      >
        Delete
      </s-button>
      <s-button
        slot="secondary-actions"
        commandFor="delete-product-modal"
        command="--hide"
      >
        Cancel
      </s-button>
    </s-modal>
  );
}

/* -------------------------------------------------------------------------- */
/*                                    Page                                    */
/* -------------------------------------------------------------------------- */

export default function ProductCatalog() {
  const { products, pageInfo, filters, loadError } = useLoaderData();
  const [productToDelete, setProductToDelete] = useState(null);

  // The delete fetcher lives at page level so its result survives the row
  // disappearing from the list after revalidation.
  const deleteFetcher = useFetcher();
  const deleteData =
    deleteFetcher.data?.intent === "delete" ? deleteFetcher.data : null;
  useMutationToast(deleteFetcher, "Product deleted");

  return (
    <s-page heading="Product catalog">
      <CreateProductForm />

      <s-section heading="Products">
        <s-stack direction="block" gap="base">
          <FilterBar filters={filters} />

          {loadError && (
            <s-banner tone="critical" heading="Couldn't load products">
              {loadError}
            </s-banner>
          )}
          {deleteData && !deleteData.ok && (
            <ErrorBanner
              heading="Product couldn't be deleted"
              errors={deleteData.userErrors}
            />
          )}

          <ProductTable
            products={products}
            pageInfo={pageInfo}
            filters={filters}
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
