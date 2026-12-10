import { authenticate } from "../shopify.server";
import { buildRestockReport, canReadOrders, restockCsv } from "../insights.server";
import { errorMessage } from "../shopify-catalog.server";

/**
 * GET /api/restock-csv — the Restock list as CSV (for suppliers / purchase
 * orders). Called with fetch from the embedded app; App Bridge adds the
 * session token.
 */
export const loader = async ({ request }) => {
  const { admin, session, scopes } = await authenticate.admin(request);
  try {
    const report = await buildRestockReport(admin, session.shop, {
      canReadOrders: await canReadOrders(scopes),
    });
    // BOM so Excel opens UTF-8 product names correctly.
    return new Response(String.fromCharCode(0xfeff) + restockCsv(report.rows), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="restock-${new Date().toISOString().slice(0, 10)}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return new Response(errorMessage(error), { status: 500 });
  }
};
