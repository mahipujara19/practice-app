import { authenticate } from "../shopify.server";
import {
  connectMongo,
  Product,
  productFromGraphql,
  productUpsertOp,
} from "../db.mongo.server";

/**
 * POST /api/reconcile
 *
 * Fetches every product from Shopify with cursor pagination and upserts each
 * one into MongoDB. Called from the "Reconcile MongoDB" button on /app
 * (embedded, so authenticate.admin uses the session token).
 *
 * Returns { totalFetched, upsertedCount, modifiedCount, skippedStale }.
 * skippedStale counts products where MongoDB already had a newer version
 * (e.g. a webhook landed while this was running); those aren't overwritten.
 *
 * No loader: reconciliation writes data, so it's POST-only.
 */

const PAGE_SIZE = 100;

const PRODUCTS_QUERY = `#graphql
  query ReconcileProducts($first: Int!, $after: String) {
    products(first: $first, after: $after) {
      nodes {
        id
        title
        handle
        status
        updatedAt
        variants(first: 1) {
          nodes {
            price
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }`;

/** Write one page of products; stale-version conflicts are counted, not thrown. */
async function upsertPage(nodes, syncedAt) {
  const ops = nodes.map((node) => productUpsertOp(productFromGraphql(node), syncedAt));
  try {
    const result = await Product.bulkWrite(ops, { ordered: false });
    return {
      upserted: result.upsertedCount,
      modified: result.modifiedCount,
      stale: 0,
    };
  } catch (error) {
    // With ordered:false every op runs; only duplicate-key (stale) errors are expected.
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
  const { admin } = await authenticate.admin(request);

  try {
    await connectMongo();

    const syncedAt = new Date();
    const totals = { totalFetched: 0, upsertedCount: 0, modifiedCount: 0, skippedStale: 0 };
    let after = null;

    do {
      const response = await admin.graphql(PRODUCTS_QUERY, {
        variables: { first: PAGE_SIZE, after },
      });
      const json = await response.json();
      if (json.errors?.length) {
        throw new Error(json.errors.map((e) => e.message).join("; "));
      }

      const { nodes, pageInfo } = json.data.products;
      if (nodes.length) {
        const page = await upsertPage(nodes, syncedAt);
        totals.totalFetched += nodes.length;
        totals.upsertedCount += page.upserted;
        totals.modifiedCount += page.modified;
        totals.skippedStale += page.stale;
      }
      after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (after);

    return { ok: true, ...totals };
  } catch (error) {
    console.error("[reconcile] failed", error);
    return Response.json(
      { ok: false, error: error.message || "Reconciliation failed." },
      { status: 500 },
    );
  }
};
