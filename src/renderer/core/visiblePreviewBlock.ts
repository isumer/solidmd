const autoVisibility = { contentVisibilityAuto: true };

function firstVisibleChild(
  children: HTMLCollection,
  top: number,
): Element | null {
  let low = 0;
  let high = children.length - 1;
  let found: Element | null = null;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    let index = mid;
    let candidate = children.item(index);
    // An invisible child has no usable geometry. Keep looking on the same side of the split.
    while (index <= high && candidate?.checkVisibility?.(autoVisibility) === false) {
      candidate = children.item(++index);
    }
    if (index > high || candidate === null) {
      high = mid - 1;
    } else if (candidate.getBoundingClientRect().bottom > top) {
      found = candidate;
      high = mid - 1;
    } else {
      low = index + 1;
    }
  }
  return found;
}

function firstVisibleBlock(
  container: Element,
  top: number,
  viewportBottom: () => number,
): Element | null {
  let child = firstVisibleChild(container.children, top);
  while (child !== null) {
    if (child.classList.contains("preview-block")) return child;
    const block = firstVisibleBlock(child, top, viewportBottom);
    if (block !== null) return block;

    // The box can intersect the viewport even when only its trailing space does.
    do {
      child = child.nextElementSibling;
    } while (child?.checkVisibility?.(autoVisibility) === false);
    if (child !== null && child.getBoundingClientRect().top >= viewportBottom()) break;
  }
  return null;
}

export function visiblePreviewBlock(
  preview: HTMLElement, top = preview.getBoundingClientRect().top, scanFallback = true,
): Element | null {
  let bottom: number | undefined;
  const block = firstVisibleBlock(preview, top, () => (bottom ??= preview.getBoundingClientRect().bottom));
  if (block !== null || !scanFallback) return block;
  return [...preview.querySelectorAll(".preview-block")]
    .find((candidate) => candidate.checkVisibility?.(autoVisibility) !== false &&
      candidate.getBoundingClientRect().bottom > top) ?? null;
}
