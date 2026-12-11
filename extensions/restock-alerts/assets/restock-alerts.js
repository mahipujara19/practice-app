// Storefront side of the Restock app: the "Notify me" form and the
// "Only N left" badge. Both follow the selected variant without a reload.
(function () {
  if (window.__restockAlerts) return;
  window.__restockAlerts = true;

  // ---- Variant tracking (Dawn pub/sub, form inputs, ?variant= in the URL) ----
  const listeners = new Set();
  const notify = (id) => id && listeners.forEach((fn) => fn(String(id)));
  const fromUrl = () => new URLSearchParams(window.location.search).get('variant');

  if (typeof window.subscribe === 'function' && window.PUB_SUB_EVENTS?.variantChange) {
    window.subscribe(window.PUB_SUB_EVENTS.variantChange, (event) => notify(event?.data?.variant?.id));
  }
  document.addEventListener('change', (event) => {
    if (event.target?.name === 'id' && event.target.closest('form[action*="/cart/add"]')) notify(event.target.value);
  });
  window.addEventListener('popstate', () => notify(fromUrl()));

  const readJson = (root, selector) => {
    try {
      return JSON.parse(root.querySelector(selector)?.textContent || '[]');
    } catch {
      return [];
    }
  };
  const initialVariant = () =>
    fromUrl() || document.querySelector('form[action*="/cart/add"] [name="id"]')?.value || null;

  // ---- Sold-out view → web pixel (only reaches pixels if the shopper consented) ----
  const reported = new Set();
  function reportSoldOutView(productId, variantId) {
    if (reported.has(variantId)) return;
    reported.add(variantId);
    try {
      window.Shopify?.analytics?.publish?.('restock_sold_out_viewed', { productId, variantId });
    } catch {
      /* analytics not available (e.g. theme editor) */
    }
  }

  // ---- "Notify me" ----
  class RestockNotify extends HTMLElement {
    connectedCallback() {
      this.variants = new Map(readJson(this, '.restock-notify__data').map((v) => [String(v.id), v]));
      this.panel = this.querySelector('.restock-notify__panel');
      this.form = this.querySelector('form');
      this.message = this.querySelector('.restock-notify__message');
      this.button = this.querySelector('button[type="submit"]');
      this.onVariant = (id) => this.update(id);
      listeners.add(this.onVariant);
      this.form.addEventListener('submit', (event) => this.submit(event));
      this.update(initialVariant() || this.form.variant_id.value);
    }

    disconnectedCallback() {
      listeners.delete(this.onVariant);
    }

    update(id) {
      const variant = this.variants.get(String(id));
      if (!variant) return;
      this.form.variant_id.value = variant.id;
      const soldOut = !variant.available;
      if (!window.Shopify?.designMode) this.panel.hidden = !soldOut;
      if (soldOut) reportSoldOutView(this.dataset.productId, String(variant.id));
      if (this.lastId !== String(variant.id)) this.setMessage('', false);
      this.lastId = String(variant.id);
    }

    setMessage(text, isError) {
      this.message.textContent = text;
      this.message.classList.toggle('is-error', Boolean(isError));
    }

    async submit(event) {
      event.preventDefault();
      const email = this.form.email.value.trim();
      if (!this.form.email.checkValidity() || !email) {
        this.setMessage(this.form.email.validationMessage || 'Please enter a valid email address.', true);
        this.form.email.focus();
        return;
      }
      const label = this.button.textContent;
      this.button.disabled = true;
      this.button.textContent = this.dataset.textSending;
      try {
        const response = await fetch(this.dataset.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(Object.fromEntries(new FormData(this.form))),
        });
        const result = await response.json().catch(() => ({}));
        this.setMessage(result.message || this.dataset.textError, !result.ok);
        if (result.ok) this.form.email.value = '';
      } catch {
        this.setMessage(this.dataset.textError, true);
      } finally {
        this.button.disabled = false;
        this.button.textContent = label;
      }
    }
  }

  // ---- "Only N left" ----
  class RestockBadge extends HTMLElement {
    connectedCallback() {
      this.variants = new Map(readJson(this, '.restock-badge__data').map((v) => [String(v.id), v]));
      this.pill = this.querySelector('.restock-badge__pill');
      this.text = this.querySelector('.restock-badge__text');
      this.level = Number(this.dataset.level) || 0;
      this.onVariant = (id) => this.update(id);
      listeners.add(this.onVariant);
      this.update(initialVariant());
    }

    disconnectedCallback() {
      listeners.delete(this.onVariant);
    }

    update(id) {
      const v = this.variants.get(String(id));
      if (!v || window.Shopify?.designMode) return;
      const show = v.available && v.tracked === 'shopify' && v.policy === 'deny' && v.qty > 0 && v.qty <= this.level;
      this.pill.hidden = !show;
      if (show) this.text.textContent = this.dataset.text.replace('[count]', v.qty);
    }
  }

  if (!customElements.get('restock-notify')) customElements.define('restock-notify', RestockNotify);
  if (!customElements.get('restock-badge')) customElements.define('restock-badge', RestockBadge);
})();
