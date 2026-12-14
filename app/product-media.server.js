/**
 * Product image gallery: list a product's images, remove one, or make one the
 * featured (first) image.
 *
 * Removing uses fileUpdate `referencesToRemove` (productDeleteMedia is
 * deprecated): the image leaves this product's gallery, and stays in
 * Content → Files, so it can be re-attached if removed by mistake.
 */
import { errorMessage, getProduct, messages, run } from "./shopify-catalog.server";
import { upsertProductSnapshot } from "./db.mongo.server";

const PRODUCT_GID = /^gid:\/\/shopify\/Product\/\d+$/;
const MEDIA_GID = /^gid:\/\/shopify\/MediaImage\/\d+$/;

const MEDIA_LIST = `#graphql
  query ProductMediaList($id: ID!) {
    product(id: $id) {
      id
      media(first: 50) {
        nodes {
          id
          alt
          mediaContentType
          status
          preview { image { url } }
        }
      }
    }
  }`;

const MEDIA_REMOVE = `#graphql
  mutation ProductMediaRemove($files: [FileUpdateInput!]!) {
    fileUpdate(files: $files) {
      files { id }
      userErrors { field message code }
    }
  }`;

const MEDIA_FEATURE = `#graphql
  mutation ProductMediaFeature($id: ID!, $moves: [MoveInput!]!) {
    productReorderMedia(id: $id, moves: $moves) {
      job { id }
      mediaUserErrors { field message }
    }
  }`;

const fail = (message) => ({ ok: false, userErrors: [{ field: null, message }] });

export async function listProductMedia(admin, productId) {
  if (!PRODUCT_GID.test(productId)) return { ok: false, images: [], error: "Invalid product." };
  const { data, userErrors } = await run(admin, MEDIA_LIST, { id: productId }, null);
  if (!data?.product) return { ok: false, images: [], error: messages(userErrors) || "Product not found." };
  const images = data.product.media.nodes
    .filter((m) => m.mediaContentType === "IMAGE")
    .map((m) => ({ id: m.id, alt: m.alt ?? "", url: m.preview?.image?.url ?? null, status: m.status }));
  return { ok: true, images, error: null };
}

/** Keep the MongoDB copy (thumbnail in the product list) in step. */
async function mirror(admin, shop, productId) {
  try {
    const product = await getProduct(admin, shop, productId);
    if (product) await upsertProductSnapshot(shop, product);
  } catch (error) {
    console.warn(`[media] ${shop}: couldn't mirror ${productId}: ${errorMessage(error)}`);
  }
}

export async function removeProductImage(admin, shop, productId, mediaId) {
  if (!PRODUCT_GID.test(productId) || !MEDIA_GID.test(mediaId)) return fail("Invalid product or image.");
  const { payload, userErrors } = await run(
    admin,
    MEDIA_REMOVE,
    { files: [{ id: mediaId, referencesToRemove: [productId] }] },
    "fileUpdate",
  );
  if (userErrors.length || !payload) {
    const message = messages(userErrors) || "Shopify didn't remove the image.";
    return fail(/write_files|access denied/i.test(message)
      ? "Removing images needs the new Files permission: restart the app preview and approve it."
      : message);
  }
  await mirror(admin, shop, productId);
  return { ok: true, userErrors: [] };
}

export async function featureProductImage(admin, shop, productId, mediaId) {
  if (!PRODUCT_GID.test(productId) || !MEDIA_GID.test(mediaId)) return fail("Invalid product or image.");
  const { userErrors } = await run(
    admin,
    MEDIA_FEATURE,
    { id: productId, moves: [{ id: mediaId, newPosition: "0" }] },
    "productReorderMedia",
    "mediaUserErrors",
  );
  if (userErrors.length) return fail(messages(userErrors));
  await mirror(admin, shop, productId);
  return { ok: true, userErrors: [] };
}
