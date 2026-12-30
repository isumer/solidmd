interface PreviewPosition {
  readonly blockId: string;
  readonly line: string;
}

// Playwright serializes this function. Both phases use the same DOM reader.
export async function probeResizePosition(element: Element, expected: PreviewPosition | null) {
  const read = () => {
    const bounds = element.getBoundingClientRect();
    const findVisibleBlock = (container: Element): HTMLElement | null => {
      for (const child of container.children) {
        if (!(child instanceof HTMLElement) || child.getBoundingClientRect().bottom <= bounds.top) {
          continue;
        }
        if (child.classList.contains("preview-block")) return child;
        if (child.matches(".preview-document, .preview-chapter, .preview-section, .preview-page")) {
          const block = findVisibleBlock(child);
          if (block !== null) return block;
        }
      }
      return null;
    };
    const block = findVisibleBlock(element);
    return {
      blockId: block?.dataset["blockId"] ?? "",
      line: block?.dataset["line"] ?? "",
      width: bounds.width,
      viewportTop: bounds.top,
      blockTop: block?.getBoundingClientRect().top ?? null,
      scrollTop: element.scrollTop,
    };
  };
  const samePosition = (left: PreviewPosition, right: PreviewPosition): boolean =>
    left.blockId === right.blockId && left.line === right.line;
  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  const startedAt = performance.now();
  if (expected === null) {
    await nextFrame();
    let previous = read();
    while (performance.now() - startedAt < 750) {
      await nextFrame();
      const current = read();
      if (current.blockId !== "" && current.line !== "" && samePosition(current, previous) &&
        current.width === previous.width && current.scrollTop === previous.scrollTop) {
        return { phase: "baseline" as const, position: {
          blockId: current.blockId,
          line: current.line,
        }, geometry: current, sampledAt: performance.now() };
      }
      previous = current;
    }
    throw new Error("Preview did not settle before native resize");
  }

  const initial = read();
  let final = initial;
  let firstDeviation = samePosition(initial, expected) ? null : { elapsedMs: 0, sample: initial };
  while (performance.now() - startedAt < 750) {
    await nextFrame();
    const elapsedMs = performance.now() - startedAt;
    final = read();
    if (firstDeviation === null && !samePosition(final, expected)) {
      firstDeviation = { elapsedMs, sample: final };
    }
  }
  return {
    phase: "settle" as const,
    changed: firstDeviation !== null,
    final: { blockId: final.blockId, line: final.line },
    initial,
    firstDeviation,
    startedAt,
    finalGeometry: final,
    finalWidth: final.width,
  };
}
