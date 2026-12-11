# Project Gate: UK Product Sync Capstone

Use this as the script for the gate review: a 5-minute demo, the talking points, a set of break-it tests, and the numbers.

## 1. Demo flow (about 5 minutes)

**Setup before the call:** app running (`shopify app dev` or the Render URL), the app open in the dev store admin, MongoDB Atlas (or Compass) open on the `product` collection, a storefront tab open.

1. **Catalog page.** Show the product table: thumbnails, USD prices with compare-at shown struck through, inventory, Online Store column, Updated date in dd/mm/yyyy. Search a title, filter by Draft, page with Next/Previous.
2. **Create an Active product.** Fill every field: title, description, type, vendor, status **Active**, price 19.99, compare-at 24.99, SKU, quantity 12, image URL. Submit.
   - Toast: *"Product created and published to Online Store"*.
   - Row shows the thumbnail (after a few seconds), $19.99 with ~~$24.99~~, 12 in stock, **Published**.
   - Refresh the storefront: the product is live. **No GraphiQL, no admin clicks.**
3. **MongoDB updated by webhook.** Show the new document in `product`: every field, including `inventoryQty: 12`, `publishedToOnlineStore: true` and `lastSyncedAt`.
4. **Draft → Active.** Create a Draft product (not published). Edit it, switch to Active, save. Toast says it was published; the column flips to **Published**.
5. **Edit inventory and image.** Change quantity to 3 and paste a new image URL. The new image becomes the thumbnail; MongoDB updates.
6. **Delete with confirmation.** Delete a product, show the confirmation dialog, confirm, toast.
7. **Reconcile.** Edit a document in MongoDB by hand (e.g. set `title` to "WRONG"), then click **Sync now** on the MongoDB sync card. The toast shows "MongoDB synced: 1 updated" and the title is fixed. Click it again: "Already in sync — no changes detected", and nothing is logged.
8. **Storefront demand.** On a sold-out size, the **Back in stock alert** block shows *Notify me*; submit a test email. On Restock the variant shows "1 waiting · N views while sold out" and sorts first. Restock it: it moves to **Back in stock: tell your shoppers** → **View waitlist** → **Copy emails** → **Mark 1 as notified**. A low size shows the "Only 3 left" badge at the Restock alert level.
9. **Plain-text description.** Edit a product: the description is plain text; **Edit as HTML** switches for rich content.
10. **Security and idempotency.** Run `node scripts/test-webhooks.mjs --url <app url> --secret <secret>` (or the Postman collection): tampered → 401, valid → processed, duplicate → skipped.

## 2. Explain-it talking points

- **Why minimum scopes?** Merchants see every scope on install, and App Store review rejects unused ones. Four scopes cover the admin features and three more the storefront ones (app proxy, web pixel); each maps to specific operations (table in `BEFORE-I-BUILD.md`). I removed the metaobject scopes because nothing uses them.
- **Why not just `productCreate` with `status: ACTIVE`?** Status and publication are separate in Shopify. An Active product that isn't published to the Online Store channel doesn't show on the storefront. `publishablePublish` with the Online Store publication ID is the missing step.
- **Inventory needs two calls.** `inventoryActivate` stocks the item at the location; `inventorySetQuantities` sets the number. Since API 2026-04, skipping activation creates an inactive level that can't sell. All three inventory mutations (`inventoryActivate`, `inventorySetQuantities`, `inventoryAdjustQuantities`) require an `@idempotent` key, so a network retry can't double-apply it.
- **Variant-aware stock.** Low stock is checked per variant (`productVariants(query: "inventory_quantity:<=5")`, tracked only), not with the product total, so a pair of jeans with 28 in one size and four sold-out sizes is still flagged. Multi-variant products are edited in the variant editor (one `productVariantsBulkUpdate` + one `inventorySetQuantities` for only the changed rows); the product form never writes the first variant's values onto them.
- **Partial success is reported honestly.** If the product is created but, say, publishing fails, the merchant sees "created, with some issues" and the exact step. Reporting that as a failure would invite a retry that creates a duplicate.
- **Webhook security.** `authenticate.webhook` recomputes HMAC-SHA256 of the raw body with the app secret; any mismatch returns 401 before our code runs.
- **Idempotency is a database constraint, not a check-then-insert.** A unique index on `webhookId` makes the claim atomic. Ten concurrent copies of one delivery result in exactly one processed.
- **Out-of-order safety.** Shopify doesn't guarantee delivery order. The upsert only matches when the stored `shopifyUpdatedAt` is not newer, so a late, older update is acknowledged (200, no retry) but ignored.
- **Failure handling.** If the Mongo write fails after claiming the webhook ID, the claim is released and we return 500, so Shopify's retry is processed rather than skipped.
- **Why reconcile exists.** Webhooks are at-least-once but can still be missed (app down longer than Shopify's retry window, subscription changes). Reconcile is the safety net, and it uses the same stale guard so it can't overwrite a newer webhook that lands mid-run.

- **Optional scope, asked in context:** forecasts need `read_orders`, declared as an optional scope and requested from the Restock page with `shopify.scopes.request`. Merchants who never use forecasts never grant order access.
- **Webhook payload gap:** current `products/*` payloads don't say which variants track inventory, so the webhook only updates stock for products already known to track it and never overwrites stock with "untracked".
- **Storefront without a backend of its own:** the theme blocks talk to the app through the **app proxy**, so requests are same-origin on the shop's domain and Shopify signs them; the app re-checks every variant with the Admin API so only real, sold-out, Active variants are accepted. A hidden honeypot field stops simple bots.
- **Privacy by design:** sold-out views come from a strict-sandbox **web pixel** that only runs with analytics consent and sends only product/variant IDs. Emails are used only for the restock alert, expire 90 days after being notified, and the mandatory compliance webhooks delete them.
- **Honest history:** a change is labelled "This app" only when the app saved it and recorded it first; Shopify's report of the same change is de-duplicated, never double-counted.

## 3. Break-it test cases

| # | Try this | Expected | How to run |
| --- | --- | --- | --- |
| 1 | Webhook with a tampered HMAC | 401, nothing written | `scripts/test-webhooks.mjs` (a) / Postman request 1 |
| 2 | Same webhook delivered twice | 2nd returns 200 with `X-Webhook-Status: duplicate`; one Mongo write | script (b)+(c) / Postman 2–3 |
| 3 | 10 copies of one webhook at the same moment | Exactly 1 processed | Promise.all against `syncProductFromWebhook` |
| 4 | Older `products/update` arrives after a newer one | 200, Mongo keeps the newer data | Send two signed updates with decreasing `updated_at` |
| 5 | Create with empty title, price `$5`, quantity `-1`, `http://` image | Inline errors on each field; no API call | UI |
| 6 | Compare-at price lower than price | Inline error on compare-at | UI |
| 7 | Image URL that 404s | Product is created; Shopify marks the media failed; no crash | UI |
| 8 | Online Store channel uninstalled | Warning banner on the page; Active products created with a "not published" warning | Dev store settings |
| 9 | MongoDB unreachable during a webhook | 500 (Shopify retries); claim released so the retry is processed | Stop Mongo / bad `MONGODB_URI` |
| 10 | Edit a product without changing quantity or image | No inventory or media calls made | Mocked-GraphQL test |
| 11 | `GET /api/reconcile` | Rejected (POST-only), no sync | Browser |
| 12 | Delete then cancel in the modal | Nothing deleted | UI |
| 13 | Notify me with an unsigned or tampered proxy request | 400, nothing stored | Signed vs unsigned request to `/proxy/notify` |
| 14 | Notify me for an in-stock, draft or unknown variant | 409 / 404, nothing stored | Mocked route test |
| 15 | Same email asks twice for the same size | One request kept | Logic test |
| 16 | `customers/redact` for a shopper | Only that shopper's requests deleted; other shops untouched | Signed compliance webhook |

## 4. Numbers

**Measured while building** (local production build + local MongoDB, mocked Admin API for the create/edit sequence):

| Metric | Value |
| --- | --- |
| Access scopes | 7 (4 admin + 3 storefront), + optional `read_orders` |
| Admin GraphQL operations, all validated against 2026-10 | 11 |
| Webhook security/idempotency checks passing | 9 / 9 (create, update, delete) |
| Create/edit sequence checks passing (mocked Admin API) | 20 / 20 |
| Product fields synced to MongoDB | 15 |
| API calls to create a fully specified Active product | 5 (+1 per shop every 10 min for cached location/publication lookup) |
| API calls for an edit that changes nothing but text/price | 2 |
| Concurrent duplicate deliveries processed | 1 of 10 |
| Catalog page size / reconcile page size | 10 / 100 |
| Restock demand, alert-level sync, privacy logic checks (local MongoDB) | 35 / 35 |
| Proxy + compliance route checks (signed HTTP + mocked Admin API) | 22 / 22 |

**Measure on the demo store and fill in:**

| Metric | Value |
| --- | --- |
| Time from **Save** on Add product to toast | ___ s |
| Time from save to MongoDB document updated (webhook) | ___ s |
| Reconcile: products fetched / duration | ___ / ___ s |
| Webhook response time (p50) on Render | ___ ms (Shopify's limit: 5 000 ms) |
