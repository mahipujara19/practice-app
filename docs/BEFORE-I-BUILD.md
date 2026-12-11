# Before I Build: UK Product Sync Capstone

Branch: `feat/uk-product-sync-capstone` · Admin GraphQL API `2026-10` · Webhooks API `2027-01`

## 1. Project brief

**Problem.** A UK merchant manages products in Shopify but also needs an up-to-date copy of the catalog in their own database (MongoDB) for reporting and downstream systems. Today that means manual exports, and products created through scripts or GraphiQL often don't appear on the storefront because publishing is a separate step people forget.

**What this app does.**

1. **Manage products end to end** from one embedded admin page: title, description, type, vendor, status, price, compare-at price, SKU, inventory quantity and image.
2. **Auto-publish**: any product created as `ACTIVE`, or edited from Draft to `ACTIVE`, is published to the Online Store immediately.
3. **Keep MongoDB in sync** in real time through `products/create`, `products/update` and `products/delete` webhooks (deletes are kept as tombstones). Webhooks are verified (HMAC), idempotent (no double processing) and order-safe (an older update never overwrites a newer one).
4. **Reconcile on demand**: one button re-reads every product from Shopify and repairs anything webhooks missed.

**Out of scope.** Multi-variant products (the app manages the first/default variant), multi-location inventory (primary location only), and removing old images (needs `write_files`, see scopes).

**Success criteria.**

- A product created as Active is visible on the storefront without opening GraphiQL or the Shopify admin.
- MongoDB reflects a change in Shopify within seconds, and replaying the same webhook doesn't change anything.
- Reconcile brings MongoDB back in line after webhooks were missed.

## 2. Architecture

```
            Shopify Admin (embedded iframe)
                        │  session token
                        ▼
┌──────────────────────────────────────────────────────────┐
│ React Router app (Render / Fly, Docker)                  │
│                                                          │
│  app._index.jsx ── loader/action ──► shopify-catalog     │
│   (Polaris UI)                        .server.js         │
│                                         │ Admin GraphQL  │
│  api.reconcile.jsx ─────────────────────┤ 2026-10        │
│        │                                ▼                │
│        │                          Shopify Admin API      │
│        │                                │                │
│        │            products/create     │ webhooks       │
│        │            products/update ◄───┘ (HMAC signed)  │
│        │                   │                             │
│        │          webhooks.products.*.jsx                │
│        │          authenticate.webhook (HMAC → 401)      │
│        ▼                   ▼                             │
│     db.mongo.server.js: ProcessedWebhook (unique id)     │
│                         Product (stale-update guard)     │
│                                                          │
│  Prisma + SQLite: Shopify sessions only                  │
└──────────────────────────────────────────────────────────┘
                        │
                        ▼
                 MongoDB Atlas
          collections: product, processed_webhooks
```

**Key files**

| File | Responsibility |
| --- | --- |
| `app/routes/app._index.jsx` | Catalog UI: list, search, filter, pagination, create, edit, delete, reconcile button |
| `app/shopify-catalog.server.js` | Every Admin GraphQL operation and the create/edit sequence |
| `app/db.mongo.server.js` | Mongoose connection (HMR-safe), models, idempotent webhook sync |
| `app/routes/webhooks.products.create.jsx` / `...update.jsx` | Verify, dedupe, upsert |
| `app/routes/api.reconcile.jsx` | Paginated full resync |

**Create/edit sequence** (each step validated against the 2026-10 schema with the Shopify Dev MCP):

1. `productCreate` / `productUpdate`: core fields. The image is added afterwards through `productUpdate`'s `media` argument (`productCreateMedia` is deprecated in 2026-10); uploaded and generated images go through `stagedUploadsCreate` first, and the app waits for Shopify to finish processing so the thumbnail shows immediately.
2. `productVariantsBulkUpdate`: price, compare-at price, SKU, `inventoryItem.tracked = true`.
3. `inventoryActivate` → `inventorySetQuantities` at the primary location. Since 2026-04, setting a quantity at an unstocked location creates an *inactive* level, so we activate first. `inventorySetQuantities` requires an `@idempotent(key:)` directive in 2026-10.
4. Edit only: `productReorderMedia` makes a newly added image the featured one.
5. `publishablePublish` to the Online Store publication when the product is (or becomes) `ACTIVE`.

If step 1 fails, nothing was created and the user sees the errors. If a later step fails, the product exists, so the UI shows a warning naming what didn't apply instead of reporting a false failure.

**Why these choices**

- *Idempotency key = `X-Shopify-Webhook-Id`*: Shopify retries reuse it. A unique index makes the "have I seen this?" check a single atomic insert, so two simultaneous copies can't both be processed.
- *Stale guard on `updated_at`*: webhooks can arrive out of order. The upsert only matches if the stored version isn't newer.
- *Reconcile is POST-only*: it writes data, so a GET (prefetch, crawler) must never trigger it.

## 3. Minimum access scopes

| Scope | Why it's needed | Operations |
| --- | --- | --- |
| `write_products` | Create, edit, delete products and variants; attach images; receive product webhooks (implies `read_products`) | `productCreate`, `productUpdate`, `productDelete`, `productVariantsBulkUpdate`, `productReorderMedia`, `products` query |
| `write_publications` | Publish to the Online Store and read publication state (implies `read_publications`) | `publishablePublish`, `publications`, `publishedOnPublication` |
| `write_inventory` | Turn on tracking at the location and set available quantity (implies `read_inventory`) | `inventoryActivate`, `inventorySetQuantities`, `inventoryQuantity` |
| `read_locations` | Find the shop's primary location | `location` (no ID → primary) |
| `write_app_proxy` | Storefront → app requests for **Notify me** and sold-out views, signed by Shopify | `[app_proxy]` in `shopify.app.toml`, `authenticate.public.appProxy` |
| `write_pixels` | Activate the "Restock demand" web pixel | `webPixelCreate`, `webPixel` |
| `read_customer_events` | Required alongside `write_pixels` for the pixel to receive events | (pixel runtime) |

The low-stock badge reads an app-installation metafield (`restock.alert_levels`), which the app can write without an extra scope.

**Removed:** `write_metaobjects`, `write_metaobject_definitions`. No code uses metaobjects, so the template's `$app:example` metaobject definition was removed along with them.

**Deliberately not requested:** `write_files`. Deleting a product's old image needs either `fileUpdate` (requires `write_files`) or the deprecated `productDeleteMedia`. A replaced image therefore stays in the product's gallery but is no longer featured.

## 4. Effort estimate

| Work item | Estimate |
| --- | --- |
| Scope audit + TOML changes | 0.5 h |
| Schema research and validation (Dev MCP) for inventory, media, publications | 1.5 h |
| Catalog server module (create/edit sequence, warnings) | 3 h |
| UI: KPI cards, health filters, product table with 1-click status and stock, unified editor modal with 3-way image picker | 6 h |
| MongoDB schema expansion + webhook/reconcile mapping | 1.5 h |
| Testing (mocked GraphQL sequence, webhook E2E, dev-store run-through) | 2.5 h |
| Deployment (Dockerfile review, `.dockerignore`, `render.yaml`) | 1 h |
| Docs (this file, project gate, README, Postman) | 2 h |
| **Total** | **≈ 15 h** |

**Risks:** image processing is asynchronous (the thumbnail may lag a few seconds); SQLite sessions on Render are ephemeral (fine for embedded token exchange, but use a disk or Postgres for production); prices are displayed as USD (`$`) as specified, even if the shop's currency differs.
