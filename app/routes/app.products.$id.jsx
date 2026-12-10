/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Product page: /app/products/new (create) and /app/products/:id (edit).
 *
 * Laid out like the Shopify admin product page: content on the left,
 * status / Online Store / organization in the aside. Save is the page's
 * primary action.
 *
 * - loader: the product (or nothing for "new") plus shop context
 * - action: save (create or update), publish, unpublish, delete
 *
 * Fields are uncontrolled and read through FormData (Polaris web components
 * are form-associated), which is reliable on React 18.
 */
import { useRef } from "react";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  createProduct,
  deleteProduct,
  errorMessage,
  getProduct,
  getStoreContext,
  parseProductForm,
  setOnlineStorePublication,
  updateProduct,
} from "../shopify-catalog.server";
import {
  DeleteProductModal,
  ErrorBanner,
  OnlineStoreBadge,
  STATUS_LABELS,
  STATUS_TONES,
  StatusSelect,
  WarningBanner,
  errorFor,
  formatDate,
  generalErrors,
  productPath,
  useMutationToast,
  useStableCallback,
} from "../components/catalog-ui";

/** Fields whose errors render inline. Anything else goes in the top banner. */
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
];

const toGid = (id) => `gid://shopify/Product/${id}`;

const success = (intent, extra = {}) => ({
  ok: true,
  intent,
  userErrors: [],
  warnings: [],
  ...extra,
});
const failure = (intent, userErrors) => ({ ok: false, intent, userErrors });
const missing = (intent) =>
  failure(intent, [{ field: null, message: "This product no longer exists in Shopify." }]);

/* -------------------------------------------------------------------------- */
/*                                   Loader                                   */
/* -------------------------------------------------------------------------- */

export const loader = async ({ request, params }) => {
  const { admin, session } = await authenticate.admin(request);
  const context = await getStoreContext(admin, session.shop);
  const base = {
    timezone: context.timezone,
    onlineStoreAvailable: Boolean(context.onlineStorePublicationId),
    product: null,
    notFound: false,
  };

  if (params.id === "new") return base;
  if (!/^\d+$/.test(params.id ?? "")) return { ...base, notFound: true };

  const product = await getProduct(admin, session.shop, toGid(params.id));
  return product ? { ...base, product } : { ...base, notFound: true };
};

/* -------------------------------------------------------------------------- */
/*                                   Action                                   */
/* -------------------------------------------------------------------------- */

async function handleSave(admin, shop, id, formData) {
  // Create
  if (id === "new") {
    const { errors, input } = parseProductForm(formData);
    if (errors.length) return failure("save", errors);
    const result = await createProduct(admin, shop, input);
    if (result.userErrors) return failure("save", result.userErrors);
    return success("save", { ...result, created: true });
  }

  // Update: compare against Shopify's current state, not what the browser
  // says it was, so publish/inventory decisions are always correct.
  const gid = toGid(id);
  const current = await getProduct(admin, shop, gid);
  if (!current) return missing("save");

  const { errors, input } = parseProductForm(formData, { allowArchived: true });
  if (errors.length) return failure("save", errors);

  const result = await updateProduct(admin, shop, gid, input, {
    status: current.status,
    published: current.publishedToOnlineStore === true,
    inventoryQuantity: current.tracked ? String(current.inventoryQuantity ?? "") : "",
  });
  if (result.userErrors) return failure("save", result.userErrors);
  return success("save", result);
}

export const action = async ({ request, params }) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const id = params.id;

  try {
    if (intent === "save") return await handleSave(admin, session.shop, id, formData);
    if (id === "new" || !/^\d+$/.test(id ?? "")) return missing(intent);

    if (intent === "publish" || intent === "unpublish") {
      const result = await setOnlineStorePublication(
        admin,
        session.shop,
        toGid(id),
        intent === "publish",
      );
      return result.userErrors ? failure(intent, result.userErrors) : success(intent, result);
    }

    if (intent === "delete") {
      const result = await deleteProduct(admin, toGid(id));
      return result.userErrors ? failure(intent, result.userErrors) : success(intent, result);
    }

    return failure(intent, [{ field: null, message: `Unknown action "${intent}".` }]);
  } catch (error) {
    return failure(intent, [{ field: null, message: errorMessage(error) }]);
  }
};

/* -------------------------------------------------------------------------- */
/*                                     UI                                     */
/* -------------------------------------------------------------------------- */

function saveMessage(data) {
  const verb = data.created ? "created" : "saved";
  return data.published ? `Product ${verb} and published to Online Store` : `Product ${verb}`;
}

/** Status, Online Store publication and storefront link (aside). */
function StatusSection({ product, data, onlineStoreAvailable, publishFetcher }) {
  const isNew = !product;
  const statusOptions = isNew ? ["ACTIVE", "DRAFT"] : ["ACTIVE", "DRAFT", "ARCHIVED"];
  const publishing = publishFetcher.state !== "idle";
  const published = product?.publishedToOnlineStore;

  return (
    <s-section heading="Status" slot="aside">
      <s-stack direction="block" gap="base">
        <StatusSelect
          label="Status"
          value={product?.status ?? "DRAFT"}
          options={statusOptions}
          error={errorFor(data, "status")}
          details="Saving as Active publishes the product to the Online Store."
        />

        {!isNew && onlineStoreAvailable && (
          <s-stack direction="block" gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text type="strong">Online Store</s-text>
              <OnlineStoreBadge published={published} />
            </s-stack>
            <s-stack direction="inline" gap="small-200">
              <s-button
                variant="secondary"
                loading={publishing}
                onClick={() =>
                  publishFetcher.submit(
                    { intent: published ? "unpublish" : "publish" },
                    { method: "post" },
                  )
                }
              >
                {published ? "Unpublish" : "Publish"}
              </s-button>
              {published && product.storefrontUrl && (
                <s-button
                  variant="tertiary"
                  icon="view"
                  href={product.storefrontUrl}
                  target="_blank"
                >
                  View
                </s-button>
              )}
            </s-stack>
            {published && product.status !== "ACTIVE" && (
              <s-text color="subdued">
                Published, but customers only see Active products.
              </s-text>
            )}
          </s-stack>
        )}

        {!onlineStoreAvailable && (
          <s-text color="subdued">
            The Online Store sales channel isn&apos;t installed, so products
            can&apos;t be published.
          </s-text>
        )}
      </s-stack>
    </s-section>
  );
}

function ProductForm({ product, data, onlineStoreAvailable, publishFetcher }) {
  return (
    <>
      <s-section>
        <s-stack direction="block" gap="base">
          <s-text-field
            label="Title"
            name="title"
            value={product?.title ?? ""}
            placeholder="Short sleeve t-shirt"
            autocomplete="off"
            required
            error={errorFor(data, "title")}
          />
          <s-text-area
            label="Description"
            name="descriptionHtml"
            value={product?.descriptionHtml ?? ""}
            rows={5}
            details="Plain text or HTML, e.g. <p>Soft cotton tee</p>"
            error={errorFor(data, "descriptionHtml")}
          />
        </s-stack>
      </s-section>

      <s-section heading="Media">
        <s-stack direction="block" gap="base">
          {product?.imageUrl && (
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-thumbnail src={product.imageUrl} alt={product.imageAlt || product.title} size="large" />
              <s-text color="subdued">Current featured image</s-text>
            </s-stack>
          )}
          <s-url-field
            label={product?.imageUrl ? "Replace image (URL)" : "Image URL"}
            name="imageUrl"
            value=""
            placeholder="https://example.com/image.jpg"
            autocomplete="off"
            details="A public https:// link to a JPG, PNG, GIF or WEBP. Shopify downloads it in the background, so it can take a few seconds to appear."
            error={errorFor(data, "imageUrl")}
          />
        </s-stack>
      </s-section>

      <s-section heading="Pricing">
        <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
          <s-money-field
            label="Price ($)"
            name="price"
            value={product?.price ?? ""}
            min={0}
            error={errorFor(data, "price")}
          />
          <s-money-field
            label="Compare-at price ($)"
            name="compareAtPrice"
            value={product?.compareAtPrice ?? ""}
            min={0}
            details="Shown struck through. Leave empty for no sale."
            error={errorFor(data, "compareAtPrice")}
          />
        </s-grid>
      </s-section>

      <s-section heading="Inventory">
        <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
          <s-text-field
            label="SKU"
            name="sku"
            value={product?.sku ?? ""}
            placeholder="TEE-001"
            autocomplete="off"
            error={errorFor(data, "sku")}
          />
          <s-number-field
            label="Available quantity"
            name="inventoryQuantity"
            value={product?.tracked ? String(product.inventoryQuantity ?? "") : ""}
            min={0}
            step={1}
            inputMode="numeric"
            placeholder={product && !product.tracked ? "Not tracked" : ""}
            details="At your primary location. Entering a number turns on tracking."
            error={errorFor(data, "inventoryQuantity")}
          />
        </s-grid>
      </s-section>

      <StatusSection
        product={product}
        data={data}
        onlineStoreAvailable={onlineStoreAvailable}
        publishFetcher={publishFetcher}
      />

      <s-section heading="Organization" slot="aside">
        <s-stack direction="block" gap="base">
          <s-text-field
            label="Product type"
            name="productType"
            value={product?.productType ?? ""}
            placeholder="T-shirts"
            autocomplete="off"
            error={errorFor(data, "productType")}
          />
          <s-text-field
            label="Vendor"
            name="vendor"
            value={product?.vendor ?? ""}
            placeholder="Your brand"
            autocomplete="off"
            error={errorFor(data, "vendor")}
          />
        </s-stack>
      </s-section>
    </>
  );
}

function NotFound() {
  const navigate = useNavigate();
  return (
    <s-page heading="Product not found">
      <s-link slot="breadcrumb-actions" href="/app">Products</s-link>
      <s-section>
        <s-stack direction="block" gap="base">
          <s-paragraph>
            This product doesn&apos;t exist. It may have been deleted in Shopify.
          </s-paragraph>
          <s-stack direction="inline">
            <s-button onClick={() => navigate("/app")}>Back to products</s-button>
          </s-stack>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export default function ProductPage() {
  const { product, notFound, timezone, onlineStoreAvailable } = useLoaderData();
  const navigate = useNavigate();
  const formElement = useRef(null);

  const saveFetcher = useFetcher();
  const publishFetcher = useFetcher();
  const deleteFetcher = useFetcher();

  const isNew = !product;
  const saving = saveFetcher.state !== "idle";
  const saveData = saveFetcher.data?.intent === "save" ? saveFetcher.data : null;

  // After creating, open the new product's page.
  const afterSave = useStableCallback((data) => {
    if (data.created && data.product?.id) {
      navigate(productPath(data.product.id), { replace: true });
    }
  });
  useMutationToast(saveFetcher, saveMessage, afterSave);
  useMutationToast(publishFetcher, (d) =>
    d.published ? "Published to Online Store" : "Removed from Online Store",
  );
  const afterDelete = useStableCallback(() => navigate("/app"));
  useMutationToast(deleteFetcher, "Product deleted", afterDelete);

  if (notFound) return <NotFound />;

  const save = () => formElement.current?.requestSubmit();
  const otherErrors = [publishFetcher.data, deleteFetcher.data].find((d) => d && !d.ok);

  return (
    <saveFetcher.Form method="post" ref={formElement}>
      <input type="hidden" name="intent" value="save" />

      <s-page heading={isNew ? "Add product" : product.title} inlineSize="base">
        <s-link slot="breadcrumb-actions" href="/app">Products</s-link>
        {product && (
          <s-badge slot="accessory" tone={STATUS_TONES[product.status] ?? "neutral"}>
            {STATUS_LABELS[product.status] ?? product.status}
          </s-badge>
        )}

        <s-button slot="primary-action" variant="primary" loading={saving} onClick={save}>
          Save
        </s-button>
        {!isNew && (
          <s-button
            slot="secondary-actions"
            tone="critical"
            commandFor="delete-product-modal"
            command="--show"
          >
            Delete
          </s-button>
        )}

        <s-stack direction="block" gap="base">
          <ErrorBanner
            heading={isNew ? "Product couldn't be created" : "Product couldn't be saved"}
            errors={generalErrors(saveData, FORM_FIELDS)}
          />
          {saveData && !saveData.ok && generalErrors(saveData, FORM_FIELDS).length === 0 && (
            <s-banner tone="critical" heading="Fix the highlighted fields" />
          )}
          <WarningBanner
            heading="Saved, but some steps didn't finish"
            warnings={saveData?.ok ? saveData.warnings : null}
          />
          <ErrorBanner heading="That didn't work" errors={otherErrors?.userErrors} />
        </s-stack>

        {/* Remount after each successful save so fields show what Shopify stored. */}
        <ProductForm
          key={product?.updatedAt ?? "new"}
          product={product}
          data={saveData}
          onlineStoreAvailable={onlineStoreAvailable}
          publishFetcher={publishFetcher}
        />

        {product && (
          <s-section slot="aside" heading="Details">
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">Handle: {product.handle}</s-text>
              <s-text color="subdued">
                Last updated: {formatDate(product.updatedAt, timezone)}
              </s-text>
            </s-stack>
          </s-section>
        )}
      </s-page>

      <DeleteProductModal product={product} fetcher={deleteFetcher} />
    </saveFetcher.Form>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
