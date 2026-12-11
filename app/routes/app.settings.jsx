/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Settings: stock alert level, forecast windows and Slack restock alerts.
 */
import { useRef } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { getSettings, updateSettings } from "../db.mongo.server";
import { canReadOrders, isSlackWebhook, sendRestockDigest } from "../insights.server";
import { clampThreshold, errorMessage } from "../shopify-catalog.server";
import { errorFor, formatDateTime, useErrorToast, useMutationToast } from "../components/catalog-ui";
import { syncStorefrontSetupInBackground } from "../storefront-setup.server";

const WINDOWS = [7, 14, 30, 60];

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  syncStorefrontSetupInBackground(admin, session.shop);
  try {
    const s = await getSettings(session.shop);
    return {
      settings: {
        lowStockDefault: s.lowStockDefault,
        coverDays: s.coverDays,
        salesWindowDays: s.salesWindowDays,
        // Never send the full secret URL back to the browser.
        slackConfigured: Boolean(s.slackWebhookUrl),
        slackHint: s.slackWebhookUrl ? `…${s.slackWebhookUrl.slice(-6)}` : "",
        dailyDigest: s.dailyDigest,
        lastDigestAt: s.lastDigestAt,
        customThresholds: Object.keys(s.thresholds ?? {}).length,
      },
      loadError: null,
    };
  } catch (error) {
    return { settings: null, loadError: errorMessage(error) };
  }
};

export const action = async ({ request }) => {
  const { admin, session, scopes } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  const errors = [];
  const fail = (field, message) => errors.push({ field: [field], message });

  try {
    if (intent === "save") {
      const lowStock = String(form.get("lowStockDefault") ?? "").trim();
      const cover = String(form.get("coverDays") ?? "").trim();
      const window = Number(form.get("salesWindowDays"));
      const slack = String(form.get("slackWebhookUrl") ?? "").trim();
      const removeSlack = form.get("removeSlack") === "1";
      const dailyDigest = form.get("dailyDigest") === "on";

      if (!/^\d+$/.test(lowStock) || Number(lowStock) > 1000) fail("lowStockDefault", "Enter a whole number from 0 to 1000.");
      if (!/^\d+$/.test(cover) || Number(cover) < 1 || Number(cover) > 365) fail("coverDays", "Enter 1 to 365 days.");
      if (!WINDOWS.includes(window)) fail("salesWindowDays", "Choose a window.");
      if (slack && !isSlackWebhook(slack)) {
        fail("slackWebhookUrl", "Paste a Slack incoming webhook URL (https://hooks.slack.com/services/…).");
      }
      if (errors.length) return { ok: false, intent, userErrors: errors };

      const current = await getSettings(shop);
      const slackUrl = removeSlack ? "" : slack || current.slackWebhookUrl;
      if (dailyDigest && !slackUrl) {
        fail("dailyDigest", "Add a Slack webhook first.");
        return { ok: false, intent, userErrors: errors };
      }
      await updateSettings(shop, {
        lowStockDefault: clampThreshold(lowStock),
        coverDays: Number(cover),
        salesWindowDays: window,
        slackWebhookUrl: slackUrl,
        dailyDigest: Boolean(slackUrl) && dailyDigest,
      });
      return { ok: true, intent, userErrors: [] };
    }

    if (intent === "test") {
      const result = await sendRestockDigest(admin, shop, {
        canReadOrders: await canReadOrders(scopes),
        force: true,
      });
      return result.sent
        ? { ok: true, intent, userErrors: [] }
        : { ok: false, intent, userErrors: [{ field: null, message: result.reason }] };
    }

    if (intent === "resetThresholds") {
      await updateSettings(shop, { thresholds: {} });
      return { ok: true, intent, userErrors: [] };
    }

    return { ok: false, intent, userErrors: [{ field: null, message: `Unknown action "${intent}".` }] };
  } catch (error) {
    return { ok: false, intent, userErrors: [{ field: null, message: errorMessage(error) }] };
  }
};

export default function Settings() {
  const { settings, loadError } = useLoaderData();
  const save = useFetcher();
  const test = useFetcher();
  const reset = useFetcher();
  const formRef = useRef(null);
  useMutationToast(save, "Settings saved");
  useMutationToast(test, "Test report sent to Slack");
  useErrorToast(test, "Couldn't send to Slack");
  useMutationToast(reset, "Product alert levels reset to the store default");

  const errors = save.data?.ok === false ? save.data : null;
  const submit = (event) => {
    event.preventDefault();
    save.submit(new FormData(event.currentTarget), { method: "post" });
  };

  if (loadError) {
    return (
      <s-page heading="Settings">
        <s-banner tone="critical" heading="Couldn't load settings">
          {loadError}
        </s-banner>
      </s-page>
    );
  }

  return (
    <s-page heading="Settings">
      <s-button
        slot="primary-action"
        variant="primary"
        loading={save.state !== "idle"}
        onClick={() => formRef.current?.requestSubmit()}
      >
        Save
      </s-button>

      <form ref={formRef} onSubmit={submit}>
        <input type="hidden" name="intent" value="save" />
        <s-stack direction="block" gap="base">
          {errors && !errors.userErrors.some((e) => e.field) && (
            <s-banner tone="critical">{errors.userErrors[0]?.message}</s-banner>
          )}

          <s-section heading="Stock alerts">
            <s-stack direction="block" gap="base">
              <s-number-field
                label="Alert when a variant has this many or fewer"
                name="lowStockDefault"
                value={String(settings.lowStockDefault)}
                min={0}
                max={1000}
                step={1}
                inputMode="numeric"
                details="Used for the Low / sold out filter, the Restock page and Slack alerts. Set a different level per product in its editor or on the Restock page."
                error={errorFor(errors, "lowStockDefault")}
              />
              {settings.customThresholds > 0 && (
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text color="subdued">
                    {`${settings.customThresholds} product${settings.customThresholds === 1 ? " has" : "s have"} its own alert level.`}
                  </s-text>
                  <s-button
                    variant="tertiary"
                    loading={reset.state !== "idle"}
                    onClick={() => reset.submit({ intent: "resetThresholds" }, { method: "post" })}
                  >
                    Reset all to default
                  </s-button>
                </s-stack>
              )}
            </s-stack>
          </s-section>

          <s-section heading="Sales forecasts">
            <s-grid gridTemplateColumns="1fr 1fr" gap="base" alignItems="start">
              <s-select
                label="Measure sales over"
                name="salesWindowDays"
                value={String(settings.salesWindowDays)}
                error={errorFor(errors, "salesWindowDays")}
              >
                {WINDOWS.map((days) => (
                  <s-option key={days} value={String(days)}>
                    {`Last ${days} days`}
                  </s-option>
                ))}
              </s-select>
              <s-number-field
                label="Reorder enough for (days)"
                name="coverDays"
                value={String(settings.coverDays)}
                min={1}
                max={365}
                step={1}
                inputMode="numeric"
                details="Suggested reorder = daily sales × these days, minus stock on hand."
                error={errorFor(errors, "coverDays")}
              />
            </s-grid>
          </s-section>

          <s-section heading="Slack restock alerts">
            <s-stack direction="block" gap="base">
              <s-paragraph color="subdued">
                Get the sold-out and low-stock list in a Slack channel. Create an
                incoming webhook in Slack (Apps → Incoming Webhooks) and paste its URL here.
              </s-paragraph>
              <s-url-field
                label="Slack webhook URL"
                name="slackWebhookUrl"
                placeholder={
                  settings.slackConfigured
                    ? `Connected (${settings.slackHint}). Paste a new URL to replace it.`
                    : "https://hooks.slack.com/services/…"
                }
                autocomplete="off"
                error={errorFor(errors, "slackWebhookUrl")}
              />
              <s-checkbox
                name="dailyDigest"
                label="Send the restock list every morning"
                checked={settings.dailyDigest}
                details={
                  settings.lastDigestAt
                    ? `Last sent ${formatDateTime(settings.lastDigestAt, "UTC")} UTC. Nothing is sent on days when nothing is low.`
                    : "Nothing is sent on days when nothing is low."
                }
                error={errorFor(errors, "dailyDigest")}
              />
              {settings.slackConfigured && (
                <s-stack direction="inline" gap="small-200">
                  <s-button
                    icon="send"
                    loading={test.state !== "idle"}
                    onClick={() => test.submit({ intent: "test" }, { method: "post" })}
                  >
                    Send a test report now
                  </s-button>
                  <s-button
                    variant="tertiary"
                    tone="critical"
                    onClick={() =>
                      save.submit(
                        (() => {
                          const data = new FormData(formRef.current);
                          data.set("removeSlack", "1");
                          data.delete("dailyDigest");
                          return data;
                        })(),
                        { method: "post" },
                      )
                    }
                  >
                    Disconnect Slack
                  </s-button>
                </s-stack>
              )}
            </s-stack>
          </s-section>
        </s-stack>
      </form>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
