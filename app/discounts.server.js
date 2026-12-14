/**
 * Discounts.
 *
 * - Lists every discount in the store (code and automatic, made here or in
 *   Shopify admin), so the merchant sees what already exists.
 * - Creates a percentage-off discount code for everyone, or only for customers
 *   with a tag (via a customer segment `customer_tags CONTAINS '<tag>'`, so
 *   Shopify enforces it at checkout).
 * - Blocks duplicates before creating: the same code, or an active/scheduled
 *   discount with the same % for the same customers.
 * - Suggests the customer tags that already exist in the store.
 *
 * MongoDB only remembers which discounts this app made (and the segment used
 * per tag); Shopify is the source of truth for everything shown.
 */
import mongoose from "mongoose";
import { connectMongo, defineModel } from "./db.mongo.server";
import { errorMessage, messages, run } from "./shopify-catalog.server";
import { SETUP_MESSAGE } from "./components/discount-ui";

export { SETUP_MESSAGE };

const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{3,29}$/;
const LIVE = new Set(["ACTIVE", "SCHEDULED"]);

/* --------------------------------- Model ---------------------------------- */

const discountRuleSchema = new mongoose.Schema(
  {
    shop: { type: String, required: true, index: true },
    tag: { type: String, default: "" }, // "" = all customers
    segmentId: { type: String, default: null },
    discountId: { type: String, required: true, unique: true },
    code: String,
    title: String,
    percent: Number,
    minSubtotal: { type: Number, default: null },
    endsAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { collection: "discount_rules", strict: false },
);

export const DiscountRule = defineModel("DiscountRule", discountRuleSchema);

/* ------------------------------- GraphQL ops ------------------------------ */

const CODE_FIELDS = "title status endsAt asyncUsageCount codes(first: 1) { nodes { code } }";

const STORE_DISCOUNTS = `#graphql
  query StoreDiscounts {
    discountNodes(first: 100, sortKey: CREATED_AT, reverse: true) {
      nodes {
        id
        discount {
          __typename
          ... on DiscountCodeBasic {
            ${CODE_FIELDS} summary
            customerGets { value { ... on DiscountPercentage { percentage } } }
            context { __typename ... on DiscountCustomerSegments { segments { id } } }
          }
          ... on DiscountCodeBxgy { ${CODE_FIELDS} summary }
          ... on DiscountCodeFreeShipping { ${CODE_FIELDS} summary }
          ... on DiscountCodeApp { ${CODE_FIELDS} }
          ... on DiscountAutomaticBasic { title status endsAt summary }
          ... on DiscountAutomaticBxgy { title status endsAt summary }
          ... on DiscountAutomaticFreeShipping { title status endsAt summary }
          ... on DiscountAutomaticApp { title status endsAt }
        }
      }
      pageInfo { hasNextPage }
    }
  }`;

const CUSTOMER_TAGS = `#graphql
  query CustomerTags {
    customers(first: 250, sortKey: UPDATED_AT, reverse: true) {
      nodes { tags }
      pageInfo { hasNextPage }
    }
  }`;

const DISCOUNT_BY_CODE = `#graphql
  query DiscountByCode($code: String!) {
    codeDiscountNodeByCode(code: $code) {
      id
      codeDiscount {
        ... on DiscountCodeBasic { title }
        ... on DiscountCodeBxgy { title }
        ... on DiscountCodeFreeShipping { title }
        ... on DiscountCodeApp { title }
      }
    }
  }`;

const SEGMENT_CREATE = `#graphql
  mutation TagSegmentCreate($name: String!, $query: String!) {
    segmentCreate(name: $name, query: $query) {
      segment { id name }
      userErrors { field message }
    }
  }`;

const SEGMENTS = `#graphql
  query TagSegments {
    segments(first: 250) { nodes { id name query } }
  }`;

const DISCOUNT_CREATE = `#graphql
  mutation DiscountCreate($input: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $input) {
      codeDiscountNode { id }
      userErrors { field code message }
    }
  }`;

const mutation = (name, field, payload) => `#graphql
  mutation ${name}($id: ID!) {
    ${field}(id: $id) {
      ${payload}
      userErrors { field message }
    }
  }`;

const ACTIONS = {
  code: {
    activate: ["discountCodeActivate", mutation("CodeActivate", "discountCodeActivate", "codeDiscountNode { id }")],
    deactivate: ["discountCodeDeactivate", mutation("CodeDeactivate", "discountCodeDeactivate", "codeDiscountNode { id }")],
    delete: ["discountCodeDelete", mutation("CodeDelete", "discountCodeDelete", "deletedCodeDiscountId")],
  },
  automatic: {
    activate: ["discountAutomaticActivate", mutation("AutoActivate", "discountAutomaticActivate", "automaticDiscountNode { id }")],
    deactivate: ["discountAutomaticDeactivate", mutation("AutoDeactivate", "discountAutomaticDeactivate", "automaticDiscountNode { id }")],
    delete: ["discountAutomaticDelete", mutation("AutoDelete", "discountAutomaticDelete", "deletedAutomaticDiscountId")],
  },
};

/* --------------------------------- Errors --------------------------------- */

const ACCESS_RE = /access denied|not approved|protected customer data|required access|write_customers|read_customers|write_discounts|read_discounts/i;

export function friendlyError(message) {
  return ACCESS_RE.test(message || "") ? SETUP_MESSAGE : message;
}

const general = (message) => ({ ok: false, userErrors: [{ field: null, message }] });

/* ------------------------------- Validation ------------------------------- */

const err = (field, message) => ({ field: [field], message });

/** Parse and validate the form. Returns { values } or { userErrors }. */
export function parseDiscountForm(form) {
  const errors = [];

  const audience = String(form.get("audience") || "all");
  const tag = audience === "tag" ? String(form.get("tag") || "").trim() : "";
  if (audience !== "all" && audience !== "tag") errors.push(err("audience", "Choose who can use it."));
  if (audience === "tag" && !TAG_RE.test(tag)) {
    errors.push(err("tag", "Pick a tag, or type one: letters, numbers, spaces, - or _ (up to 40)."));
  }

  const percentText = String(form.get("percent") ?? "").trim();
  const percent = Number(percentText);
  if (!/^\d+$/.test(percentText) || percent < 1 || percent > 100) {
    errors.push(err("percent", "Enter a whole number from 1 to 100."));
  }

  let code = String(form.get("code") || "").trim().toUpperCase().replace(/\s+/g, "-");
  if (code && !CODE_RE.test(code)) errors.push(err("code", "4–30 characters: letters, numbers, - or _."));
  if (!code && percent >= 1 && percent <= 100) {
    const prefix = tag.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "SAVE";
    code = `${prefix}${percent}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  }

  const minText = String(form.get("minSubtotal") ?? "").trim();
  const minSubtotal = minText === "" ? null : Number(minText);
  if (minText !== "" && (!Number.isFinite(minSubtotal) || minSubtotal < 0 || minSubtotal > 1_000_000)) {
    errors.push(err("minSubtotal", "Enter an amount, or leave it empty."));
  }

  const endsText = String(form.get("endsAt") || "").trim();
  let endsAt = null;
  if (endsText) {
    endsAt = new Date(`${endsText}T23:59:59Z`);
    if (Number.isNaN(endsAt.getTime())) errors.push(err("endsAt", "Pick a valid date."));
    else if (endsAt < new Date()) errors.push(err("endsAt", "Pick today or a later date."));
  }

  if (errors.length) return { userErrors: errors };
  return { values: { tag, percent, code, minSubtotal, endsAt } };
}

/* -------------------------------- Segments -------------------------------- */

const segmentQuery = (tag) => `customer_tags CONTAINS '${tag}'`;
const segmentName = (tag) => `Customers tagged ${tag}`;

/** The segment for this tag if one exists (ours from MongoDB, or any in Shopify). */
async function findSegment(admin, shop, tag) {
  const known = await DiscountRule.findOne({ shop, tag, segmentId: { $ne: null } }, { segmentId: 1 }).lean();
  if (known?.segmentId) return known.segmentId;
  const list = await run(admin, SEGMENTS, {}, null);
  const match = list.data?.segments?.nodes?.find(
    (s) => s.query?.trim() === segmentQuery(tag) || s.name === segmentName(tag),
  );
  return match?.id ?? null;
}

async function createSegment(admin, tag) {
  const created = await run(admin, SEGMENT_CREATE, { name: segmentName(tag), query: segmentQuery(tag) }, "segmentCreate");
  if (created.payload?.segment?.id) return created.payload.segment.id;
  throw new Error(friendlyError(messages(created.userErrors)));
}

/* ------------------------------ Store reads ------------------------------- */

const kindOf = (typename = "") => (typename.startsWith("DiscountAutomatic") ? "automatic" : "code");

/** Every discount in the store (newest first, up to 100). */
async function fetchStoreDiscounts(admin) {
  const { data, userErrors } = await run(admin, STORE_DISCOUNTS, {}, null);
  if (!data?.discountNodes) throw new Error(messages(userErrors) || "Couldn't load discounts.");
  return {
    truncated: Boolean(data.discountNodes.pageInfo?.hasNextPage),
    nodes: data.discountNodes.nodes.filter((n) => n.discount),
  };
}

/** Customer tags in the store with how many customers have each (recent 250 customers). */
async function fetchCustomerTags(admin) {
  const { data, userErrors } = await run(admin, CUSTOMER_TAGS, {}, null);
  if (!data?.customers) throw new Error(messages(userErrors) || "Couldn't load customer tags.");
  const counts = new Map();
  for (const c of data.customers.nodes) for (const t of c.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
  return {
    sampled: Boolean(data.customers.pageInfo?.hasNextPage),
    tags: [...counts]
      .map(([tag, customers]) => ({ tag, customers }))
      .sort((a, b) => b.customers - a.customers || a.tag.localeCompare(b.tag)),
  };
}

/** A live percentage code for the same customers and %, if any. */
function findSimilar(nodes, { percent, segmentId }) {
  return nodes.find((n) => {
    const d = n.discount;
    if (d.__typename !== "DiscountCodeBasic" || !LIVE.has(d.status)) return false;
    const pct = d.customerGets?.value?.percentage;
    if (pct == null || Math.round(pct * 100) !== percent) return false;
    if (!segmentId) return d.context?.__typename === "DiscountBuyerSelectionAll";
    const segments = d.context?.__typename === "DiscountCustomerSegments" ? d.context.segments.map((s) => s.id) : [];
    return segments.length === 1 && segments[0] === segmentId;
  });
}

/* -------------------------------- Actions --------------------------------- */

export async function createDiscount(admin, shop, values) {
  await connectMongo();

  // 1. Same code anywhere in the store?
  const byCode = await run(admin, DISCOUNT_BY_CODE, { code: values.code }, null);
  const clash = byCode.data?.codeDiscountNodeByCode;
  if (clash) {
    const title = clash.codeDiscount?.title ?? "another discount";
    return { ok: false, userErrors: [err("code", `${values.code} is already used by “${title}”.`)] };
  }

  // 2. Same % for the same customers already running?
  let segmentId = values.tag ? await findSegment(admin, shop, values.tag) : null;
  const { nodes } = await fetchStoreDiscounts(admin);
  if (!values.tag || segmentId) {
    const similar = findSimilar(nodes, { percent: values.percent, segmentId });
    if (similar) {
      const code = similar.discount.codes?.nodes?.[0]?.code ?? similar.discount.title;
      const who = values.tag ? `customers tagged ${values.tag}` : "all customers";
      return general(`A ${values.percent}% discount for ${who} already exists: ${code}. Pause or delete that one first.`);
    }
  }

  // 3. Create (the segment first, if this tag has none yet).
  if (values.tag && !segmentId) segmentId = await createSegment(admin, values.tag);
  const title = values.tag ? `${values.percent}% off for ${values.tag}` : `${values.percent}% off`;
  const input = {
    title: `${title} (${values.code})`,
    code: values.code,
    startsAt: new Date().toISOString(),
    endsAt: values.endsAt ? values.endsAt.toISOString() : null,
    context: segmentId ? { customerSegments: { add: [segmentId] } } : { all: "ALL" },
    customerGets: { value: { percentage: values.percent / 100 }, items: { all: true } },
    combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: true },
    ...(values.minSubtotal
      ? { minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: values.minSubtotal.toFixed(2) } } }
      : {}),
  };

  const { payload, userErrors } = await run(admin, DISCOUNT_CREATE, { input }, "discountCodeBasicCreate");
  const id = payload?.codeDiscountNode?.id;
  if (!id) {
    return {
      ok: false,
      userErrors: userErrors.map((e) => ({
        field: e.field?.includes("code") ? ["code"] : null,
        message: friendlyError(e.message),
      })),
    };
  }

  await DiscountRule.create({ shop, segmentId, discountId: id, title: input.title, ...values });
  return { ok: true, code: values.code, userErrors: [] };
}

/** Pause, turn on or delete any discount in the store. `id` is the DiscountNode id. */
export async function changeDiscount(admin, shop, { id, kind, intent }) {
  const action = ACTIONS[kind]?.[intent];
  const numeric = /^gid:\/\/shopify\/\w+\/(\d+)$/.exec(id)?.[1];
  if (!action || !numeric) return general("Unknown discount or action.");

  const nodeId = `gid://shopify/${kind === "automatic" ? "DiscountAutomaticNode" : "DiscountCodeNode"}/${numeric}`;
  const [key, operation] = action;
  const { userErrors } = await run(admin, operation, { id: nodeId }, key);
  if (userErrors.length) {
    return { ok: false, userErrors: userErrors.map((e) => ({ field: null, message: friendlyError(e.message) })) };
  }

  if (intent === "delete") {
    await connectMongo();
    await DiscountRule.deleteOne({ shop, discountId: { $in: [nodeId, id] } });
  }
  return { ok: true, userErrors: [] };
}

/* --------------------------------- Loader --------------------------------- */

/**
 * All store discounts + customer tags (two queries in parallel) + which ones
 * this app made. A failing tag lookup never blocks the discount list.
 */
export async function loadDiscountsPage(admin, shop) {
  await connectMongo();
  const [store, tags, ours] = await Promise.allSettled([
    fetchStoreDiscounts(admin),
    fetchCustomerTags(admin),
    DiscountRule.find({ shop }, { discountId: 1 }).lean(),
  ]);

  const failed = [store, tags].filter((r) => r.status === "rejected").map((r) => errorMessage(r.reason));
  const setupNeeded = failed.some((m) => ACCESS_RE.test(m));
  if (store.status === "rejected" && !setupNeeded) throw store.reason;

  const madeHere = new Set(
    (ours.status === "fulfilled" ? ours.value : []).map((r) => r.discountId.split("/").pop()),
  );

  return {
    setupNeeded,
    truncated: store.status === "fulfilled" && store.value.truncated,
    tags: tags.status === "fulfilled" ? tags.value.tags : [],
    tagsSampled: tags.status === "fulfilled" && tags.value.sampled,
    discounts: (store.status === "fulfilled" ? store.value.nodes : []).map(({ id, discount: d }) => {
      const numeric = id.split("/").pop();
      return {
        id,
        numericId: numeric,
        kind: kindOf(d.__typename),
        title: d.title,
        code: d.codes?.nodes?.[0]?.code ?? null,
        summary: d.summary ?? "",
        status: d.status,
        used: d.asyncUsageCount ?? null,
        endsAt: d.endsAt ?? null,
        madeHere: madeHere.has(numeric),
      };
    }),
  };
}
