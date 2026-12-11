/**
 * POST /apps/restock/demand (app proxy → /proxy/demand)
 * Called by the Restock demand web pixel when a shopper views a sold-out
 * variant. The pixel only runs for shoppers who allowed analytics, and
 * sends no personal data: just the variant and product IDs.
 */
import { authenticate } from "../shopify.server";
import { productGid, recordSoldOutView, variantGid } from "../restock-demand.server";

const ok = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

export const action = async ({ request }) => {
  const { session } = await authenticate.public.appProxy(request);
  if (!session) return ok();

  // The pixel sends text/plain JSON (no CORS preflight from its sandbox).
  let body = {};
  try {
    body = JSON.parse((await request.text()).slice(0, 500));
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const variant = String(body.variantId ?? "");
  const product = String(body.productId ?? "");
  if (!/^\d{1,20}$/.test(variant) || !/^\d{1,20}$/.test(product)) {
    return new Response("Bad request", { status: 400 });
  }
  try {
    await recordSoldOutView(session.shop, { variantId: variantGid(variant), productId: productGid(product) });
  } catch (error) {
    console.warn(`[demand] ${session.shop}: ${error.message}`);
  }
  return ok();
};

export const loader = () => new Response("Method not allowed", { status: 405 });
