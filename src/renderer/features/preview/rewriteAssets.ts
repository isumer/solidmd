export interface AssetRewriteContext {
  windowId: number | null;
  grant: string | null;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function isRelativeUrl(value: string): boolean {
  const url = value.trim();
  return url.length > 0 && !SCHEME.test(url) && !url.startsWith("/") &&
    !url.startsWith("\\") && !url.startsWith("#") && !url.startsWith("?");
}

function assetUrl(prefix: string, value: string): string {
  const hashIndex = value.indexOf("#");
  const beforeHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : value.slice(hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const path = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : beforeHash.slice(queryIndex);
  return `${prefix}${path}${query}${hash}`;
}

interface SrcsetCandidate {
  url: string;
  descriptor: string;
}

function parseSrcset(value: string): SrcsetCandidate[] {
  const candidates: SrcsetCandidate[] = [];
  let index = 0;
  while (index < value.length) {
    while (index < value.length &&
      (value[index] === "," || /\s/.test(value[index] ?? ""))) {
      index += 1;
    }
    if (index >= value.length) {
      break;
    }
    const urlStart = index;
    while (index < value.length && !/\s/.test(value[index] ?? "")) {
      index += 1;
    }
    let url = value.slice(urlStart, index);
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      while (index < value.length && /\s/.test(value[index] ?? "")) {
        index += 1;
      }
      const descriptorStart = index;
      while (index < value.length && value[index] !== ",") {
        index += 1;
      }
      descriptor = value.slice(descriptorStart, index).trim();
      if (value[index] === ",") {
        index += 1;
      }
    }
    candidates.push({ url, descriptor });
  }
  return candidates;
}

function formatSrcset(candidate: SrcsetCandidate): string {
  return candidate.descriptor === ""
    ? candidate.url
    : `${candidate.url} ${candidate.descriptor}`;
}

function rewriteSrcset(value: string, prefix: string): string {
  let changed = false;
  const candidates = parseSrcset(value).map((candidate) => {
    if (!isRelativeUrl(candidate.url)) {
      return candidate;
    }
    changed = true;
    return {
      url: assetUrl(prefix, candidate.url.trim()),
      descriptor: candidate.descriptor,
    };
  });
  return changed ? candidates.map(formatSrcset).join(", ") : value;
}

export function rewriteAssetUrls(
  fragment: DocumentFragment,
  context: AssetRewriteContext,
): void {
  if (context.windowId === null || context.grant === null || context.grant === "") {
    return;
  }
  const prefix = `doc-asset://${String(context.windowId)}/${context.grant}/`;
  for (const image of fragment.querySelectorAll("img")) {
    const src = image.getAttribute("src");
    if (src !== null && isRelativeUrl(src)) {
      image.setAttribute("src", assetUrl(prefix, src.trim()));
    }
    const srcset = image.getAttribute("srcset");
    if (srcset !== null) {
      const rewritten = rewriteSrcset(srcset, prefix);
      if (rewritten !== srcset) {
        image.setAttribute("srcset", rewritten);
      }
    }
  }
}
