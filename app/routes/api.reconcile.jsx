import { authenticate } from "../shopify.server";
import {
  connectMongo,
  markMissingProductsDeleted,
  Product,
  productFromCatalog,
  productUpsertOp,
} from "../db.mongo.server";
import {
  PRODUCTS_PAGE_QUERY,
  errorMessage,
  flattenProduct,
  getStoreContext,
  publicationVariables,
} from "../shopify-catalog.server";

/**
 * POST /api/reconcile
 *
 * Fetches every product from Shopify with cursor pagination (title, handle,
 * description, type, vendor, status, featured image, first variant's price /
 * compare-at / SKU / inventory, and Online Store publication state) and
 * bulk-upserts each page into MongoDB. Called from the "Reconcile MongoDB"
 * button on /app (embedded, so authenticate.admin uses the session token).
 *
 * Returns { ok, totalFetched, upsertedCount, modifiedCount, skippedStale, deletedCount }.
 * skippedStale counts products where MongoDB already had a newer version
 * (e.g. a webhook landed mid-run); those aren't overwritten. deletedCount
 * counts MongoDB products no longer in Shopify (missed products/delete
 * webhooks); they're marked deleted, not removed.
 *
 * No loader: reconciliation writes data, so it's POST-only.
 */

const PAGE_SIZE = 100;

/** Write one page; stale-version conflicts are counted, not thrown. */
async function upsertPage(products, shop, syncedAt) {
  const ops = products.map((p) => productUpsertOp(productFromCatalog(p, shop), syncedAt));
  try {
    const result = await Product.bulkWrite(ops, { ordered: false });
    return { upserted: result.upsertedCount, modified: result.modifiedCount, stale: 0 };
  } catch (error) {
    // ordered:false runs every op; only duplicate-key (stale) errors are expected.
    const writeErrors = error.writeErrors ?? [];
    const onlyStale =
      writeErrors.length > 0 && writeErrors.every((e) => e.code === 11000);
    if (!onlyStale) throw error;
    return {
      upserted: error.result?.upsertedCount ?? 0,
      modified: error.result?.modifiedCount ?? 0,
      stale: writeErrors.length,
    };
  }
}

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);

  try {
    await connectMongo();
    const context = await getStoreContext(admin, session.shop);

    const syncedAt = new Date();
    const totals = {
      totalFetched: 0,
      upsertedCount: 0,
      modifiedCount: 0,
      skippedStale: 0,
      deletedCount: 0,
    };
    const seenIds = new Set();
    let after = null;

    do {
      const response = await admin.graphql(PRODUCTS_PAGE_QUERY, {
        variables: { first: PAGE_SIZE, after, ...publicationVariables(context) },
      });
      const json = await response.json();
      if (json.errors?.length) {
        throw new Error(json.errors.map((e) => e.message).join("; "));
      }

      const { nodes, pageInfo } = json.data.products;
      if (nodes.length) {
        nodes.forEach((node) => seenIds.add(node.id));
        const page = await upsertPage(nodes.map(flattenProduct), session.shop, syncedAt);
        totals.totalFetched += nodes.length;
        totals.upsertedCount += page.upserted;
        totals.modifiedCount += page.modified;
        totals.skippedStale += page.stale;
      }
      after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (after);

    // Only after a complete pass: anything not seen is gone from Shopify.
    totals.deletedCount = await markMissingProductsDeleted(session.shop, seenIds);

    return { ok: true, ...totals };
  } catch (error) {
    console.error("[reconcile] failed", error);
    return Response.json(
      { ok: false, error: errorMessage(error) || "Reconciliation failed." },
      { status: 500 },
    );
  }
};
