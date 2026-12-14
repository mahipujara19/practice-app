/**
 * Resource route for the product editor's image gallery.
 * GET  ?id=<product gid>                      → { images }
 * POST intent=remove|feature, id, mediaId     → { ok, userErrors }
 */
import { authenticate } from "../shopify.server";
import { errorMessage } from "../shopify-catalog.server";
import { featureProductImage, listProductMedia, removeProductImage } from "../product-media.server";

export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const id = new URL(request.url).searchParams.get("id") || "";
  try {
    return await listProductMedia(admin, id);
  } catch (error) {
    return { ok: false, images: [], error: errorMessage(error) };
  }
};

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  const id = String(form.get("id") || "");
  const mediaId = String(form.get("mediaId") || "");
  try {
    if (intent === "remove") return { intent, ...(await removeProductImage(admin, session.shop, id, mediaId)) };
    if (intent === "feature") return { intent, ...(await featureProductImage(admin, session.shop, id, mediaId)) };
    return { ok: false, intent, userErrors: [{ field: null, message: `Unknown action "${intent}".` }] };
  } catch (error) {
    return { ok: false, intent, userErrors: [{ field: null, message: errorMessage(error) }] };
  }
};
