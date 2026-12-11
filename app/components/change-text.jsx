/* eslint-disable react/prop-types -- small presentational helpers */
/** How a product change is labelled and shown (History and Overview pages). */
import { formatUsd } from "./catalog-ui";

export const SOURCES = {
  app: { label: "This app", tone: "info" },
  // Shopify reports every change, including ones this app made if its report
  // arrives first, so this can't name the editor.
  webhook: { label: "Reported by Shopify", tone: "neutral" },
  sync: { label: "Found by sync", tone: "warning" },
};
export const FIELD_LABELS = {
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

export function formatValue(field, value) {
  if (value === null || value === undefined) return "—";
  if (field === "price" || field === "compareAtPrice") return formatUsd(value);
  if (field === "publishedToOnlineStore") return value ? "Published" : "Not published";
  if (field === "status") return String(value).charAt(0) + String(value).slice(1).toLowerCase();
  return String(value);
}

export function ChangeText({ row }) {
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
