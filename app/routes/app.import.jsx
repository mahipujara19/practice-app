/* eslint-disable react/prop-types -- components are private to this route */
/**
 * Import products from CSV: choose a file → preview every row (errors and
 * duplicates flagged before anything is created) → import the ready rows in
 * small batches with live progress → per-row results with links.
 */
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { saveFile } from "../components/csv-download";

const BATCH = 5; // matches IMPORT_BATCH on the server
const MAX_BYTES = 2 * 1024 * 1024;

const TEMPLATE = [
  "title,status,price,compareAtPrice,sku,inventoryQuantity,productType,vendor,imageUrl,description",
  "Linen Overshirt,ACTIVE,68.00,85.00,LIN-OVR-001,24,Shirts,Goodthings,,\"Relaxed fit in breathable washed linen.\"",
  "Ribbed Beanie,DRAFT,22.00,,BEANIE-RIB-001,40,Hats,Goodthings,,Soft ribbed knit for colder days.",
].join("\n");

export const loader = async ({ request }) => {
  await authenticate.admin(request);
  return null;
};

const OUTCOME = {
  ready: { tone: "success", label: "Ready" },
  invalid: { tone: "critical", label: "Needs fixing" },
  duplicate: { tone: "warning", label: "Already exists" },
};

async function post(body) {
  const form = new FormData();
  Object.entries(body).forEach(([k, v]) => form.set(k, v));
  const response = await fetch("/api/import", { method: "POST", body: form });
  const data = await response.json().catch(() => ({ error: `Request failed (${response.status})` }));
  if (!response.ok || data.error) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

const productUrl = (gid) => `shopify://admin/products/${String(gid).split("/").pop()}`;

export default function ImportProducts() {
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const fileInput = useRef(null);
  const [file, setFile] = useState(null); // { name, text }
  const [preview, setPreview] = useState(null); // { rows, unknownColumns }
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(""); // "" | "preview" | "import"
  const [results, setResults] = useState({}); // line -> result
  const [done, setDone] = useState(0);

  const ready = useMemo(() => (preview?.rows ?? []).filter((r) => r.outcome === "ready"), [preview]);
  const counts = useMemo(() => {
    const c = { ready: 0, invalid: 0, duplicate: 0 };
    for (const r of preview?.rows ?? []) c[r.outcome] += 1;
    return c;
  }, [preview]);
  const imported = Object.values(results).filter((r) => r.ok).length;
  const failed = Object.values(results).filter((r) => !r.ok).length;
  const finished = ready.length > 0 && done === ready.length && busy === "";

  const reset = () => {
    setFile(null);
    setPreview(null);
    setError("");
    setResults({});
    setDone(0);
    if (fileInput.current) fileInput.current.value = "";
  };

  const onFile = async (event) => {
    const chosen = event.currentTarget.files?.[0];
    setPreview(null);
    setResults({});
    setDone(0);
    setError("");
    if (!chosen) return setFile(null);
    if (!/\.csv$/i.test(chosen.name)) return setError("Choose a .csv file. In Excel or Google Sheets use File → Download → CSV.");
    if (chosen.size > MAX_BYTES) return setError("The file is larger than 2 MB. Split it into smaller files.");
    const text = await chosen.text();
    setFile({ name: chosen.name, text });
    setBusy("preview");
    try {
      setPreview(await post({ intent: "preview", csv: text }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };

  const runImport = async () => {
    setBusy("import");
    setResults({});
    setDone(0);
    let count = 0;
    let created = 0;
    for (let i = 0; i < ready.length; i += BATCH) {
      const batch = ready.slice(i, i + BATCH).map((r) => r.line);
      try {
        const { results: batchResults } = await post({ intent: "import", csv: file.text, lines: batch.join(",") });
        setResults((prev) => {
          const next = { ...prev };
          for (const r of batchResults) next[r.line] = r;
          return next;
        });
        created += batchResults.filter((r) => r.ok).length;
      } catch (e) {
        setResults((prev) => {
          const next = { ...prev };
          for (const line of batch) next[line] = { line, ok: false, message: e.message };
          return next;
        });
      }
      count += batch.length;
      setDone(count);
    }
    setBusy("");
    shopify.toast.show(`${created} of ${ready.length} products imported`, { isError: created === 0 });
  };

  const rows = preview?.rows ?? [];

  return (
    <s-page heading="Import products">
      <s-button slot="secondary-actions" onClick={() => saveFile(TEMPLATE, "product-import-template.csv")}>
        Download template
      </s-button>

      <s-stack direction="block" gap="base">
        <s-section heading="1. Choose a CSV file">
          <s-stack direction="block" gap="small-300">
            <s-paragraph>
              One product per row. Only <s-text type="strong">title</s-text> is required. Works with the template
              and with a product export from Shopify. Products saved as Active are published to the Online Store,
              like products made in the editor.
            </s-paragraph>
            <input ref={fileInput} type="file" accept=".csv,text/csv" onChange={onFile} disabled={busy !== ""} />
            <s-text color="subdued">
              {file ? `${file.name} · ${rows.length} products` : "Up to 200 products and 2 MB per file."}
            </s-text>
            {busy === "preview" && <s-text color="subdued">Checking every row…</s-text>}
            {error && <s-banner tone="critical">{error}</s-banner>}
          </s-stack>
        </s-section>

        <s-section heading="Columns">
          <s-paragraph>
            title, status (Active or Draft, default Draft), price, compareAtPrice, sku, inventoryQuantity,
            productType, vendor, imageUrl (https), description. Shopify export names such as “Variant Price” and
            “Body (HTML)” are recognised too.
          </s-paragraph>
        </s-section>

        {preview && (
          <s-section heading={finished ? "3. Results" : "2. Check and import"}>
            <s-stack direction="block" gap="base">
              {preview.unknownColumns?.length > 0 && (
                <s-banner tone="info">Ignored columns: {preview.unknownColumns.join(", ")}</s-banner>
              )}

              {!finished && (
                <s-stack direction="inline" gap="small-300" alignItems="center">
                  <s-badge tone="success">{counts.ready} ready</s-badge>
                  {counts.invalid > 0 && <s-badge tone="critical">{counts.invalid} need fixing</s-badge>}
                  {counts.duplicate > 0 && <s-badge tone="warning">{counts.duplicate} already exist</s-badge>}
                </s-stack>
              )}

              {busy === "import" && (
                <s-banner tone="info">
                  Importing {done} of {ready.length}… keep this page open.
                </s-banner>
              )}

              {finished && (
                <s-banner tone={failed ? "warning" : "success"}>
                  {imported} of {ready.length} products imported
                  {failed ? `, ${failed} failed (see below)` : ""}.
                  {counts.invalid + counts.duplicate > 0 && ` ${counts.invalid + counts.duplicate} rows were skipped.`}
                </s-banner>
              )}

              <s-table>
                <s-table-header-row>
                  <s-table-header>Row</s-table-header>
                  <s-table-header listSlot="primary">Product</s-table-header>
                  <s-table-header>Status</s-table-header>
                  <s-table-header>Price</s-table-header>
                  <s-table-header>Stock</s-table-header>
                  <s-table-header>Result</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {rows.map((row) => {
                    const result = results[row.line];
                    return (
                      <s-table-row key={row.line}>
                        <s-table-cell>{row.line}</s-table-cell>
                        <s-table-cell>
                          {result?.ok ? (
                            <s-link href={productUrl(result.id)} target="_blank">{row.title}</s-link>
                          ) : (
                            row.title
                          )}
                        </s-table-cell>
                        <s-table-cell>{row.status === "ACTIVE" ? "Active" : row.status === "DRAFT" ? "Draft" : row.status}</s-table-cell>
                        <s-table-cell>{row.price ? `$${row.price}` : "—"}</s-table-cell>
                        <s-table-cell>{row.inventoryQuantity || "—"}</s-table-cell>
                        <s-table-cell>
                          <ResultCell row={row} result={result} />
                        </s-table-cell>
                      </s-table-row>
                    );
                  })}
                </s-table-body>
              </s-table>

              <s-stack direction="inline" gap="small-300">
                {!finished && (
                  <s-button
                    variant="primary"
                    onClick={runImport}
                    disabled={!ready.length || busy !== ""}
                    loading={busy === "import" || undefined}
                  >
                    {ready.length ? `Import ${ready.length} product${ready.length === 1 ? "" : "s"}` : "Nothing to import"}
                  </s-button>
                )}
                {finished && (
                  <s-button variant="primary" onClick={() => navigate("/app")}>
                    View products
                  </s-button>
                )}
                <s-button onClick={reset} disabled={busy !== ""}>
                  {finished ? "Import another file" : "Choose a different file"}
                </s-button>
              </s-stack>
            </s-stack>
          </s-section>
        )}
      </s-stack>
    </s-page>
  );
}

function ResultCell({ row, result }) {
  if (result?.ok) {
    return (
      <s-stack direction="block" gap="small-500">
        <s-badge tone="success">{result.published ? "Imported · live" : "Imported"}</s-badge>
        {result.warnings?.map((w) => (
          <s-text key={w} color="subdued">{w}</s-text>
        ))}
      </s-stack>
    );
  }
  if (result) {
    return (
      <s-stack direction="block" gap="small-500">
        <s-badge tone="critical">Failed</s-badge>
        <s-text color="subdued">{result.message}</s-text>
      </s-stack>
    );
  }
  const outcome = OUTCOME[row.outcome];
  return (
    <s-stack direction="block" gap="small-500">
      <s-badge tone={outcome.tone}>{outcome.label}</s-badge>
      {row.notes.map((n) => (
        <s-text key={n} color="subdued">{n}</s-text>
      ))}
    </s-stack>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
