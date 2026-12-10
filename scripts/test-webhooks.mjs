#!/usr/bin/env node
/* eslint-env node */
/**
 * End-to-end test for the products/create, products/update and products/delete webhook routes.
 *
 * Sends signed requests to your running app (via its tunnel URL) and checks:
 *   (a) a tampered HMAC signature is rejected with 401
 *   (b) a correctly signed delivery with a new X-Shopify-Webhook-Id is
 *       processed (200, X-Webhook-Status: processed)
 *   (c) an immediate redelivery with the same X-Shopify-Webhook-Id is skipped
 *       (200, X-Webhook-Status: duplicate)
 *
 * Usage:
 *   node scripts/test-webhooks.mjs --url https://your-tunnel.trycloudflare.com
 *     [--secret <api secret>] [--shop test-shop.myshopify.com]
 *     [--topic products/create|products/update|products/delete|all]
 *
 * The secret defaults to SHOPIFY_API_SECRET from .env or the shell. It must be
 * the same secret your running app uses, or every request gets a 401.
 * Exit code is 1 if any check fails.
 */
import { createHmac, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const TOPICS = ["products/create", "products/update", "products/delete"];
const API_VERSION = "2027-01"; // matches [webhooks] api_version in shopify.app.toml

/* -------------------------------------------------------------------------- */
/*                                   Config                                   */
/* -------------------------------------------------------------------------- */

function loadConfig() {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      secret: { type: "string" },
      shop: { type: "string", default: "test-shop.myshopify.com" },
      topic: { type: "string", default: "all" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const usage =
    "Usage: node scripts/test-webhooks.mjs --url https://... [--secret ...] [--shop x.myshopify.com] [--topic products/create|products/update|products/delete|all]";
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }

  const envPath = resolve(".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);

  const secret = values.secret || process.env.SHOPIFY_API_SECRET;
  if (!values.url) throw new Error(`--url is required.\n${usage}`);
  if (!secret) {
    throw new Error("No API secret. Pass --secret or set SHOPIFY_API_SECRET in .env.");
  }

  let baseUrl;
  try {
    baseUrl = new URL(values.url);
  } catch {
    throw new Error(`--url "${values.url}" is not a valid URL.`);
  }
  if (baseUrl.protocol !== "https:" && baseUrl.hostname !== "localhost") {
    throw new Error("--url must use https:// (or be localhost).");
  }

  const topics = values.topic === "all" ? TOPICS : [values.topic];
  if (!topics.every((t) => TOPICS.includes(t))) {
    throw new Error(`--topic must be one of ${TOPICS.join(", ")} or all.`);
  }

  return { baseUrl, secret, shop: values.shop, topics };
}

/* -------------------------------------------------------------------------- */
/*                               Request helpers                              */
/* -------------------------------------------------------------------------- */

/** Shopify signs the raw body: base64(HMAC-SHA256(body, app secret)). */
const sign = (body, secret) =>
  createHmac("sha256", secret).update(body, "utf8").digest("base64");

/** A products/* payload shaped like Shopify's REST product resource. */
function samplePayload(topic) {
  const id = Date.now();
  const now = new Date().toISOString();
  // products/delete carries only the ID.
  if (topic === "products/delete") return { id };
  return {
    id,
    admin_graphql_api_id: `gid://shopify/Product/${id}`,
    title: `Webhook test product (${topic})`,
    handle: `webhook-test-${id}`,
    body_html: "<p>Created by scripts/test-webhooks.mjs</p>",
    status: "active",
    product_type: "Test",
    vendor: "test-webhooks.mjs",
    tags: "webhook-test",
    created_at: now,
    updated_at: now,
    published_at: now, // REST: set when published to the Online Store
    image: { src: "https://cdn.shopify.com/s/files/webhook-test.png" },
    variants: [
      {
        id: id + 1,
        admin_graphql_api_id: `gid://shopify/ProductVariant/${id + 1}`,
        product_id: id,
        title: "Default Title",
        price: "19.99",
        compare_at_price: "24.99",
        sku: "WEBHOOK-TEST",
        inventory_quantity: 12,
      },
    ],
  };
}

/** POST one delivery. `hmac` lets a test send a wrong signature on purpose. */
async function deliver({ baseUrl, shop, topic, body, hmac, webhookId }) {
  const url = new URL(`/webhooks/${topic}`, baseUrl);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Topic": topic,
      "X-Shopify-Hmac-Sha256": hmac,
      "X-Shopify-Shop-Domain": shop,
      "X-Shopify-API-Version": API_VERSION,
      "X-Shopify-Webhook-Id": webhookId,
      "X-Shopify-Event-Id": randomUUID(),
      "X-Shopify-Triggered-At": new Date().toISOString(),
    },
    body,
  });
  return {
    status: response.status,
    webhookStatus: response.headers.get("X-Webhook-Status"),
  };
}

/* -------------------------------------------------------------------------- */
/*                                    Tests                                   */
/* -------------------------------------------------------------------------- */

const results = [];

function check(name, actual, expected) {
  const pass = Object.entries(expected).every(([k, v]) => actual[k] === v);
  results.push(pass);
  const got = `status ${actual.status}, X-Webhook-Status: ${actual.webhookStatus ?? "(none)"}`;
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${name}`);
  if (!pass) {
    const want = Object.entries(expected)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    console.log(`        expected ${want}; got ${got}`);
  } else {
    console.log(`        ${got}`);
  }
}

async function runForTopic(config, topic) {
  console.log(`\n${topic} → ${new URL(`/webhooks/${topic}`, config.baseUrl)}`);
  const body = JSON.stringify(samplePayload(topic));
  const validHmac = sign(body, config.secret);

  // (a) Tampered signature: sign the body with a wrong secret.
  const tampered = await deliver({
    ...config,
    topic,
    body,
    hmac: sign(body, `${config.secret}-tampered`),
    webhookId: randomUUID(),
  });
  check("(a) tampered HMAC is rejected", tampered, { status: 401 });

  // (b) Valid delivery with a fresh webhook ID.
  const webhookId = randomUUID();
  const first = await deliver({ ...config, topic, body, hmac: validHmac, webhookId });
  check(`(b) signed delivery ${webhookId} is processed`, first, {
    status: 200,
    webhookStatus: "processed",
  });

  // (c) Same delivery again, same webhook ID.
  const duplicate = await deliver({ ...config, topic, body, hmac: validHmac, webhookId });
  check("(c) duplicate delivery is skipped", duplicate, {
    status: 200,
    webhookStatus: "duplicate",
  });
}

async function main() {
  const config = loadConfig();
  for (const topic of config.topics) {
    await runForTopic(config, topic);
  }

  const failed = results.filter((pass) => !pass).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed.`);
  if (failed) {
    console.log(
      "Hint: a 401 on (b) usually means --secret doesn't match the app's SHOPIFY_API_SECRET.",
    );
  }
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  console.error(`\nError: ${error.message}`);
  if (error.cause) console.error(`Cause: ${error.cause.message ?? error.cause}`);
  process.exitCode = 1;
});
