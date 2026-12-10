/** Product health checks (client-safe; used by insights.server.js and the Health page). */

/**
 * Checks, most important first. `severity` drives the badge tone; "info"
 * checks are suggestions and don't lower the health score.
 */
export const HEALTH_CHECKS = {
  not_live: { label: "Active but not on Online Store", severity: "critical" },
  no_image: { label: "No image", severity: "critical" },
  zero_price: { label: "Price is $0.00", severity: "critical" },
  no_description: { label: "Description missing or too short", severity: "warning" },
  no_sku: { label: "Missing SKU", severity: "warning" },
  no_seo: { label: "Suggestion: add a search engine description", severity: "info" },
  no_type: { label: "Suggestion: set a product type", severity: "info" },
};

