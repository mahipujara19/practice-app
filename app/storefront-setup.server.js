/**
 * Keeps the storefront side of the app in step with the admin:
 *  - Alert levels → an app-installation metafield (restock.alert_levels) that
 *    the "Low stock badge" theme block reads, so "Only 3 left" uses the same
 *    levels as the Restock page.
 *  - Activates the "Restock demand" web pixel once per shop.
 * Safe to call often: it only writes when something changed.
 */
import { createHash } from "node:crypto";
import { getSettings, updateSettings } from "./db.mongo.server";
import { run, messages } from "./shopify-catalog.server";

const INSTALLATION_QUERY = `#graphql
  query RestockInstallation { currentAppInstallation { id } }`;

const METAFIELDS_SET = `#graphql
  mutation RestockAlertMetafields($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id }
      userErrors { field message }
    }
  }`;

const PIXEL_CREATE = `#graphql
  mutation RestockPixelCreate($settings: JSON!) {
    webPixelCreate(webPixel: { settings: $settings }) {
      webPixel { id }
      userErrors { field message code }
    }
  }`;

const PIXEL_QUERY = `#graphql
  query RestockPixel { webPixel { id settings } }`;

const numericId = (gid) => String(gid).split("/").pop();

/** The JSON the theme block reads: { default, levels: { "<productId>": n } }. */
export function alertLevelsPayload(settings) {
  const levels = {};
  for (const [gid, value] of Object.entries(settings.thresholds ?? {})) {
    if (Number.isFinite(value)) levels[numericId(gid)] = value;
  }
  return { default: settings.lowStockDefault ?? 5, levels };
}

async function publishAlertLevels(admin, payload) {
  const { data } = await run(admin, INSTALLATION_QUERY, {});
  const ownerId = data?.currentAppInstallation?.id;
  if (!ownerId) throw new Error("App installation not found.");
  const { userErrors } = await run(
    admin,
    METAFIELDS_SET,
    {
      metafields: [
        { ownerId, namespace: "restock", key: "alert_levels", type: "json", value: JSON.stringify(payload) },
      ],
    },
    "metafieldsSet",
  );
  if (userErrors.length) throw new Error(messages(userErrors));
}

async function activatePixel(admin) {
  const settings = JSON.stringify({ proxyPath: "/apps/restock" });
  const { payload, userErrors } = await run(admin, PIXEL_CREATE, { settings }, "webPixelCreate");
  if (payload?.webPixel?.id) return payload.webPixel.id;
  // Already active on this store (e.g. after a reinstall): reuse it.
  const existing = await run(admin, PIXEL_QUERY, {});
  if (existing.data?.webPixel?.id) return existing.data.webPixel.id;
  throw new Error(messages(userErrors) || "Could not activate the web pixel.");
}

/** Returns { levels: "updated"|"unchanged"|"failed", pixel: "active"|"activated"|"failed" }. */
export async function syncStorefrontSetup(admin, shop) {
  const settings = await getSettings(shop);
  const result = { levels: "unchanged", pixel: settings.webPixelId ? "active" : "activated" };
  const updates = {};

  const payload = alertLevelsPayload(settings);
  const hash = createHash("sha1").update(JSON.stringify(payload)).digest("hex");
  if (hash !== settings.storefrontHash) {
    try {
      await publishAlertLevels(admin, payload);
      updates.storefrontHash = hash;
      result.levels = "updated";
    } catch (error) {
      result.levels = "failed";
      console.warn(`[storefront] ${shop}: alert levels not published: ${error.message}`);
    }
  }

  if (!settings.webPixelId) {
    try {
      updates.webPixelId = await activatePixel(admin);
    } catch (error) {
      result.pixel = "failed";
      // Usually the pixel scopes haven't been granted yet (restart app dev).
      console.warn(`[storefront] ${shop}: web pixel not activated: ${error.message}`);
    }
  }

  if (Object.keys(updates).length) await updateSettings(shop, updates);
  return result;
}

/** Fire-and-forget version for loaders and actions. */
export function syncStorefrontSetupInBackground(admin, shop) {
  syncStorefrontSetup(admin, shop).catch((error) =>
    console.warn(`[storefront] ${shop}: ${error.message}`),
  );
}
