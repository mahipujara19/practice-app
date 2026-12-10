# practice-app: UK Product Sync

An embedded Shopify app for managing products end to end and keeping a MongoDB copy of the catalog in sync.

- **Product management:** create, edit and delete products with title, description, type, vendor, status, price, compare-at price, SKU, inventory quantity and image. Search by title, filter by status, cursor pagination, thumbnails, USD prices, dd/mm/yyyy dates.
- **Auto-publish:** products created as Active, or switched to Active, are published to the Online Store straight away.
- **MongoDB sync:** `products/create`, `products/update` and `products/delete` webhooks, HMAC-verified, idempotent on `X-Shopify-Webhook-Id`, and safe against out-of-order delivery.
- **Reconcile:** one button re-reads every product from Shopify and repairs MongoDB.

Built on the [Shopify React Router app template](https://github.com/Shopify/shopify-app-template-react-router). Admin GraphQL API `2026-10`.

Project docs: [Before I Build](docs/BEFORE-I-BUILD.md) (brief, architecture, scopes, estimate) · [Project Gate](docs/PROJECT-GATE.md) (demo, talking points, break-it tests, numbers).

## Requirements

- Node.js `^22.20.0` or `>=24.5.0`
- [Shopify CLI](https://shopify.dev/docs/apps/tools/cli/getting-started) and a Partner account with a development store
- A MongoDB database (MongoDB Atlas or local)
- The **Online Store** sales channel installed on the store (for auto-publish)

## Access scopes

`write_products,write_publications,write_inventory,read_locations`. See the [scopes table](docs/BEFORE-I-BUILD.md#3-minimum-access-scopes) for what each one is used for.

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
| 2 | `02-create-form.png` | Add product page (`/app/products/new`) filled in, status Active |
| 3 | `03-created-toast.png` | Toast "Product created and published to Online Store" and the new row |
| 4 | `04-storefront.png` | The same product live on the storefront |
| 5 | `05-edit-form.png` | Product page for a Draft product, switching to Active |
| 6 | `06-delete-modal.png` | Delete confirmation dialog |
| 7 | `07-mongodb-document.png` | The product document in MongoDB with all 15 fields |
| 8 | `08-reconcile.png` | Reconcile result banner with fetched / new / updated counts |
| 9 | `09-webhook-tests.png` | `test-webhooks.mjs` or the Postman runner: 401, processed, duplicate |

<!-- After adding the files, embed them, e.g.:
![Catalog](docs/screenshots/01-catalog.png)
-->

## Project structure

```
app/
  routes/app._index.jsx            Catalog UI + create/edit/delete actions
  routes/api.reconcile.jsx         POST: full Shopify → MongoDB resync
  routes/webhooks.products.*.jsx   products/create + products/update
  shopify-catalog.server.js        Admin GraphQL operations and create/edit sequence
  db.mongo.server.js               Mongoose connection, models, webhook sync
  shopify.server.js                Shopify app config (auth, sessions)
docs/                              Before I Build, Project Gate
postman/                           Webhook collection with HMAC pre-request script
scripts/                           test-webhooks.mjs, bulk-upload.mjs
render.yaml, Dockerfile            Deployment
```
