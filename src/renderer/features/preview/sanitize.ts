import DOMPurify, { type Config } from "dompurify";

// DOMPurify's default URI policy plus the document-asset scheme. The hook below
// narrows that scheme to image sources so links cannot use it.
const ALLOWED_URI =
  /^(?:doc-asset:|(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;
const DOC_ASSET_URL = /^\s*doc-asset:/i;
const SAFE_TEXT_BLOCK = /^<(h[1-6]|p) data-line="\d+">[^<]*<\/\1>\n$/;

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

export function sanitizeRenderedHtml(html: string): string {
  if (isSafeTextBlock(html)) {
    return html;
  }
  return purifier.sanitize(html);
}

export function sanitizeRenderedFragment(html: string): DocumentFragment {
  return fragmentPurifier.sanitize(html) as unknown as DocumentFragment;
}
