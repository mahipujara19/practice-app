/**
 * Plain-text editing for product descriptions. Simple descriptions (only
 * paragraphs and line breaks) are shown as text; complex HTML stays HTML.
 * Client-safe: no DOM APIs, so it also runs in tests.
 */
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

const decode = (text) =>
  text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, name) => {
    const key = name.toLowerCase();
    if (key in ENTITIES) return ENTITIES[key];
    if (key.startsWith("#x")) return String.fromCodePoint(parseInt(key.slice(2), 16));
    if (key.startsWith("#")) return String.fromCodePoint(Number(key.slice(1)));
    return match;
  });

const escape = (text) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** True when the HTML has no formatting beyond <p> and <br> (so text mode loses nothing). */
export function isSimpleHtml(html) {
  const tags = String(html ?? "").match(/<\/?([a-z0-9-]+)[^>]*>/gi) ?? [];
  return tags.every((tag) => /^<\/?(p|br)\s*\/?>$/i.test(tag));
}

/** HTML → plain text: paragraphs become blank-line separated, <br> a newline. Other tags are dropped. */
export function htmlToText(html) {
  const text = String(html ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<\/(p|div|h[1-6]|li|ul|ol)>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "");
  return decode(text)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Plain text → HTML: blank lines split paragraphs, single newlines become <br>. */
export function textToHtml(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((para) => `<p>${para.split("\n").map((line) => escape(line.trim())).join("<br>")}</p>`)
    .join("");
}
