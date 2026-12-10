/**
 * Full Shopify → MongoDB sync for one shop.
 *
 * Used by POST /api/reconcile ("Sync now") and by the products page loader,
 * which starts a silent background sync when MongoDB is empty or the last
 * sync is more than 5 minutes old.
 *
 * Only products whose data actually changed are written (reconcileBatch), so
 * a sync of an unchanged catalog does zero writes and logs nothing.
 */
import {
  connectMongo,
  getSyncSummary,
  markMissingProductsDeleted,
  reconcileBatch,
  recordSync,
  recordSyncError,
} from "./db.mongo.server";
import {
  PRODUCTS_PAGE_QUERY,
  errorMessage,
  flattenProduct,
  getStoreContext,
  publicationVariables,
} from "./shopify-catalog.server";

const PAGE_SIZE = 100;
export const AUTO_SYNC_AFTER_MS = 5 * 60 * 1000;

// One sync per shop at a time (per server process).
const running = new Map(); // shop -> Promise

/**
 * Fetch every product (cursor pagination) and write changes to MongoDB.
 * Returns { totalFetched, upsertedCount, modifiedCount, deletedCount,
 * skippedStale, unchanged }.
 */
async function runSync(admin, shop) {
  await connectMongo();
  const context = await getStoreContext(admin, shop);
  const syncedAt = new Date();
  const totals = {
    totalFetched: 0,
    upsertedCount: 0,
    modifiedCount: 0,
    deletedCount: 0,
    skippedStale: 0,
  };
  const seenIds = new Set();
  let after = null;

  do {
    const response = await admin.graphql(PRODUCTS_PAGE_QUERY, {
      // variantsFirst: 1 keeps the query cost low; product totals cover the rest.
      variables: { first: PAGE_SIZE, after, variantsFirst: 1, ...publicationVariables(context) },
    });
    const json = await response.json();
    if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));

    const { nodes, pageInfo } = json.data.products;
    if (nodes.length) {
      nodes.forEach((node) => seenIds.add(node.id));
      const page = await reconcileBatch(shop, nodes.map(flattenProduct), syncedAt);
      totals.totalFetched += nodes.length;
      totals.upsertedCount += page.upserted;
      totals.modifiedCount += page.modified;
      totals.skippedStale += page.stale;
    }
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);

  // Only after a complete pass: anything not seen is gone from Shopify.
  totals.deletedCount = await markMissingProductsDeleted(shop, seenIds);

  const changed = totals.upsertedCount + totals.modifiedCount + totals.deletedCount > 0;
  await recordSync(shop, totals, { changed });
  if (changed) {
    console.log(
      `[sync] ${shop}: ${totals.upsertedCount} added, ${totals.modifiedCount} updated, ` +
        `${totals.deletedCount} marked deleted (${totals.totalFetched} checked)`,
    );
  }
  return { ...totals, unchanged: !changed };
}

/** Run a full sync, or join the one already running for this shop. */
export function syncShop(admin, shop) {
  if (running.has(shop)) return running.get(shop);
  const promise = runSync(admin, shop)
    .catch(async (error) => {
      await recordSyncError(shop, errorMessage(error)).catch(() => {});
      throw error;
    })
    .finally(() => running.delete(shop));
  running.set(shop, promise);
  return promise;
}

export const isSyncRunning = (shop) => running.has(shop);

/**
 * Sync health for the page, starting a background sync if MongoDB is empty
 * or stale. Never throws: if MongoDB is unreachable, returns { available: false }.
 */
export async function getSyncHealth(admin, shop) {
  try {
    const summary = await getSyncSummary(shop);
    const age = summary.lastSyncedAt ? Date.now() - new Date(summary.lastSyncedAt).getTime() : Infinity;
    if ((summary.count === 0 || age > AUTO_SYNC_AFTER_MS) && !isSyncRunning(shop)) {
      // Fire and forget: the page doesn't wait for it.
      syncShop(admin, shop).catch((error) =>
        console.error(`[sync] ${shop}: background sync failed`, errorMessage(error)),
      );
    }
    return { available: true, ...summary, syncing: isSyncRunning(shop) };
  } catch (error) {
    return { available: false, error: errorMessage(error), syncing: false };
  }
}
