/**
 * Import products from CSV.
 *
 * Accepts this app's template and Shopify's own product export (one row per
 * product is used: later rows with the same Handle and no Title are extra
 * variants/images and are skipped). Every row is validated with the same
 * rules as the product form (parseProductForm) and created with the same
 * createProduct sequence, so imported products are published, stocked and
 * mirrored to MongoDB exactly like ones made in the editor.
 */
import { createProduct, errorMessage, getProduct, parseProductForm, run } from "./shopify-catalog.server";
import { upsertProductSnapshot } from "./db.mongo.server";

export const MAX_IMPORT_ROWS = 200;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
export const IMPORT_BATCH = 5; // rows created per request (keeps each request short)

/** Our column -> accepted header names (lower-cased, spaces/underscores ignored). */
const COLUMNS = {
  title: ["title", "name", "product title"],
  handle: ["handle", "url handle"],
  descriptionHtml: ["descriptionhtml", "description", "body (html)", "body html", "body"],
  productType: ["producttype", "type", "product type", "product category"],
  vendor: ["vendor", "brand"],
  status: ["status"],
  price: ["price", "variant price"],
  compareAtPrice: ["compareatprice", "compare at price", "variant compare at price"],
  sku: ["sku", "variant sku"],
  inventoryQuantity: ["inventoryquantity", "inventory", "quantity", "qty", "stock", "variant inventory qty", "inventory quantity"],
  imageUrl: ["imageurl", "image", "image url", "image src"],
};
const norm = (h) => h.toLowerCase().replace(/[\s_-]+/g, " ").trim();
const HEADER_LOOKUP = new Map(
  Object.entries(COLUMNS).flatMap(([key, names]) => names.map((n) => [norm(n).replace(/ /g, ""), key])),
);

export const TEMPLATE_HEADER = ["title", "status", "price", "compareAtPrice", "sku", "inventoryQuantity", "productType", "vendor", "imageUrl", "description"];

/** RFC 4180 CSV → array of rows (arrays of strings). Handles quotes, "" and CRLF. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const STATUS_WORDS = { active: "ACTIVE", draft: "DRAFT", archived: "ARCHIVED", true: "ACTIVE", false: "DRAFT" };

/** Map a CSV to product inputs. Returns { rows, unknownColumns, error }. */
export function readImportCsv(text) {
  if (!text || !text.trim()) return { rows: [], error: "The file is empty." };
  if (text.length > MAX_IMPORT_BYTES) return { rows: [], error: "The file is larger than 2 MB." };
  const table = parseCsv(text);
  if (table.length < 2) return { rows: [], error: "Add a header row and at least one product." };

  const header = table[0].map((h) => HEADER_LOOKUP.get(norm(h).replace(/ /g, "")) ?? null);
  if (!header.includes("title")) {
    return { rows: [], error: 'No "title" column found. Download the template to see the expected columns.' };
  }
  const unknownColumns = table[0].filter((h, i) => !header[i] && h.trim()).slice(0, 10);

  const rows = [];
  const handlesSeen = new Set();
  for (let r = 1; r < table.length; r += 1) {
    const values = {};
    header.forEach((key, i) => {
      if (key && values[key] === undefined) values[key] = (table[r][i] ?? "").trim();
    });
    // Shopify exports: extra rows for variants/images have a handle but no title.
    if (!values.title && values.handle && handlesSeen.has(values.handle)) continue;
    if (values.handle) handlesSeen.add(values.handle);
    rows.push({ line: r + 1, values });
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    return { rows: [], error: `This file has ${rows.length} products. Import up to ${MAX_IMPORT_ROWS} at a time.` };
  }
  return { rows, unknownColumns, error: null };
}

function toFormData(values) {
  const fd = new FormData();
  const status = STATUS_WORDS[(values.status || "").toLowerCase()] ?? (values.status || "DRAFT").toUpperCase();
  const set = (k, v) => fd.set(k, v ?? "");
  set("title", values.title);
  set("descriptionHtml", values.descriptionHtml);
  set("productType", values.productType);
  set("vendor", values.vendor);
  set("status", status);
  set("price", (values.price || "").replace(/^[$£€]/, "").replace(/,/g, ""));
  set("compareAtPrice", (values.compareAtPrice || "").replace(/^[$£€]/, "").replace(/,/g, ""));
  set("sku", values.sku);
  set("inventoryQuantity", values.inventoryQuantity);
  if (values.imageUrl) {
    set("imageMode", "url");
    set("imageUrl", values.imageUrl);
  }
  return fd;
}

/** Validate one row with the product form's rules. */
export function validateRow(values) {
  const { errors, input } = parseProductForm(toFormData(values));
  // Plain-text descriptions become paragraphs, like the editor's text mode.
  if (input.descriptionHtml && !/<[a-z][\s\S]*>/i.test(input.descriptionHtml)) {
    input.descriptionHtml = input.descriptionHtml
      .split(/\n{2,}/)
      .map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>`)
      .join("");
  }
  return { errors: errors.map((e) => e.message), input };
}

const EXISTING_TITLES = `#graphql
  query ImportExistingTitles($query: String!) {
    products(first: 100, query: $query) { nodes { title } }
  }`;

/** Titles (lower-cased) of products that already exist in the store. */
export async function findExistingTitles(admin, titles) {
  const found = new Set();
  const unique = [...new Set(titles.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 20) {
    const chunk = unique.slice(i, i + 20);
    const query = chunk.map((t) => `title:"${t.replace(/["\\]/g, " ")}"`).join(" OR ");
    const { data } = await run(admin, EXISTING_TITLES, { query });
    for (const node of data?.products?.nodes ?? []) found.add(node.title.trim().toLowerCase());
  }
  return found;
}

/**
 * Preview: every row with its outcome before anything is created.
 * status: "ready" | "invalid" | "duplicate".
 */
export async function previewImport(admin, text) {
  const { rows, unknownColumns, error } = readImportCsv(text);
  if (error) return { error, rows: [] };
  const existing = await findExistingTitles(admin, rows.map((r) => r.values.title));
  const inFile = new Set();
  const preview = rows.map(({ line, values }) => {
    const { errors, input } = validateRow(values);
    const key = (values.title || "").toLowerCase();
    let status = errors.length ? "invalid" : "ready";
    const notes = [...errors];
    if (!errors.length && existing.has(key)) {
      status = "duplicate";
      notes.push("A product with this title already exists. It will be skipped.");
    } else if (!errors.length && inFile.has(key)) {
      status = "duplicate";
      notes.push("Same title as an earlier row. It will be skipped.");
    }
    inFile.add(key);
    return {
      line,
      title: values.title || "(no title)",
      status: input.status,
      price: input.price,
      inventoryQuantity: input.inventoryQuantity,
      hasImage: Boolean(input.image),
      outcome: status,
      notes,
    };
  });
  return { error: null, rows: preview, unknownColumns };
}

/** Create the given rows (by line number). Returns one result per row. */
export async function importRows(admin, shop, text, lines) {
  const { rows, error } = readImportCsv(text);
  if (error) return [{ line: null, ok: false, message: error }];
  const wanted = new Set(lines.map(Number));
  const results = [];
  for (const { line, values } of rows.filter((r) => wanted.has(r.line))) {
    const { errors, input } = validateRow(values);
    if (errors.length) {
      results.push({ line, ok: false, message: errors.join(" ") });
      continue;
    }
    try {
      const created = await createProduct(admin, shop, input);
      if (created.userErrors) {
        results.push({ line, ok: false, message: created.userErrors.map((e) => e.message).join(" ") });
        continue;
      }
      try {
        const product = await getProduct(admin, shop, created.product.id);
        if (product) await upsertProductSnapshot(shop, product);
      } catch (mirrorError) {
        console.warn(`[import] ${shop}: couldn't mirror ${created.product.id}: ${errorMessage(mirrorError)}`);
      }
      results.push({
        line,
        ok: true,
        id: created.product.id,
        published: Boolean(created.published),
        warnings: created.warnings ?? [],
      });
    } catch (err) {
      results.push({ line, ok: false, message: errorMessage(err) });
    }
  }
  return results;
}
