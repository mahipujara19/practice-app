#!/usr/bin/env node
/* eslint-env node */
/**
 * Bulk product upload for the Shopify Admin GraphQL API.
 *
 * Reads a CSV or JSON file, turns each row into a `productCreate` call, then
 * sets price / compare-at price / SKU on the new product's default variant
 * with `productVariantsBulkUpdate`.
 *
 * Usage:
 *   node scripts/bulk-upload.mjs <file.csv|file.json> [--dry-run] [--limit N] [--out results.json]
 *
 *   --dry-run   Validate every row and print the GraphQL payloads. Makes no API
 *               calls and doesn't need credentials.
 *   --limit N   Only process the first N rows (handy for a test run).
 *   --out PATH  Write a JSON report of every row's result to PATH.
 *
 * Environment (read from .env in the project root, or from the shell):
 *   SHOPIFY_STORE          your-store.myshopify.com
 *   SHOPIFY_ACCESS_TOKEN   Admin API access token (shpat_...) with write_products
 *   SHOPIFY_API_VERSION    optional, defaults to 2026-10
 *
 * Input columns (CSV header or JSON keys). Only `title` is required:
 *   title, handle, status (ACTIVE|DRAFT|ARCHIVED, default DRAFT), productType,
 *   vendor, descriptionHtml, tags (comma- or semicolon-separated in CSV, or an
 *   array in JSON), price, compareAtPrice, sku
 *
 * Exit code is 1 if any row failed validation or was rejected by Shopify.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parseArgs } from "node:util";

/* -------------------------------------------------------------------------- */
/*                                   Config                                   */
/* -------------------------------------------------------------------------- */

const DEFAULT_API_VERSION = "2026-10";
const STATUSES = ["ACTIVE", "DRAFT", "ARCHIVED"];
const MONEY_RE = /^\d+(\.\d{1,2})?$/;
const MAX_RETRIES = 5;

/* -------------------------------------------------------------------------- */
/*                             GraphQL operations                             */
/* -------------------------------------------------------------------------- */

const PRODUCT_CREATE = /* GraphQL */ `
  mutation BulkUploadProductCreate($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product {
        id
        handle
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
  }
`;

const VARIANT_UPDATE = /* GraphQL */ `
  mutation BulkUploadVariantUpdate(
    $productId: ID!
    $variants: [ProductVariantsBulkInput!]!
  ) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants {
        id
        price
        compareAtPrice
        sku
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/* -------------------------------------------------------------------------- */
/*                                  Logging                                   */
/* -------------------------------------------------------------------------- */

const log = {
  info: (msg) => console.log(msg),
  ok: (msg) => console.log(`  ✔ ${msg}`),
  warn: (msg) => console.warn(`  ⚠ ${msg}`),
  error: (msg) => console.error(`  ✖ ${msg}`),
};

/** Print userErrors as "field.path: message" lines. */
function logUserErrors(prefix, userErrors) {
  for (const { field, message } of userErrors) {
    const where = field?.length ? `${field.join(".")}: ` : "";
    log.error(`${prefix} ${where}${message}`);
  }
}

/* -------------------------------------------------------------------------- */
/*                                Input parsing                               */
/* -------------------------------------------------------------------------- */

/**
 * Minimal RFC 4180 CSV parser: handles quoted fields, escaped quotes (""),
 * commas and newlines inside quotes, CRLF line endings and a UTF-8 BOM.
 * Returns an array of objects keyed by the header row.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // strip UTF-8 BOM

  for (let i = 0; i < src.length; i++) {
    const char = src[i];

    if (inQuotes) {
      if (char === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (inQuotes) throw new Error("CSV ends inside a quoted field.");
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => cell.trim() !== ""));
  if (nonEmpty.length === 0) return [];

  const headers = nonEmpty[0].map((h) => h.trim());
  return nonEmpty
    .slice(1)
    .map((cells) =>
      Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ""])),
    );
}

/** Load rows from a .csv or .json file. JSON must be an array of objects. */
function loadRows(filePath) {
  const text = readFileSync(filePath, "utf8");
  const ext = extname(filePath).toLowerCase();

  if (ext === ".csv") return parseCsv(text);
  if (ext === ".json") {
    const data = JSON.parse(text);
    if (!Array.isArray(data)) {
      throw new Error("JSON input must be an array of product objects.");
    }
    return data;
  }
  throw new Error(`Unsupported file type "${ext}". Use .csv or .json.`);
}

/* -------------------------------------------------------------------------- */
/*                           Row → GraphQL mapping                            */
/* -------------------------------------------------------------------------- */

const str = (value) => (value == null ? "" : String(value).trim());

function parseTags(value) {
  if (Array.isArray(value)) return value.map(str).filter(Boolean);
  return str(value)
    .split(/[;,]/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/**
 * Validate one row and build the mutation inputs for it.
 * Returns { errors, product, variant } where `variant` is null when there's
 * nothing to set on the default variant.
 */
function mapRow(row) {
  const errors = [];

  const title = str(row.title);
  const handle = str(row.handle);
  const status = str(row.status).toUpperCase() || "DRAFT";
  const price = str(row.price);
  const compareAtPrice = str(row.compareAtPrice);
  const sku = str(row.sku);

  if (!title) errors.push("title is required");
  if (title.length > 255) errors.push("title must be 255 characters or fewer");
  if (handle && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(handle)) {
    errors.push(`handle "${handle}" must be lowercase letters, numbers and hyphens`);
  }
  if (!STATUSES.includes(status)) {
    errors.push(`status "${row.status}" must be one of ${STATUSES.join(", ")}`);
  }
  if (price && !MONEY_RE.test(price)) {
    errors.push(`price "${price}" must be a plain amount like 19.99`);
  }
  if (compareAtPrice && !MONEY_RE.test(compareAtPrice)) {
    errors.push(`compareAtPrice "${compareAtPrice}" must be a plain amount like 29.99`);
  }
  if (price && compareAtPrice && Number(compareAtPrice) <= Number(price)) {
    errors.push("compareAtPrice must be higher than price");
  }

  // ProductCreateInput: only include fields that have a value.
  const product = { title, status };
  if (handle) product.handle = handle;
  if (str(row.productType)) product.productType = str(row.productType);
  if (str(row.vendor)) product.vendor = str(row.vendor);
  if (str(row.descriptionHtml)) product.descriptionHtml = str(row.descriptionHtml);
  const tags = parseTags(row.tags);
  if (tags.length) product.tags = tags;

  // ProductVariantsBulkInput (minus `id`, which comes from productCreate).
  const variant = {};
  if (price) variant.price = price;
  if (compareAtPrice) variant.compareAtPrice = compareAtPrice;
  if (sku) variant.inventoryItem = { sku };

  return {
    errors,
    product,
    variant: Object.keys(variant).length ? variant : null,
  };
}

/* -------------------------------------------------------------------------- */
/*                               Shopify client                               */
/* -------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Create a GraphQL client for the Admin API. Retries on throttling (HTTP 429
 * or a THROTTLED GraphQL error) and on 5xx/network errors with backoff.
 * Throws on anything else that isn't a usable response.
 */
function createClient({ store, token, apiVersion }) {
  const endpoint = `https://${store}/admin/api/${apiVersion}/graphql.json`;

  return async function graphql(query, variables) {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": token,
          },
          body: JSON.stringify({ query, variables }),
        });
      } catch (error) {
        if (attempt >= MAX_RETRIES) throw error;
        await sleep(1000 * attempt);
        continue;
      }

      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < MAX_RETRIES) {
        const retryAfter = Number(response.headers.get("Retry-After")) || attempt;
        await sleep(retryAfter * 1000);
        continue;
      }
      if (!response.ok) {
        const body = await response.text();
        throw new Error(`HTTP ${response.status} from Shopify: ${body.slice(0, 300)}`);
      }

      const json = await response.json();
      const throttled = json.errors?.some((e) => e.extensions?.code === "THROTTLED");
      if (throttled && attempt < MAX_RETRIES) {
        await sleep(waitForCost(json.extensions?.cost));
        continue;
      }
      if (json.errors?.length) {
        throw new Error(json.errors.map((e) => e.message).join("; "));
      }
      return json.data;
    }
  };
}

/** How long to wait for enough query cost to refill after a THROTTLED error. */
function waitForCost(cost) {
  const status = cost?.throttleStatus;
  if (!status) return 2000;
  const needed = (cost.requestedQueryCost ?? 0) - status.currentlyAvailable;
  return Math.max(1000, Math.ceil((needed / status.restoreRate) * 1000));
}

/* -------------------------------------------------------------------------- */
/*                                 Row runner                                 */
/* -------------------------------------------------------------------------- */

/**
 * Create one product (and update its default variant if needed).
 * Returns a result object for the report; never throws.
 */
async function uploadRow(graphql, { product, variant }) {
  try {
    const created = await graphql(PRODUCT_CREATE, { product });
    const payload = created?.productCreate;
    const userErrors = payload?.userErrors ?? [];

    if (userErrors.length || !payload?.product) {
      return {
        status: "failed",
        step: "productCreate",
        userErrors: userErrors.length
          ? userErrors
          : [{ field: null, message: "productCreate returned no product" }],
      };
    }

    const { id, handle } = payload.product;
    const variantId = payload.product.variants?.nodes?.[0]?.id;
    if (!variant) return { status: "created", productId: id, handle };

    if (!variantId) {
      return {
        status: "partial",
        productId: id,
        handle,
        step: "productVariantsBulkUpdate",
        userErrors: [{ field: null, message: "product has no default variant" }],
      };
    }

    const updated = await graphql(VARIANT_UPDATE, {
      productId: id,
      variants: [{ id: variantId, ...variant }],
    });
    const variantErrors = updated?.productVariantsBulkUpdate?.userErrors ?? [];
    if (variantErrors.length) {
      return {
        status: "partial",
        productId: id,
        handle,
        step: "productVariantsBulkUpdate",
        userErrors: variantErrors,
      };
    }
    return { status: "created", productId: id, handle };
  } catch (error) {
    return {
      status: "failed",
      step: "request",
      userErrors: [{ field: null, message: error.message }],
    };
  }
}

/* -------------------------------------------------------------------------- */
/*                                    Main                                    */
/* -------------------------------------------------------------------------- */

function parseCli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      limit: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length !== 1) {
    console.log(
      "Usage: node scripts/bulk-upload.mjs <file.csv|file.json> [--dry-run] [--limit N] [--out results.json]",
    );
    process.exit(values.help ? 0 : 1);
  }

  const limit = values.limit ? Number.parseInt(values.limit, 10) : null;
  if (values.limit && !(limit > 0)) {
    throw new Error("--limit must be a positive whole number.");
  }

  return {
    file: resolve(positionals[0]),
    dryRun: values["dry-run"],
    limit,
    out: values.out ? resolve(values.out) : null,
  };
}

function loadConfig() {
  const envPath = resolve(".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);

  const store = str(process.env.SHOPIFY_STORE)
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const token = str(process.env.SHOPIFY_ACCESS_TOKEN);
  const apiVersion = str(process.env.SHOPIFY_API_VERSION) || DEFAULT_API_VERSION;

  return { store, token, apiVersion };
}

async function main() {
  const cli = parseCli();
  const config = loadConfig();

  if (!cli.dryRun) {
    const missing = ["SHOPIFY_STORE", "SHOPIFY_ACCESS_TOKEN"].filter(
      (key) => !str(process.env[key]),
    );
    if (missing.length) {
      throw new Error(`Missing ${missing.join(" and ")} (set them in .env).`);
    }
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(config.store)) {
      throw new Error(`SHOPIFY_STORE must look like your-store.myshopify.com, got "${config.store}".`);
    }
  }

  let rows = loadRows(cli.file);
  if (cli.limit) rows = rows.slice(0, cli.limit);

  log.info(
    `${cli.dryRun ? "[DRY RUN] " : ""}${rows.length} row(s) from ${cli.file}` +
      (cli.dryRun ? "" : ` → ${config.store} (API ${config.apiVersion})`),
  );

  const graphql = cli.dryRun ? null : createClient(config);
  const results = [];
  const seenHandles = new Set();

  for (const [index, row] of rows.entries()) {
    // Row numbers match the spreadsheet: header is row 1, so data starts at 2.
    const rowNumber = index + 2;
    const mapped = mapRow(row);
    const label = `Row ${rowNumber} "${mapped.product.title || "(no title)"}"`;

    if (mapped.product.handle) {
      if (seenHandles.has(mapped.product.handle)) {
        mapped.errors.push(`handle "${mapped.product.handle}" is used by an earlier row`);
      }
      seenHandles.add(mapped.product.handle);
    }

    log.info(`\n${label}`);

    if (mapped.errors.length) {
      mapped.errors.forEach((e) => log.error(e));
      results.push({ row: rowNumber, title: mapped.product.title, status: "invalid", errors: mapped.errors });
      continue;
    }

    if (cli.dryRun) {
      log.info(`  productCreate variables:\n${indent(JSON.stringify({ product: mapped.product }, null, 2))}`);
      if (mapped.variant) {
        const variants = [{ id: "<default variant id from productCreate>", ...mapped.variant }];
        log.info(
          `  productVariantsBulkUpdate variables:\n${indent(
            JSON.stringify({ productId: "<new product id>", variants }, null, 2),
          )}`,
        );
      }
      log.ok("valid");
      results.push({ row: rowNumber, title: mapped.product.title, status: "valid" });
      continue;
    }

    const result = await uploadRow(graphql, mapped);
    results.push({ row: rowNumber, title: mapped.product.title, ...result });

    if (result.status === "created") {
      log.ok(`created ${result.productId} (${result.handle})`);
    } else if (result.status === "partial") {
      log.warn(`created ${result.productId}, but ${result.step} failed:`);
      logUserErrors("   ", result.userErrors);
    } else {
      log.error(`${result.step} failed:`);
      logUserErrors("   ", result.userErrors);
    }
  }

  printSummary(results, cli.dryRun);

  if (cli.out) {
    writeFileSync(cli.out, JSON.stringify(results, null, 2));
    log.info(`Report written to ${cli.out}`);
  }

  const hasFailures = results.some((r) => ["invalid", "failed", "partial"].includes(r.status));
  process.exitCode = hasFailures ? 1 : 0;
}

function indent(text, spaces = 4) {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => pad + line)
    .join("\n");
}

function printSummary(results, dryRun) {
  const count = (status) => results.filter((r) => r.status === status).length;
  log.info("\n──────── Summary ────────");
  if (dryRun) {
    log.info(`Valid:   ${count("valid")}`);
    log.info(`Invalid: ${count("invalid")}`);
    log.info("Dry run: nothing was sent to Shopify.");
  } else {
    log.info(`Created:          ${count("created")}`);
    log.info(`Created, partial: ${count("partial")}  (variant price/SKU not set)`);
    log.info(`Failed:           ${count("failed")}`);
    log.info(`Invalid (skipped): ${count("invalid")}`);
  }
}

main().catch((error) => {
  console.error(`\nError: ${error.message}`);
  process.exitCode = 1;
});
