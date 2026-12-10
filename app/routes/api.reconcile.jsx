import { authenticate } from "../shopify.server";
import { syncShop } from "../sync.server";
import { errorMessage } from "../shopify-catalog.server";

/**
 * POST /api/reconcile  ("Sync now" on the products page)
 *
 * Fetches every product from Shopify with cursor pagination and writes only
 * the ones that changed to MongoDB (see app/sync.server.js).
 *
 * Returns { ok, unchanged, totalFetched, upsertedCount, modifiedCount,
 * deletedCount, skippedStale }. `unchanged: true` means MongoDB already
 * matched Shopify: nothing was written and nothing is logged.
 *
 * No loader: syncing writes data, so it's POST-only.
 */
export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);

  try {
    const result = await syncShop(admin, session.shop);
    return { ok: true, ...result };
  } catch (error) {
    console.error("[sync] failed", error);
    return Response.json(
      { ok: false, error: errorMessage(error) || "Sync failed." },
      { status: 500 },
    );
  }
};
