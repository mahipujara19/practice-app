# End-to-end checklist (11 Dec 2026)

Tick each line as you check it. **Dev theme** links use `?preview_theme_id=161131036844`. The storefront password is needed once per browser.

Test product: **Straight Leg Raw Denim**. Sizes 30, 32, 34 and 36 are sold out; size 28 is in stock.
Dev theme product page: https://e-commerce-kjzekdun.myshopify.com/products/straight-leg-raw-denim?preview_theme_id=161131036844

Use a test email you own, such as `yourname+test@…`, never a customer's.

---

## 0. Before you start

- [ ] `shopify app dev` is running for practice-app. The proxy, pixel and theme blocks only work while it runs.
- [ ] Theme CLI is signed in. In `shopify-theme-project`, run `npm run login` and finish the sign-in in your normal browser.
- [ ] Claude has added the **Low stock badge** and **Back in stock alert** blocks to the dev theme's product template. You can also add them yourself: Theme editor (dev theme) → Product → Add block → Apps.

## 1. Restock page (practice-app, in the admin)

- [ ] Apps → practice-app → **Restock** opens with no "Unexpected Server Error".
- [ ] The summary shows a **Shoppers waiting** stat.
- [ ] **Export CSV** downloads a file with the **Shoppers waiting** and **Sold-out views (30d)** columns.
- [ ] Products, Health, History and Settings pages all open.

## 2. Back in stock: Notify me (dev theme)

- [ ] On the test product, choose a sold-out size (e.g. 30). A **Notify me** box appears.
- [ ] Choose size 28 (in stock). The box disappears.
- [ ] Back on size 30, enter the test email and submit. You see "Thanks! We'll email you once when it's back in stock."
- [ ] Submit the same email again. It still says thanks, and Restock still counts **1** (no duplicate).
- [ ] Enter `notanemail`. You get "Please enter a valid email address."
- [ ] In the admin **Restock** page, Dark Rinse / 30 shows **1 waiting** and sorts to the top. **Waitlist (1)** lists the test email.
- [ ] **Copy emails** copies the address.
- [ ] Restock size 30: Receive stock, or set quantity 1 in the editor.
  - [ ] It moves to **Back in stock: tell your shoppers**.
  - [ ] **View waitlist** → **Mark 1 as notified** shows a toast, and the row disappears.
- [ ] Set size 30 back to 0 if you want the product as it was.

## 3. Missed demand: sold-out views (web pixel)

- [ ] On the dev theme, accept the cookie/analytics banner if one appears. The pixel only counts shoppers who allow analytics.
- [ ] Open the test product and click through sizes 32 and 34 (sold out).
- [ ] Within a minute, Restock shows "… views while sold out" on those rows. Each size counts once per visit.
- [ ] Optional: Settings → Customer events lists **restock-demand-pixel** as connected.

## 4. Low stock badge (dev theme)

- [ ] On Restock, set the alert level for Straight Leg Raw Denim to **10**. Size 28 has about 10 in stock.
- [ ] Reload Restock once. That publishes the new level to the theme.
- [ ] On the dev theme, choose size 28. **"Only 10 left"** appears above the buttons.
- [ ] Choose a sold-out size. The badge disappears and **Notify me** shows instead.
- [ ] Set the alert level back afterwards.

## 5. Plain-text descriptions (practice-app)

- [ ] Edit a product with a simple description. It shows as plain text, not `<p>` tags.
- [ ] Add a blank line between two paragraphs and save. The storefront shows two paragraphs.
- [ ] Click **Edit as HTML**. The raw HTML shows. Switching back works.
- [ ] A product with a table or images in its description opens in HTML mode, with a note that plain text would lose formatting.

## 6. Cart total fix (dev theme)

- [ ] Add the denim size 28 to the cart, open `/cart?preview_theme_id=161131036844`, and type quantity **99**.
- [ ] You see "Only 10 items were added…", and the quantity box **and** the total both show the 10 that were added (≈ $1,120).
- [ ] Empty the cart afterwards.

## 7. Search page (dev theme)

- [ ] https://e-commerce-kjzekdun.myshopify.com/search?q=hoodie&preview_theme_id=161131036844 shows even rows of portrait cards, with no ragged gaps.
- [ ] Same check on a phone-width window.

## 8. Policy pages (dev theme)

Each should match the About Us page: same width, left-aligned large title, normal space under the header.

- [ ] `/policies/privacy-policy?preview_theme_id=161131036844`
- [ ] `/policies/refund-policy?preview_theme_id=161131036844`
- [ ] `/policies/terms-of-service?preview_theme_id=161131036844`
- [ ] `/policies/shipping-policy?preview_theme_id=161131036844`

## 9. Caps and bags removed (live store)

- [ ] Admin → Products: **Washed Twill Cap** and **Canvas Tote** are **Draft**.
- [ ] They don't appear in New Arrivals, Everyday Essentials, All products or the homepage.
- [ ] Search for `cap` and `tote` shows neither. Search was still catching up a few minutes after the change; tell Claude if they still show.

## 10. Size & Fit Guide (goodthings-app, after deploy)

- [ ] Only after `shopify app deploy` from goodthings-app (step 13).
- [ ] The guide shows on products with a size option (denim, tees), not on products without sizes.

## 11. Popup and chat bubble (app settings, no code)

- [ ] **Shopify Forms** app → the 10% popup: set it to show after a delay or on exit intent, not immediately.
- [ ] **Shopify Inbox** → Chat appearance: move the button so it doesn't cover Add to cart on mobile.

## 12. Email templates

- [ ] Open `shopify-theme-project/marketing/email-templates/README.md`, then build one campaign in **Marketing → Shopify Messaging** from a copy sheet.
- [ ] Send yourself a test and check it on a phone. Links open the right collection; prices match the store.

## 13. Going live (each needs your OK to Claude first)

- [ ] **Theme:** `npm run pull-live` → `git diff theme/` → `npm run push-live`. Ships cart.js and the policy CSS.
- [ ] **Theme setting:** on the live theme, Theme editor → Search → **Image ratio: Portrait**.
- [ ] **goodthings-app:** `shopify app deploy`. Ships the size guide fix.
- [ ] **practice-app:** `shopify app deploy`. Ships Notify me, the badge, the pixel and privacy webhooks. Then add the two blocks on the live theme in the theme editor.
- [ ] **GitHub:** push the branches and open PRs if you use them:
  - practice-app `feat/uk-product-sync-capstone`
  - theme `main`
  - goodthings-app `fix/size-guide-sized-products`

## Where the work is

| Repo | Branch | Commit |
| --- | --- | --- |
| practice-app | `feat/uk-product-sync-capstone` | `ed85d5a` new features + Restock crash fix |
| shopify-theme-project | `main` (merged from `fix/cart-errors-popups-size-guide`) | `c269de5` + merge `5f118bc` |
| goodthings-app | `fix/size-guide-sized-products` | `c9c399e` size guide only on sized products |

Nothing is pushed to GitHub, and nothing new is live except the Draft status of the cap and tote.
