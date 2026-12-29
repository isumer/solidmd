import DOMPurify, { type Config } from "dompurify";

// DOMPurify's default URI policy plus the document-asset scheme. The hook below
// narrows that scheme to image sources so links cannot use it.
const ALLOWED_URI =
  /^(?:doc-asset:|(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;
const DOC_ASSET_URL = /^\s*doc-asset:/i;
const SAFE_TEXT_BLOCK = /^<(h[1-6]|p) data-line="\d+">[^<]*<\/\1>\n$/;
// Tags that can close the batch wrapper, switch HTML5 parser state (RAWTEXT,
// RCDATA, foreign content, comments, declarations), or enter the active
// formatting list without a balance check. Any block containing them is
// sanitised individually.
const BATCH_UNSAFE_HTML =
  /<(?:\/?(?:div|template|select|applet|b|big|font|i|marquee|nobr|object|small|strike|tt|u)\b|(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext|svg|math)\b|!|\?)/i;
const FORMATTING_TAG_PAIRS: readonly [RegExp, RegExp][] = [
  [/<a(?=[\s/>])/gi, /<\/a\s*>/gi],
  [/<code(?=[\s/>])/gi, /<\/code\s*>/gi],
  [/<em(?=[\s/>])/gi, /<\/em\s*>/gi],
  [/<strong(?=[\s/>])/gi, /<\/strong\s*>/gi],
  [/<s(?=[\s/>])/gi, /<\/s\s*>/gi],
];

const BASE_CONFIG: Config = {
  ALLOW_DATA_ATTR: true,
  ADD_ATTR: ["data-line"],
  ALLOWED_URI_REGEXP: ALLOWED_URI,
  FORBID_TAGS: ["style", "link", "meta", "base", "form"],
};

function createPurifier(returnDomFragment: boolean) {
  // Private instances configured once, so the hook and settings apply to every
  // call without a config object being re-parsed per preview block.
  const instance = DOMPurify(window);
  instance.addHook("uponSanitizeAttribute", (node, data) => {
    if (!DOC_ASSET_URL.test(data.attrValue)) {
      return;
    }
    const attribute = data.attrName.toLowerCase();
    const imageSource = node.nodeName.toLowerCase() === "img" &&
      (attribute === "src" || attribute === "srcset");
    if (!imageSource) {
      data.keepAttr = false;
    }
  });
  instance.setConfig(
    returnDomFragment
      ? { ...BASE_CONFIG, RETURN_DOM_FRAGMENT: true }
      : BASE_CONFIG,
  );
  return instance;
}

const purifier = createPurifier(false);
const fragmentPurifier = createPurifier(true);

export function isSafeTextBlock(html: string): boolean {
  return SAFE_TEXT_BLOCK.test(html);
}

export function isSafeTextBlock(html: string): boolean {
  return SAFE_TEXT_BLOCK.test(html);
}

export function sanitizeRenderedHtml(html: string): string {
  if (isSafeTextBlock(html)) {
    return html;
  }
  return purifier.sanitize(html);
}

export function sanitizeRenderedFragment(html: string): DocumentFragment {
  return fragmentPurifier.sanitize(html) as unknown as DocumentFragment;
}

export function canBatchSanitize(html: string): boolean {
  if (BATCH_UNSAFE_HTML.test(html)) {
    return false;
  }
  for (const [openPattern, closePattern] of FORMATTING_TAG_PAIRS) {
    const opens = html.match(openPattern)?.length ?? 0;
    const closes = html.match(closePattern)?.length ?? 0;
    if (opens !== closes) {
      return false;
    }
  }
  return true;
}

export function sanitizeRenderedBlockBatch(
  htmlBlocks: readonly string[],
  rewriteFragment?: (fragment: DocumentFragment) => void,
): HTMLDivElement[] | null {
  const parts: string[] = [];
  for (let index = 0; index < htmlBlocks.length; index += 1) {
    const html = htmlBlocks[index] as string;
    if (!canBatchSanitize(html)) {
      return null;
    }
    parts.push(`<div data-solidmd-b="${String(index)}">${html}</div>`);
  }
  const fragment = sanitizeRenderedFragment(parts.join(""));
  if (fragment.childElementCount !== htmlBlocks.length) {
    return null;
  }
  const wrappers: HTMLDivElement[] = [];
  for (let index = 0; index < htmlBlocks.length; index += 1) {
    const child = fragment.children[index];
    if (child instanceof HTMLDivElement &&
      child.dataset["solidmdB"] === String(index)) {
      delete child.dataset["solidmdB"];
      wrappers.push(child);
      continue;
    }
    return null;
  }
  rewriteFragment?.(fragment);
  return wrappers;
}
