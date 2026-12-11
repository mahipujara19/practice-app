/**
 * POST /api/import — product CSV import, called with fetch from /app/import.
 *
 *   intent=preview  csv=<text>               → { rows, unknownColumns } or { error }
 *   intent=import   csv=<text> lines=<1,2,3> → { results }
 *
 * The page sends a few lines per request so each request stays short and the
 * merchant sees progress; every row is re-validated on the server.
 */
import { authenticate } from "../shopify.server";
import { IMPORT_BATCH, MAX_IMPORT_BYTES, importRows, previewImport } from "../product-import.server";
import { errorMessage } from "../shopify-catalog.server";

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  const csv = String(form.get("csv") || "");
  if (csv.length > MAX_IMPORT_BYTES) return Response.json({ error: "The file is larger than 2 MB." }, { status: 413 });

  try {
    if (intent === "preview") return Response.json(await previewImport(admin, csv));
    if (intent === "import") {
      const lines = String(form.get("lines") || "")
        .split(",")
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 1)
        .slice(0, IMPORT_BATCH);
      if (!lines.length) return Response.json({ error: "No rows to import." }, { status: 400 });
      return Response.json({ results: await importRows(admin, session.shop, csv, lines) });
    }
    return Response.json({ error: "Unknown request." }, { status: 400 });
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 500 });
  }
};

export const loader = () => new Response("Method not allowed", { status: 405 });
