import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import process from "node:process";
import { unauthenticated } from "../shopify.server";
import { shopsWithDigest } from "../db.mongo.server";
import { sendRestockDigest } from "../insights.server";
import { errorMessage } from "../shopify-catalog.server";

/**
 * POST /api/cron/restock-digest — sends the daily Slack restock digest for
 * every shop that turned it on (Settings). Call it once a day from a
 * scheduler (render.yaml defines a Render cron job) with
 *   Authorization: Bearer $CRON_SECRET
 *
 * Uses each shop's stored offline session. Forecasts are included only if
 * the shop granted read_orders (a failed order query just drops them).
 */
const MIN_HOURS_BETWEEN = 20; // don't double-send if the scheduler retries

function authorized(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 16) return false;
  const given = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const action = async ({ request }) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!authorized(request)) return new Response("Unauthorized", { status: 401 });

  const results = [];
  for (const settings of await shopsWithDigest()) {
    const { shop } = settings;
    if (settings.lastDigestAt && Date.now() - new Date(settings.lastDigestAt) < MIN_HOURS_BETWEEN * 3600e3) {
      results.push({ shop, sent: false, reason: "Already sent today." });
      continue;
    }
    try {
      const { admin } = await unauthenticated.admin(shop);
      const result = await sendRestockDigest(admin, shop, { canReadOrders: true });
      results.push({ shop, ...result });
    } catch (error) {
      results.push({ shop, sent: false, reason: errorMessage(error) });
    }
  }
  console.log(`[digest] ${results.filter((r) => r.sent).length}/${results.length} shops sent`);
  return Response.json({ ok: true, results });
};

export const loader = () => new Response("Method not allowed", { status: 405 });
