import { authenticate } from "../shopify.server";
import { errorMessage, getVariants } from "../shopify-catalog.server";

/**
 * GET /api/variants?id=gid://shopify/Product/123
 *
 * Every variant of one product (up to 100), for the variant editor on the
 * products page. Saving goes through the page's action (intent saveVariants)
 * so the product list refreshes afterwards.
 */
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const id = new URL(request.url).searchParams.get("id") || "";
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(id)) {
    return Response.json({ ok: false, error: "Missing product ID." }, { status: 400 });
  }
  try {
    const product = await getVariants(admin, id);
    if (!product) return Response.json({ ok: false, error: "Product not found." }, { status: 404 });
    return { ok: true, product };
  } catch (error) {
    return Response.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  }
};
