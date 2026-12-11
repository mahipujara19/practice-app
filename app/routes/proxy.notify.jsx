/**
 * POST /apps/restock/notify (app proxy → /proxy/notify)
 * "Email me when it's back" from the Back in stock alert theme block.
 *
 * Shopify signs app proxy requests, so authenticate.public.appProxy proves the
 * request came through this shop's storefront. The variant is checked against
 * Shopify: only real, sold-out variants of this shop are accepted.
 */
import { authenticate } from "../shopify.server";
import { run } from "../shopify-catalog.server";
import { addBackInStockRequest, isEmail, productGid, variantGid } from "../restock-demand.server";

const VARIANT_QUERY = `#graphql
  query ProxyVariant($id: ID!) {
    productVariant(id: $id) {
      id
      title
      availableForSale
      product {
        id
        title
        status
      }
    }
  }`;

const reply = (status, body) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function readBody(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) return request.json().catch(() => ({}));
  const form = await request.formData().catch(() => null);
  return form ? Object.fromEntries(form) : {};
}

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.public.appProxy(request);
  if (!session || !admin) return reply(503, { ok: false, message: "This store isn't set up for alerts yet." });

  const body = await readBody(request);
  // Honeypot: real shoppers never fill this hidden field.
  if (body.company) return reply(200, { ok: true, message: "Thanks! We'll email you when it's back." });

  const email = String(body.email ?? "").trim();
  const variant = String(body.variant_id ?? "").trim();
  if (!isEmail(email)) return reply(422, { ok: false, message: "Please enter a valid email address." });
  if (!/^\d{1,20}$/.test(variant)) return reply(422, { ok: false, message: "Please choose an option first." });

  try {
    const { data } = await run(admin, VARIANT_QUERY, { id: variantGid(variant) });
    const found = data?.productVariant;
    if (!found || found.product.status !== "ACTIVE") {
      return reply(404, { ok: false, message: "This product isn't available." });
    }
    if (found.availableForSale) {
      return reply(409, { ok: false, message: "Good news: this is in stock now, so you can buy it today." });
    }
    await addBackInStockRequest(session.shop, {
      variantId: found.id,
      productId: found.product.id ?? productGid(body.product_id),
      email,
    });
    return reply(200, { ok: true, message: "Thanks! We'll email you once when it's back in stock." });
  } catch (error) {
    console.error(`[back-in-stock] ${session.shop}: ${error.message}`);
    return reply(500, { ok: false, message: "Sorry, something went wrong. Please try again." });
  }
};

export const loader = () => new Response("Method not allowed", { status: 405 });
