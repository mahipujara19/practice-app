/**
 * GET /api/waitlist?variantId=gid://shopify/ProductVariant/1
 * Shoppers waiting for one variant (embedded admin only). A loader, so
 * opening the waitlist doesn't re-run the Restock page's loader.
 */
import { authenticate } from "../shopify.server";
import { getWaitlist } from "../restock-demand.server";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const variantId = new URL(request.url).searchParams.get("variantId") || "";
  if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(variantId)) {
    return Response.json({ ok: false, variantId, entries: [] }, { status: 400 });
  }
  const list = await getWaitlist(session.shop, variantId);
  return {
    ok: true,
    variantId,
    entries: list.map((e) => ({ email: e.email, createdAt: e.createdAt })),
  };
};
