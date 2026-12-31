import type { R3PreparationEvent } from "../../src/renderer/features/sync-scroll/r3PreparationTrace";
import type { Page } from "@playwright/test";

type FindVisibleBlock = (root: HTMLElement) => HTMLElement | undefined;
type Geometry = ReturnType<ReturnType<typeof createR3GeometryReader>>;

export function createR3PreviewFinder(): FindVisibleBlock {
  return (root) => {
    const viewport = root.getBoundingClientRect();
    if (viewport.bottom <= viewport.top || viewport.right <= viewport.left) return undefined;
    const intersects = (element: HTMLElement): boolean => {
      if (!element.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true })) return false;
      const rect = element.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom &&
        rect.right > viewport.left && rect.left < viewport.right &&
        rect.bottom > rect.top && rect.right > rect.left;
    };
    const classes = ["preview-document", "preview-chapter", "preview-section", "preview-page", "preview-block"];
    function find(parent: HTMLElement, depth: number): HTMLElement | undefined {
      for (const child of parent.children) {
        if (!(child instanceof HTMLElement) || !child.classList.contains(classes[depth] ?? "") ||
            !intersects(child)) continue;
        if (depth === classes.length - 1) return child;
        const block = find(child, depth + 1);
        if (block !== undefined) return block;
      }
      return undefined;
    }
    return find(root, 0);
  };
}

export function createR3GeometryReader() {
  return (editor: HTMLElement, preview: HTMLElement, find: FindVisibleBlock) => {
    const editorFinalTop = editor.scrollTop;
    const previewFinalTop = preview.scrollTop;
    const editorRect = editor.getBoundingClientRect();
    const measure = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, text: element.textContent ?? "" };
    };
    const editorLines = [...editor.querySelectorAll<HTMLElement>(".cm-line")].map(measure);
    const gutterLines = [...editor.querySelectorAll<HTMLElement>(
      ".cm-lineNumbers .cm-gutterElement",
    )].slice(1).map(measure);
    const visibleBlock = find(preview);
    return { editorLines, gutterLines, editorFinalTop, previewFinalTop,
      editorViewport: { top: editorRect.top, bottom: editorRect.bottom },
      previewSourceLine: visibleBlock?.dataset["line"], previewText: visibleBlock?.textContent ?? "",
      editorTop: editorFinalTop, previewTop: previewFinalTop };
  };
}

export function createR3PreparationProbeFactory() {
  return () => {
    const records: Array<[scheduledStep: number, id: number, observedStep: number, ...event: R3PreparationEvent]> = [];
    let step = 0;
    let id = 0;
    let active = true;
    const previous = window.beginR3PreparationTrace;
    window.beginR3PreparationTrace = () => {
      const ticket = ++id;
      const scheduledStep = step;
      records.push([scheduledStep, ticket, step, 0]);
      return (event: R3PreparationEvent) => {
        if (active) records.push([scheduledStep, ticket, step, ...event]);
      };
    };
    return {
      records,
      setStep(next: number) { step = next; },
      stop() {
        active = false;
        if (previous === undefined) delete window.beginR3PreparationTrace;
        else window.beginR3PreparationTrace = previous;
      },
    };
  };
}

export async function measureR3Scroll(
  editor: HTMLElement,
  helpers: { find: FindVisibleBlock; geometry: (editor: HTMLElement, preview: HTMLElement, find: FindVisibleBlock) => Geometry;
    preparationProbe: ReturnType<typeof createR3PreparationProbeFactory> },
) {
  const preview = document.querySelector<HTMLElement>("#preview");
  if (preview === null) throw new Error("Preview is missing");
  const editorFrames: number[] = [], previewFrames: number[] = [], frameTimestamps: number[] = [];
  const dispatchStart: number[] = [], dispatchEnd: number[] = [], scrollWrite: number[] = [], editorFrameWait: number[] = [];
  const editorInitialTop = editor.scrollTop;
  const previewInitialTop = preview.scrollTop;
  const maximum = editor.scrollHeight - editor.clientHeight;
  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame((timestamp) => {
    frameTimestamps.push(timestamp);
    resolve();
  }));
  const preparation = helpers.preparationProbe();
  try {
    await nextFrame();
    for (let index = 0; index < 30; index += 1) {
      preparation.setStep(index + 1);
      const editorStart = performance.now();
      editor.scrollTop = maximum * ((index + 1) / 30);
      const startedDispatchAt = performance.now();
      editor.dispatchEvent(new Event("scroll"));
      const dispatchedAt = performance.now();
      await nextFrame();
      const editorFrameAt = performance.now();
      editorFrames.push(editorFrameAt - editorStart);
      scrollWrite.push(startedDispatchAt - editorStart);
      dispatchStart.push(startedDispatchAt);
      dispatchEnd.push(dispatchedAt);
      editorFrameWait.push(editorFrameAt - dispatchedAt);
      const previewStart = performance.now();
      await nextFrame();
      previewFrames.push(performance.now() - previewStart);
    }
    preparation.setStep(31);
    await nextFrame();
  } finally {
    preparation.stop();
  }
  const geometry = helpers.geometry(editor, preview, helpers.find);
  return { editorFrames, previewFrames, dispatchStart, dispatchEnd, scrollWrite, editorFrameWait,
    frameTimestamps, editorInitialTop, previewInitialTop, preparation: preparation.records, ...geometry };
}

export async function runR3ScrollMeasurement(page: Page): Promise<Awaited<ReturnType<typeof measureR3Scroll>>> {
  const find = await page.evaluateHandle(createR3PreviewFinder);
  let geometry: Awaited<ReturnType<typeof page.evaluateHandle<ReturnType<typeof createR3GeometryReader>>>> | undefined;
  let preparationProbe: Awaited<ReturnType<typeof page.evaluateHandle<ReturnType<typeof createR3PreparationProbeFactory>>>> | undefined;
  try {
    preparationProbe = await page.evaluateHandle(createR3PreparationProbeFactory);
    geometry = await page.evaluateHandle(createR3GeometryReader);
    return await page.getByTestId("editor").locator(".cm-scroller")
      .evaluate(measureR3Scroll, { find, geometry, preparationProbe });
  } finally {
    await Promise.all([find.dispose(), geometry?.dispose(), preparationProbe?.dispose()]);
  }
}

export function initialR3ScrollState(editor: HTMLElement) {
  const preview = document.querySelector<HTMLElement>("#preview");
  if (preview === null) throw new Error("Preview is missing");
  return { editorRange: editor.scrollHeight - editor.clientHeight,
    previewRange: preview.scrollHeight - preview.clientHeight,
    editorTop: editor.scrollTop, previewTop: preview.scrollTop,
    blocks: preview.querySelectorAll(".preview-block").length };
}
