/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Discounts: every discount in the store (so nothing gets created twice) and
 * a form to create a percentage-off code for everyone or for customers with a
 * tag. Existing customer tags are suggested so the merchant can pick one.
 */
import { useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { errorMessage } from "../shopify-catalog.server";
import { SETUP_MESSAGE } from "../components/discount-ui";
import { changeDiscount, createDiscount, friendlyError, loadDiscountsPage, parseDiscountForm } from "../discounts.server";
import { errorFor, useMutationToast } from "../components/catalog-ui";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  try {
    return { ...(await loadDiscountsPage(admin, session.shop)), loadError: null };
  } catch (error) {
    return { discounts: [], tags: [], setupNeeded: false, truncated: false, tagsSampled: false, loadError: friendlyError(errorMessage(error)) };
  }
};

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") || "");

  try {
    if (intent === "create") {
      const parsed = parseDiscountForm(form);
      if (parsed.userErrors) return { ok: false, intent, userErrors: parsed.userErrors };
      return { intent, ...(await createDiscount(admin, session.shop, parsed.values)) };
    }
    if (["activate", "deactivate", "delete"].includes(intent)) {
      const change = { id: String(form.get("id") || ""), kind: String(form.get("kind") || ""), intent };
      return { intent, ...(await changeDiscount(admin, session.shop, change)) };
    }
    return { ok: false, intent, userErrors: [{ field: null, message: `Unknown action "${intent}".` }] };
  } catch (error) {
    return { ok: false, intent, userErrors: [{ field: null, message: friendlyError(errorMessage(error)) }] };
  }
};

/* ---------------------------------- UI ------------------------------------ */

const DELETE_ID = "delete-discount-modal";

const STATUS_BADGE = {
  ACTIVE: { tone: "success", label: "Active" },
  SCHEDULED: { tone: "info", label: "Scheduled" },
  EXPIRED: { tone: "neutral", label: "Expired / paused" },
};

const formatDate = (iso) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "No end date";

export default function Discounts() {
  const { discounts, tags, tagsSampled, truncated, setupNeeded, loadError } = useLoaderData();
  const [toDelete, setToDelete] = useState(null);
  const remove = useFetcher();
  useMutationToast(remove, "Discount deleted", () => setToDelete(null));

  const removeFailed = remove.data?.ok === false ? remove.data.userErrors[0]?.message : null;

  return (
    <s-page heading="Discounts" inlineSize="large">
      <s-button slot="secondary-actions" href="shopify://admin/discounts" target="_blank">
        Open Shopify discounts
      </s-button>
      <s-stack direction="block" gap="base">
        {(setupNeeded || loadError) && (
          <s-banner tone="warning" heading="One setting needed">
            {loadError || SETUP_MESSAGE}
          </s-banner>
        )}

        <CreateForm tags={tags} tagsSampled={tagsSampled} />

        <s-section heading={`Discounts in your store (${discounts.length}${truncated ? "+" : ""})`} padding="none">
          {removeFailed && (
            <s-box padding="base">
              <s-banner tone="critical">{removeFailed}</s-banner>
            </s-box>
          )}
          {discounts.length === 0 ? (
            <s-box padding="base">
              <s-text color="subdued">No discounts yet. Create one above.</s-text>
            </s-box>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Discount</s-table-header>
                <s-table-header listSlot="labeled">Details</s-table-header>
                <s-table-header>Status</s-table-header>
                <s-table-header>Used</s-table-header>
                <s-table-header>Ends</s-table-header>
                <s-table-header>Actions</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {discounts.map((d) => (
                  <DiscountRow key={d.id} discount={d} onDelete={() => setToDelete(d)} />
                ))}
              </s-table-body>
            </s-table>
          )}
        </s-section>
      </s-stack>

      <s-modal id={DELETE_ID} heading="Delete discount?">
        <s-text>
          {toDelete
            ? `“${toDelete.code ?? toDelete.title}” will be deleted in Shopify. Customers can no longer use it. This can't be undone.`
            : ""}
        </s-text>
        <s-button
          slot="primary-action"
          variant="primary"
          tone="critical"
          commandFor={DELETE_ID}
          command="--hide"
          loading={remove.state !== "idle"}
          onClick={() =>
            toDelete && remove.submit({ intent: "delete", id: toDelete.id, kind: toDelete.kind }, { method: "post" })
          }
        >
          Delete
        </s-button>
        <s-button slot="secondary-actions" commandFor={DELETE_ID} command="--hide">
          Cancel
        </s-button>
      </s-modal>
    </s-page>
  );
}

function CreateForm({ tags, tagsSampled }) {
  const create = useFetcher();
  const formRef = useRef(null);
  const [audience, setAudience] = useState("all");
  const [tag, setTag] = useState("");

  useMutationToast(create, (data) => `Discount ${data.code} created`);
  // Clear the form after a successful create.
  useEffect(() => {
    if (create.state === "idle" && create.data?.ok) {
      formRef.current?.reset();
      setAudience("all");
      setTag("");
    }
  }, [create.state, create.data]);

  const errors = create.data?.ok === false ? create.data : null;
  const general = errors?.userErrors.filter((e) => !e.field) ?? [];
  const pickTag = (value) => {
    setAudience("tag");
    setTag(value);
  };

  return (
    <s-section heading="Create a discount code">
      <form
        ref={formRef}
        onSubmit={(event) => {
          event.preventDefault();
          create.submit(new FormData(event.currentTarget), { method: "post" });
        }}
      >
        <input type="hidden" name="intent" value="create" />
        <s-stack direction="block" gap="base">
          {general.length > 0 && <s-banner tone="critical">{general.map((e) => e.message).join(" ")}</s-banner>}
          <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
            <s-number-field
              label="Discount (%)"
              name="percent"
              value="10"
              min={1}
              max={100}
              step={1}
              inputMode="numeric"
              required
              error={errorFor(errors, "percent")}
            />
            <s-text-field
              label="Discount code"
              name="code"
              placeholder="Leave empty to generate one"
              autocomplete="off"
              error={errorFor(errors, "code")}
            />
            <s-select
              label="Who can use it"
              name="audience"
              value={audience}
              onChange={(event) => setAudience(event.currentTarget.value)}
              error={errorFor(errors, "audience")}
            >
              <s-option value="all">All customers</s-option>
              <s-option value="tag">Customers with a tag</s-option>
            </s-select>
            {audience === "tag" ? (
              <s-text-field
                label="Customer tag"
                name="tag"
                value={tag}
                onInput={(event) => setTag(event.currentTarget.value)}
                placeholder="Pick one below or type a tag"
                required
                error={errorFor(errors, "tag")}
              />
            ) : (
              <s-box />
            )}
          </s-grid>

          <TagSuggestions tags={tags} sampled={tagsSampled} selected={audience === "tag" ? tag : ""} onPick={pickTag} />

          <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
            <s-money-field
              label="Minimum order ($)"
              name="minSubtotal"
              min={0}
              details="Optional"
              error={errorFor(errors, "minSubtotal")}
            />
            <s-date-field
              label="End date"
              name="endsAt"
              allow={`${new Date().toISOString().slice(0, 10)}--`}
              details="Optional. Leave empty to keep it running."
              error={errorFor(errors, "endsAt")}
            />
          </s-grid>
          <s-stack direction="inline" justifyContent="space-between" alignItems="center">
            <s-text color="subdued">Checked first: the same code or the same % for the same customers won&apos;t be created twice.</s-text>
            <s-button type="submit" variant="primary" loading={create.state !== "idle"}>
              Create discount
            </s-button>
          </s-stack>
        </s-stack>
      </form>
    </s-section>
  );
}

function TagSuggestions({ tags, sampled, selected, onPick }) {
  if (tags.length === 0) {
    return (
      <s-text color="subdued">
        No customer tags yet. To give a discount to a group (e.g. VIP), add a tag to those customers in Shopify →
        Customers.
      </s-text>
    );
  }
  return (
    <s-stack direction="block" gap="small-200">
      <s-text color="subdued">
        {`Customer tags in your store${sampled ? " (from your 250 most recent customers)" : ""}: click one to use it`}
      </s-text>
      <s-stack direction="inline" gap="small-200">
        {tags.slice(0, 30).map(({ tag, customers }) => (
          <s-button
            key={tag}
            variant={selected === tag ? "primary" : "secondary"}
            onClick={() => onPick(tag)}
            accessibilityLabel={`Use tag ${tag}`}
          >
            {`${tag} · ${customers}`}
          </s-button>
        ))}
      </s-stack>
    </s-stack>
  );
}

function DiscountRow({ discount: d, onDelete }) {
  const fetcher = useFetcher();
  const busy = fetcher.state !== "idle";
  const intent = fetcher.formData?.get("intent");
  useMutationToast(fetcher, (data) => (data.intent === "activate" ? "Discount turned on" : "Discount paused"));
  const failed = fetcher.data?.ok === false ? fetcher.data.userErrors[0]?.message : null;
  const badge = STATUS_BADGE[d.status] ?? { tone: "neutral", label: d.status };
  const send = (next) => fetcher.submit({ intent: next, id: d.id, kind: d.kind }, { method: "post" });

  return (
    <s-table-row>
      <s-table-cell>
        <s-stack direction="block" gap="small-300">
          <s-link href={`shopify://admin/discounts/${d.numericId}`} target="_blank">
            {d.code ?? d.title}
          </s-link>
          <s-stack direction="inline" gap="small-300">
            <s-badge>{d.kind === "automatic" ? "Automatic" : "Code"}</s-badge>
            {d.madeHere && <s-badge tone="info">Made in this app</s-badge>}
          </s-stack>
          {failed && <s-text tone="critical">{failed}</s-text>}
        </s-stack>
      </s-table-cell>
      <s-table-cell>{d.summary || d.title}</s-table-cell>
      <s-table-cell>
        <s-badge tone={badge.tone}>{badge.label}</s-badge>
      </s-table-cell>
      <s-table-cell>{d.used == null ? "—" : String(d.used)}</s-table-cell>
      <s-table-cell>{formatDate(d.endsAt)}</s-table-cell>
      <s-table-cell>
        <s-stack direction="inline" gap="small-200">
          {d.status === "ACTIVE" ? (
            <s-button variant="tertiary" loading={busy && intent === "deactivate"} disabled={busy} onClick={() => send("deactivate")}>
              Pause
            </s-button>
          ) : (
            <s-button variant="tertiary" loading={busy && intent === "activate"} disabled={busy} onClick={() => send("activate")}>
              Turn on
            </s-button>
          )}
          <s-button variant="tertiary" tone="critical" disabled={busy} commandFor={DELETE_ID} command="--show" onClick={onDelete}>
            Delete
          </s-button>
        </s-stack>
      </s-table-cell>
    </s-table-row>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
