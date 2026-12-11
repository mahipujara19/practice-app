/** Client helpers for downloading CSV reports from the embedded app. */
import { useState } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";

export const REPORT_LABELS = {
  products: "Products",
  health: "Product health",
  history: "Change history",
  restock: "Restock list",
};

const today = () => new Date().toISOString().slice(0, 10);

/** Save text (or a Blob) as a file in the browser. */
export function saveFile(content, filename, type = "text/csv;charset=utf-8") {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * download("products" | "health" | "history" | "restock").
 * fetch() inside the embedded app carries the session token automatically.
 */
export function useReportDownload() {
  const shopify = useAppBridge();
  const [busy, setBusy] = useState(null);
  const download = async (report) => {
    setBusy(report);
    try {
      const url = report === "restock" ? "/api/restock-csv" : `/api/export?report=${report}`;
      const response = await fetch(url);
      if (!response.ok) throw new Error((await response.text()) || `Export failed (${response.status})`);
      saveFile(await response.blob(), `${report}-${today()}.csv`);
      shopify.toast.show(`${REPORT_LABELS[report]} downloaded`);
    } catch (error) {
      shopify.toast.show(error.message.slice(0, 200), { isError: true });
    } finally {
      setBusy(null);
    }
  };
  return { download, busy };
}
