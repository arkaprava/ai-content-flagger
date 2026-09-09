/** Content-side helpers: decide if a page is an article, pull its blocks. */
import { isProbablyReaderable } from "@mozilla/readability";

export function isArticlePage() {
  try {
    return isProbablyReaderable(document, { minContentLength: 500 });
  } catch {
    return (document.body?.innerText || "").split(/\s+/).length > 400;
  }
}

const SKIP_CONTAINERS = "nav, header, footer, aside, figure, figcaption, form, [role='navigation'], [aria-hidden='true']";
const SKIP_TEXT = /^(share this|advertisement|related articles?|subscribe|sign up|newsletter|cookie|read more)\b/i;

// A real article has dozens to low hundreds of candidate blocks. A JS-heavy
// app shell (GitHub, dashboards, etc.) can have thousands of <li>s in menus,
// notification lists, and file/row listings. Reading .innerText forces a
// synchronous layout reflow per element, so doing that unbounded on a page
// like that freezes the tab. Cap hard, and prefer the layout-free
// `textContent` for the cheap first pass.
const MAX_CANDIDATES = 4000;
const MAX_BLOCKS = 300;
const MAX_BLOCK_CHARS = 3000;

/**
 * Collect readable block elements from the live DOM and tag each with
 * data-acf-id so results can be mapped back for highlighting.
 * @returns {{id:number, text:string}[]}
 */
export function collectBlocks(root = document) {
  const scope =
    root.querySelector("article") ||
    root.querySelector("main") ||
    root.querySelector("[role='main']") ||
    root.body;
  if (!scope) return [];

  const candidates = scope.querySelectorAll("p, li, blockquote");
  if (candidates.length > MAX_CANDIDATES) {
    // This many candidate nodes means "app UI", not an article — bail rather
    // than forcing thousands of layout reads to find that out the hard way.
    return [];
  }

  const out = [];
  let id = 0;
  for (const el of candidates) {
    if (out.length >= MAX_BLOCKS) break;
    if (el.closest(SKIP_CONTAINERS)) continue;
    // Cheap pre-check: textContent doesn't force layout, unlike innerText.
    // Most non-article nodes (nav items, buttons, badges) are short and get
    // filtered out here before ever touching the expensive property.
    if ((el.textContent || "").trim().length < 120) continue;
    const text = (el.innerText || "").trim().replace(/\s+/g, " ").slice(0, MAX_BLOCK_CHARS);
    if (text.length < 120) continue;
    if (SKIP_TEXT.test(text)) continue;
    el.dataset.acfId = String(id);
    out.push({ id, text });
    id += 1;
  }
  return out;
}

export function fullText(blocks) {
  return blocks.map((b) => b.text).join("\n\n");
}

export function siteHost() {
  return location.hostname.replace(/^www\./, "");
}
