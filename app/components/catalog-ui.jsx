/* eslint-disable react/prop-types -- small private components */
/**
 * UI pieces for the products page (/app). Client-safe: no server imports.
 */
import { useEffect, useRef, useState } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";

/* -------------------------------- Constants ------------------------------- */

export const STATUSES = ["ACTIVE", "DRAFT", "ARCHIVED"];

export const STATUS_LABELS = {
  ALL: "All statuses",
  ACTIVE: "Active",
  DRAFT: "Draft",
  ARCHIVED: "Archived",
};

export const STATUS_TONES = {
  ACTIVE: "success",
  DRAFT: "info",
  ARCHIVED: "neutral",
};


/* ---------------------------------- Hooks --------------------------------- */

/** Returns a callback with stable identity that always calls the latest fn. */
export function useStableCallback(fn) {
  const ref = useRef(fn);
  ref.current = fn;
  const [stable] = useState(() => (...args) => ref.current(...args));
  return stable;
}

/**
 * Show an App Bridge toast once per successful fetcher response, then call
 * `onSuccess`. `message` can be a string or a function of the response
 * returning a string or { message, action, onAction } (e.g. an Undo button).
 */
export function useMutationToast(fetcher, message, onSuccess) {
  const shopify = useAppBridge();
  const lastHandled = useRef(null);

  useEffect(() => {
    const data = fetcher.data;
    if (fetcher.state !== "idle" || !data || lastHandled.current === data) return;
    lastHandled.current = data;

    if (data.ok) {
      const result = typeof message === "function" ? message(data) : message;
      if (typeof result === "string" && result) shopify.toast.show(result);
      else if (result?.message) {
        shopify.toast.show(result.message, {
          duration: result.action ? 8000 : undefined,
          action: result.action,
          onAction: result.onAction,
        });
      }
      onSuccess?.(data);
    }
  }, [fetcher.state, fetcher.data, message, onSuccess, shopify]);
}

/* --------------------------------- Errors --------------------------------- */

/** First userError for an input field (for inline field errors). */
export function errorFor(data, name) {
  return data?.userErrors?.find((e) => e.field?.at(-1) === name)?.message;
}

/** userErrors that aren't tied to a field rendered inline. */
export function generalErrors(data, inlineFields) {
  return (data?.userErrors ?? []).filter(
    (e) => !inlineFields.includes(e.field?.at(-1)),
  );
}

/* ------------------------------- Formatting ------------------------------- */

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatUsd(amount) {
  if (amount == null || amount === "") return "—";
  return usd.format(Number(amount));
}

/** dd/mm/yyyy in the shop's timezone (same on server and client). */
export function formatDate(iso, timezone) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: timezone,
  }).format(new Date(iso));
}

/** dd/mm/yyyy hh:mm in the shop's timezone. */
export function formatDateTime(iso, timezone) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: timezone,
  }).format(new Date(iso));
}

/** Subscribe to a Polaris web-component event (React 18 doesn't wire these). */
export function useElementEvent(ref, eventName, handler) {
  const stable = useStableCallback(handler);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    element.addEventListener(eventName, stable);
    return () => element.removeEventListener(eventName, stable);
  }, [ref, eventName, stable]);
}

/** Toast the first userError of a failed fetcher response. */
export function useErrorToast(fetcher, fallback) {
  const shopify = useAppBridge();
  const lastHandled = useRef(null);
  useEffect(() => {
    const data = fetcher.data;
    if (fetcher.state !== "idle" || !data || data.ok !== false || lastHandled.current === data) return;
    lastHandled.current = data;
    shopify.toast.show(data.userErrors?.[0]?.message ?? data.error ?? fallback, { isError: true });
  }, [fetcher.state, fetcher.data, fallback, shopify]);
}

/* ------------------------------- Components ------------------------------- */

export function ErrorBanner({ heading, errors }) {
  if (!errors?.length) return null;
  return (
    <s-banner tone="critical" heading={heading}>
      <s-unordered-list>
        {errors.map((error, index) => (
          <s-list-item key={index}>{error.message}</s-list-item>
        ))}
      </s-unordered-list>
    </s-banner>
  );
}

export function WarningBanner({ heading, warnings }) {
  if (!warnings?.length) return null;
  return (
    <s-banner tone="warning" heading={heading}>
      <s-unordered-list>
        {warnings.map((warning, index) => (
          <s-list-item key={index}>{warning}</s-list-item>
        ))}
      </s-unordered-list>
    </s-banner>
  );
}

/** Status <s-select>. Uncontrolled: the initial value is set via `value`. */
export function StatusSelect({
  label,
  name = "status",
  value,
  options,
  error = undefined,
  details = undefined,
}) {
  return (
    <s-select label={label} name={name} value={value} error={error} details={details}>
      {options.map((status) => (
        <s-option key={status} value={status}>
          {STATUS_LABELS[status]}
        </s-option>
      ))}
    </s-select>
  );
}

export function StatusBadge({ status }) {
  return (
    <s-badge tone={STATUS_TONES[status] ?? "neutral"}>
      {STATUS_LABELS[status] ?? status}
    </s-badge>
  );
}

export function OnlineStoreBadge({ published }) {
  if (published == null) return <s-text color="subdued">—</s-text>;
  return published ? (
    <s-badge tone="success" icon="globe">Published</s-badge>
  ) : (
    <s-badge tone="neutral">Not published</s-badge>
  );
}

/**
 * Delete confirmation. Open it with a button that has
 * commandFor="delete-product-modal" command="--show". `fetcher` posts
 * { intent: "delete", id } to the current route.
 */
export function DeleteProductModal({ product, fetcher }) {
  const isDeleting = fetcher.state !== "idle";

  const confirmDelete = () => {
    if (!product) return;
    fetcher.submit({ intent: "delete", id: product.id, title: product.title }, { method: "post" });
  };

  return (
    <s-modal id="delete-product-modal" heading="Delete product?">
      <s-paragraph>
        Delete <s-text type="strong">{product?.title ?? "this product"}</s-text>?
        It&apos;s removed from Shopify and every sales channel. This can&apos;t
        be undone.
      </s-paragraph>

      <s-button
        slot="primary-action"
        variant="primary"
        tone="critical"
        loading={isDeleting}
        commandFor="delete-product-modal"
        command="--hide"
        onClick={confirmDelete}
      >
        Delete product
      </s-button>
      <s-button slot="secondary-actions" commandFor="delete-product-modal" command="--hide">
        Cancel
      </s-button>
    </s-modal>
  );
}
