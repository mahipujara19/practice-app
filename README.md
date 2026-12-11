# practice-app: UK Product Sync

An embedded Shopify app for managing products end to end and keeping a MongoDB copy of the catalog in sync.

- **Product management:** create, edit and delete products with title, description, type, vendor, status, price, compare-at price, SKU, inventory quantity and image. Search by title, filter by status, cursor pagination, thumbnails, USD prices, dd/mm/yyyy dates.
- **Auto-publish:** products created as Active, or switched to Active, are published to the Online Store straight away.
- **MongoDB sync:** `products/create`, `products/update` and `products/delete` webhooks, HMAC-verified, idempotent on `X-Shopify-Webhook-Id`, and safe against out-of-order delivery.
- **Reconcile:** one button re-reads every product from Shopify and repairs MongoDB.
- **Bulk actions:** select products, then set Active/Draft (with Undo), change prices by a percentage (optionally as a sale with compare-at), or set stock for every variant.
- **Restock:** every sold-out and low variant, with per-product alert levels, a "Restock" dialog to receive stock, CSV export for suppliers and a Slack digest. Optional sales forecasts (days of stock left, suggested reorder) after the merchant grants read-only order access in the app.
- **Product health:** a score plus a checklist of what's missing (image, description, SKU, price, Online Store, SEO) with one-click Publish and "Fix in editor".
- **Change history:** every price, stock, status and content change for 180 days, filterable by product and source.
- **Back-in-stock alerts:** a "Back in stock alert" theme block shows a **Notify me** form on sold-out variants. Requests go through the app proxy (`/apps/restock/notify`), are checked against Shopify (real, Active, sold-out variant only), and show on Restock as "N waiting". When stock returns, the variant appears under **Back in stock: tell your shoppers**, with **View waitlist**, **Copy emails** and **Mark as notified**.
- **Missed-demand tracking:** the "Restock demand" web pixel counts views of sold-out variants (only for shoppers who allowed analytics; no personal data) and Restock sorts by shoppers waiting and views. Both appear in the CSV.
- **Low-stock badge:** an optional "Only 3 left" theme block driven by the same alert levels as Restock (published to an app metafield automatically).
- **Plain-text descriptions:** the editor shows the description as plain text (paragraphs and line breaks kept) with an **Edit as HTML** switch for rich descriptions.
- **Privacy webhooks:** `customers/data_request`, `customers/redact` and `shop/redact` delete shopper emails and shop data.
- **Settings:** default alert level, forecast windows, Slack webhook and daily digest.
- **Safer editing:** unsaved editor changes are kept if the editor is closed, quick actions have Undo, and errors clear as you fix them.

Built on the [Shopify React Router app template](https://github.com/Shopify/shopify-app-template-react-router). Admin GraphQL API `2026-10`.

Project docs: [Before I Build](docs/BEFORE-I-BUILD.md) (brief, architecture, scopes, estimate) · [Project Gate](docs/PROJECT-GATE.md) (demo, talking points, break-it tests, numbers).

## Requirements

- Node.js `^22.20.0` or `>=24.5.0`
- [Shopify CLI](https://shopify.dev/docs/apps/tools/cli/getting-started) and a Partner account with a development store
- A MongoDB database (MongoDB Atlas or local)
- The **Online Store** sales channel installed on the store (for auto-publish)

## Access scopes

`write_products,write_publications,write_inventory,read_locations,write_app_proxy,write_pixels,read_customer_events`, plus the **optional** `read_orders`, which the merchant can grant from the Restock page to turn on sales forecasts (`optional_scopes` in `shopify.app.toml`). The app works fully without it. The last three power the storefront features: the app proxy for Notify me, and the web pixel for sold-out views. After adding them, restart `shopify app dev` and accept the new permissions in the admin. See the [scopes table](docs/BEFORE-I-BUILD.md#3-minimum-access-scopes) for what each one is used for.

## Setup

1. Install dependencies:

   ```shell
   npm install
   ```

2. Create `.env` in the project root (it's gitignored and excluded from Docker images):

   ```dotenv
   MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>/<database>

   # Only for the scripts in scripts/
   SHOPIFY_API_SECRET=<app API secret, for test-webhooks.mjs>
   SHOPIFY_STORE=<your-store>.myshopify.com
   SHOPIFY_ACCESS_TOKEN=<admin API token, for bulk-upload.mjs>
   ```

   `shopify app dev` provides `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL` and `SCOPES` itself. To see the secret: `npx shopify app env show`.

3. Set up the session database (SQLite through Prisma):

   ```shell
   npm run setup
   ```

4. Start the app, then press `p` to open it in your dev store and approve the scopes:

   ```shell
   npm run dev
   ```

   The CLI registers the webhooks from `shopify.app.toml` and opens a tunnel.

## Testing

| What | Command |
| --- | --- |
| Lint | `npm run lint` |
| Webhook security + idempotency (tampered HMAC → 401, valid → processed, duplicate → skipped) | `node scripts/test-webhooks.mjs --url <tunnel or app URL> --secret <SHOPIFY_API_SECRET>` |
| Same checks in Postman | Import `postman/shopify-webhooks.postman_collection.json`, create an environment with `baseUrl` and `apiSecret`, run the collection in order |
| Storefront features on the dev theme | In the theme editor, add the **Back in stock alert** and **Low stock badge** app blocks to the product template |
| Bulk-create products from CSV/JSON | `node scripts/bulk-upload.mjs scripts/sample-products.csv --dry-run` |

Break-it scenarios and expected results are listed in [Project Gate §3](docs/PROJECT-GATE.md#3-break-it-test-cases).

## Deployment

The app ships as a Docker image (`Dockerfile`). The build was verified with production-only dependencies. `.dockerignore` keeps `.env` and the local SQLite database out of the image.

> **Sessions on ephemeral disks:** the container recreates its SQLite session database on each deploy. Embedded apps re-authenticate automatically with token exchange, so merchants don't notice. For production, attach a persistent disk or switch Prisma to Postgres.

### Render

1. Push the branch to GitHub.
2. In Render: **New → Blueprint**, pick the repo. Render reads `render.yaml` and asks for `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL` and `MONGODB_URI`.
3. After the first deploy, set `SHOPIFY_APP_URL` to the service URL (`https://<name>.onrender.com`).
4. In MongoDB Atlas, allow connections from Render (Network Access).
5. Point Shopify at the new URL (next section).

### Fly.io

```shell
fly launch --no-deploy        # detects the Dockerfile; choose region lhr (London)
fly secrets set SHOPIFY_API_KEY=... SHOPIFY_API_SECRET=... MONGODB_URI=... \
  SHOPIFY_APP_URL=https://<app>.fly.dev \
  SCOPES=write_products,write_publications,write_inventory,read_locations
fly deploy
```

In the generated `fly.toml`, set `internal_port = 3000` (the port in the Dockerfile).

### Point Shopify at the deployed app

In `shopify.app.toml`, set `application_url` and `[auth] redirect_urls` to the deployed URL, then release the config (scopes, webhooks, URLs):

```shell
npm run deploy
```

## Screenshot walkthrough

Add screenshots to `docs/screenshots/` with these names. Each caption says what the screenshot should show.

| # | File | Shows |
| --- | --- | --- |
| 1 | `01-catalog.png` | Product table: thumbnails, USD price with struck-through compare-at, inventory, Online Store badge, dd/mm/yyyy dates, search and status filter |
| 2 | `02-create-form.png` | Product Editor modal (Add product) filled in, status Active, Generate image tab |
| 3 | `03-created-toast.png` | Toast "Product created and published to Online Store" and the new row |
| 4 | `04-storefront.png` | The same product live on the storefront |
| 5 | `05-edit-form.png` | Editor open for a Draft product; or the 1-click Draft → Active pill in the table |
| 6 | `06-delete-modal.png` | Delete confirmation dialog |
| 7 | `07-mongodb-document.png` | The product document in MongoDB with all 15 fields |
| 8 | `08-reconcile.png` | Reconcile result banner with fetched / new / updated counts |
| 9 | `09-webhook-tests.png` | `test-webhooks.mjs` or the Postman runner: 401, processed, duplicate |
| 10 | `10-bulk-actions.png` | Two products selected, bulk bar, Change prices dialog |
| 11 | `11-restock.png` | Restock page with sold-out variants and the Restock dialog |
| 12 | `12-health.png` | Product health score and issue chips |
| 13 | `13-history.png` | Change history with "This app" and "Reported by Shopify" rows |

<!-- After adding the files, embed them, e.g.:
![Catalog](docs/screenshots/01-catalog.png)
-->

## Project structure

```
app/
  routes/app._index.jsx            Catalog UI, editor, bulk actions, quick actions
  routes/app.restock.jsx           Restock list, receive stock, alert levels, forecasts
  routes/app.health.jsx            Product health checklist
  routes/app.history.jsx           Change history
  routes/app.settings.jsx          Alert level, forecasts, Slack
  routes/api.restock-csv.jsx       GET: restock list as CSV
  routes/api.cron.restock-digest.jsx  POST (Bearer CRON_SECRET): daily Slack digest
  routes/api.reconcile.jsx         POST: full Shopify → MongoDB resync
  routes/api.waitlist.jsx          GET: shoppers waiting for one variant
  routes/proxy.notify.jsx          App proxy POST /apps/restock/notify (Notify me)
  routes/proxy.demand.jsx          App proxy POST /apps/restock/demand (pixel views)
  routes/webhooks.compliance.jsx   Privacy webhooks (data request, redact)
  restock-demand.server.js         Back-in-stock requests + sold-out views (MongoDB)
  storefront-setup.server.js       Alert-level metafield + web pixel activation
  components/description-text.js   Plain text ⇄ HTML for descriptions
  insights.server.js               Sales speed, restock report, Slack, health scan
  routes/webhooks.products.*.jsx   products/create + products/update
  shopify-catalog.server.js        Admin GraphQL operations and create/edit sequence
  db.mongo.server.js               Mongoose connection, models, webhook sync
  shopify.server.js                Shopify app config (auth, sessions)
extensions/restock-alerts/         Theme app extension: Back in stock alert, Low stock badge
extensions/restock-demand-pixel/   Web pixel: counts views of sold-out variants
docs/                              Before I Build, Project Gate
postman/                           Webhook collection with HMAC pre-request script
scripts/                           test-webhooks.mjs, bulk-upload.mjs
render.yaml, Dockerfile            Deployment
```
