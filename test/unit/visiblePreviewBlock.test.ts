// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { visiblePreviewBlock } from "../../src/renderer/core/visiblePreviewBlock";

function box(className: string, top: number, bottom: number): HTMLElement {
  const element = document.createElement("div");
  element.className = className;
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 400, bottom - top));
  return element;
}

describe("visible preview block", () => {
  it.each([false, true])("finds the next block across page-end padding (section boundary %s)", (crossSection) => {
    const preview = box("preview", 34, 534);
    const leading = box("preview-block", -90, 20);
    const trailingPage = box("preview-page", -100, 44.015625);
    const target = box("preview-block", 44.015625, 73.015625);
    const later = box("preview-block", 459, 514);
    const nextPage = box("preview-page", 44.015625, 584);
    const before = box("preview-section", -100, 44.015625);
    const after = box("preview-section", 44.015625, 584);
    trailingPage.append(leading);
    nextPage.append(target, later);
    if (crossSection) {
      before.append(trailingPage);
      after.append(nextPage);
      preview.append(before, after);
    } else {
      preview.append(trailingPage, nextPage);
    }
    const scan = vi.spyOn(preview, "querySelectorAll");
    expect(visiblePreviewBlock(preview, 34, false)).toBe(target);
    expect(target.getBoundingClientRect().top - 34).toBe(10.015625);

    // Removing 434 px of trailing space sends the saved block above the viewport.
    vi.mocked(target.getBoundingClientRect).mockReturnValue(new DOMRect(0, -389.984375, 400, 29));
    vi.mocked(later.getBoundingClientRect).mockReturnValue(new DOMRect(0, 25, 400, 55));
    vi.mocked(trailingPage.getBoundingClientRect).mockReturnValue(new DOMRect(0, -500, 400, 110.015625));
    vi.mocked(nextPage.getBoundingClientRect).mockReturnValue(new DOMRect(0, -389.984375, 400, 539.984375));
    vi.mocked(before.getBoundingClientRect).mockReturnValue(trailingPage.getBoundingClientRect());
    vi.mocked(after.getBoundingClientRect).mockReturnValue(nextPage.getBoundingClientRect());
    expect(visiblePreviewBlock(preview, 34, false)).toBe(later);
    expect(later.getBoundingClientRect().top - 34).toBe(-9);
    expect(scan).not.toHaveBeenCalled();
  });

  it("skips empty and auto-skipped pages without measuring their descendants", () => {
    const preview = box("preview", 0, 100);
    const empty = box("preview-page", -10, 10);
    const hidden = box("preview-page", 10, 20);
    const hiddenBlock = box("preview-block", 10, 20);
    Object.defineProperty(hiddenBlock, "checkVisibility", { value: () => false });
    hidden.append(hiddenBlock);
    const next = box("preview-page", 20, 300);
    const target = box("preview-block", 20, 40);
    next.append(target);
    preview.append(empty, hidden, next);
    expect(visiblePreviewBlock(preview, 0, false)).toBe(target);
    expect(hiddenBlock.getBoundingClientRect).not.toHaveBeenCalled();
  });

  it.each(["preview-chapter", "preview-section", "preview-page"])(
    "keeps a visible sibling after a skipped %s",
    (className) => {
      const preview = box("preview", 0, 100);
      const skipped = box(className, -20, 10);
      const skippedBlock = box("preview-block", -20, 10);
      Object.defineProperty(skipped, "checkVisibility", { value: () => false });
      skipped.append(skippedBlock);
      const visible = box(className, 10, 150);
      const target = box("preview-block", 10, 90);
      visible.append(target);
      preview.append(skipped, visible);
      expect(visiblePreviewBlock(preview, 0, false)).toBe(target);
      expect(skippedBlock.getBoundingClientRect).not.toHaveBeenCalled();
    },
  );

  it("returns null at an empty document end without measuring offscreen descendants", () => {
    const preview = box("preview", 0, 100);
    const end = box("preview-page", -10, 100);
    const beyond = box("preview-page", 100, 200);
    const block = box("preview-block", 100, 200);
    beyond.append(block);
    preview.append(end, beyond);
    expect(visiblePreviewBlock(preview, 0, false)).toBeNull();
    expect(block.getBoundingClientRect).not.toHaveBeenCalled();
    beyond.remove();
    expect(visiblePreviewBlock(preview, 0, false)).toBeNull();
    end.remove();
    expect(visiblePreviewBlock(preview, 0, false)).toBeNull();
  });

  it("keeps the first intersecting block and bounds reads in a large document", () => {
    const preview = box("preview", 0, 100);
    const pages = Array.from({ length: 1024 }, (_, index) => {
      const top = (index - 512) * 100 - 10;
      const page = box("preview-page", top, top + 100);
      page.append(box("preview-block", top, top + 100));
      return page;
    });
    preview.append(...pages);
    const scan = vi.spyOn(preview, "querySelectorAll");
    expect(visiblePreviewBlock(preview, 0, false)).toBe(pages[512]?.firstElementChild);
    expect(pages.reduce((count, page) => count + vi.mocked(page.getBoundingClientRect).mock.calls.length, 0))
      .toBeLessThanOrEqual(12);
    expect(pages[513]?.firstElementChild?.getBoundingClientRect).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
  });
});
