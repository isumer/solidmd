function firstVisibleChild(
  children: HTMLCollection,
  top: number,
): Element | null {
  let low = 0;
  let high = children.length - 1;
  let found: Element | null = null;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = children.item(mid)!;
    if (candidate.getBoundingClientRect().bottom > top) {
      found = candidate;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return found;
}

export function visiblePreviewBlock(
  preview: HTMLElement, top = preview.getBoundingClientRect().top, scanFallback = true,
): Element | null {
  let container: Element = preview;
  while (container.children.length > 0) {
    const next = firstVisibleChild(container.children, top);
    if (next === null) break;
    if (next.classList.contains("preview-block")) return next;
    container = next;
  }
  if (!scanFallback) return null;
  return [...preview.querySelectorAll(".preview-block")]
    .find((block) => block.getBoundingClientRect().bottom > top) ?? null;
}
