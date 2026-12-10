/**
 * Browser-only: draw a clean product card image from the title, product type
 * and vendor, and return it as a JPEG File ready to upload to Shopify.
 *
 * Not SVG: Shopify product media accepts JPG, PNG, GIF and WEBP. JPEG keeps
 * the 1200×1200 card around 100–200 KB.
 */

const SIZE = 1200;

// Calm, high-contrast palettes: [background top, background bottom, accent, text].
const PALETTES = [
  ["#1f2a44", "#3b4f7d", "#f2c14e", "#ffffff"],
  ["#0f4c45", "#1d7a6c", "#f6d8ae", "#ffffff"],
  ["#4a1d3f", "#7d2e5c", "#ffd6a5", "#ffffff"],
  ["#f4efe6", "#e6dccb", "#c0583a", "#2b2b2b"],
  ["#e9f1f7", "#cfe0ee", "#2f5d8a", "#1c2733"],
  ["#2d2d2d", "#4a4a4a", "#8bd3c7", "#ffffff"],
];

/** Stable hash so the same title gets the same palette by default. */
function hash(text) {
  let h = 0;
  for (const char of text) h = (h * 31 + char.codePointAt(0)) >>> 0;
  return h;
}

/** Split text into lines that fit `maxWidth`, at most `maxLines` (ellipsis). */
function wrap(ctx, text, maxWidth, maxLines) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(`${last}\u2026`).width > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last}\u2026`;
  }
  return lines;
}

const initials = (title) =>
  title
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");

/**
 * @param {{ title: string, productType?: string, vendor?: string, variant?: number }} input
 *   `variant` shifts the palette for "Regenerate".
 * @returns {Promise<File>} a 1200×1200 JPEG
 */
export async function generateProductImage({ title, productType = "", vendor = "", variant = 0 }) {
  const name = title.trim() || "New product";
  const [top, bottom, accent, ink] = PALETTES[(hash(name) + variant) % PALETTES.length];

  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext("2d");
  const font = (weight, px) =>
    `${weight} ${px}px "Inter", "Segoe UI", system-ui, -apple-system, sans-serif`;

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, SIZE, SIZE);
  bg.addColorStop(0, top);
  bg.addColorStop(1, bottom);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, SIZE, SIZE);

  // Large soft monogram in the corner
  ctx.globalAlpha = 0.08;
  ctx.fillStyle = ink;
  ctx.font = font(800, 620);
  ctx.textAlign = "right";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(initials(name), SIZE + 40, SIZE - 40);
  ctx.globalAlpha = 1;

  // Accent bar
  ctx.fillStyle = accent;
  ctx.fillRect(120, 300, 140, 14);

  // Product type (eyebrow)
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = accent;
  ctx.font = font(700, 44);
  ctx.fillText((productType || "Product").toUpperCase().slice(0, 32), 120, 350);

  // Title
  ctx.fillStyle = ink;
  ctx.font = font(800, 112);
  const lines = wrap(ctx, name, SIZE - 240, 4);
  lines.forEach((line, i) => ctx.fillText(line, 120, 430 + i * 128));

  // Vendor footer
  if (vendor.trim()) {
    ctx.globalAlpha = 0.75;
    ctx.font = font(500, 40);
    ctx.fillText(vendor.trim().slice(0, 40), 120, SIZE - 160);
    ctx.globalAlpha = 1;
  }

  const blob = await new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't draw the image."))), "image/jpeg", 0.92),
  );
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return new File([blob], `${slug || "product"}.jpg`, { type: "image/jpeg" });
}
