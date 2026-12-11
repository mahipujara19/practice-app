import { register } from '@shopify/web-pixels-extension';

/**
 * Restock demand: counts how often shoppers look at a sold-out variant.
 * The "Back in stock alert" theme block publishes `restock_sold_out_viewed`
 * (productId, variantId); this pixel forwards it to the app proxy, which
 * Shopify signs. No customer data is sent.
 */
register(({ analytics, settings }) => {
  const path = settings.proxyPath || '/apps/restock';
  const sent = new Set();

  analytics.subscribe('restock_sold_out_viewed', (event) => {
    const { productId, variantId } = event.customData || {};
    if (!/^\d+$/.test(String(productId)) || !/^\d+$/.test(String(variantId))) return;
    if (sent.has(variantId)) return; // once per variant per page view
    sent.add(variantId);

    const origin = event.context?.document?.location?.origin;
    if (!origin) return;
    fetch(`${origin}${path}/demand`, {
      method: 'POST',
      mode: 'no-cors',
      keepalive: true,
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ productId: String(productId), variantId: String(variantId) }),
    }).catch(() => {});
  });
});
