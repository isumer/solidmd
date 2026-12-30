import type {
  RenderBlock,
  RenderBlockPatch,
  RenderFillReadyMessage,
  RenderResponse,
  RenderResync,
  RenderResult,
} from "../../../shared/workers/render";
import { formatMessage } from "../../core/messages";
import type { ReplicatedVersion } from "../../core/replication";
import { openExternal } from "../../platform/api";
import { RenderScheduler } from "./renderScheduler";
import {
  type BlockElements,
  type BlockLayout,
  type LineShiftRecord,
  PreviewDocuments,
  recordShiftTable,
  resetLayout,
} from "./previewDocuments";
import {
  canBatchSanitize,
  isSafeTextBlock,
  sanitizeRenderedBlockBatch,
  sanitizeRenderedFragment,
  sanitizeRenderedHtml,
} from "./sanitize";

export { PreviewDocuments } from "./previewDocuments";
export { blockLine } from "./previewDocuments";

export interface RenderWorkerEvents {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent<RenderResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

interface RenderWorkerWiring {
  scheduler: RenderScheduler;
  preview: HTMLElement;
  showStatus(message?: string): void;
  showError(message?: string): void;
  currentVersion(): ReplicatedVersion;
  onResync(response: RenderResync): void;
  rewriteHtml(html: string): string;
  rewriteFragment?(fragment: DocumentFragment): void;
  now?: () => number;
}

const BLOCK_CLASS = "preview-block";
const IMG_TAG = /<img\b/i;
// Blocks are packed into pages, pages into sections, and sections into
// chapters so content-visibility skips whole regions without hundreds of
// top-level containment elements slowing down large-document scrolling, while
// keeping each unlocked page small enough to lay out inside one frame.
const PAGE_BLOCK_LIMIT = 4;
const SECTION_PAGE_LIMIT = 25;
const CHAPTER_SECTION_LIMIT = 20;
// Attach chapters live across the initial scroll runway so medium documents
// and the top of large documents settle before scrolling, then queue deeper
// off-screen chapters until completion or user scroll.
const INCREMENTAL_CHAPTER_BLOCK_LIMIT = 3_000;
// Sanitise up to 16 eligible blocks per DOMPurify document so large fills avoid
// allocating tens of thousands of throwaway HTML documents while keeping each
// main-thread slice bounded.
const SANITIZE_BATCH_SIZE = 16;
const APPEND_TASK_BUDGET_MS = 4;
const APPEND_MEASURE_INTERVAL = 64;
const PREVIEW_PHASE_MARKS = [
  "preview-sanitize-start",
  "preview-sanitize-end",
  "preview-rewrite-start",
  "preview-rewrite-end",
  "preview-dom-start",
  "preview-dom-end",
] as const;
let appendMeasureCount = 0;
let measureNextPreviewBlock = false;
// Larger worker fills are frame-paced only when their main-thread append must
// continue beyond its bounded first task.
const APPEND_FRAME_BLOCK_THRESHOLD = 8;
// Keep the first screens responsive, then avoid an extra task per fill once a
// document has enough cached content for extended scrolling.
const DEFERRED_FILL_BLOCK_LIMIT = 512;
const LIVE_SECTION_FRAME_FALLBACK_MS = 50;
// A section also bounds the layout work when it becomes visible: 100 blocks
// keep each layout task short, at the cost of more containment elements.
// Patches insert into and remove from existing pages, so later pages can be
// uneven: content-visibility needs a bounded page size, not an even one.

function queueDetachedChapter(
  preview: HTMLElement,
  layout: BlockLayout,
): void {
  if (layout.chapter !== null && layout.chapter.parentElement !== preview &&
    !layout.pendingChapters.includes(layout.chapter)) {
    layout.pendingChapters.push(layout.chapter);
  }
}

interface ChapterFlushMeasurement {
  chapters: number;
  milliseconds: number;
}

function flushPendingChapters(
  preview: HTMLElement,
  layout: BlockLayout,
  includeCurrentChapter: boolean,
  measurement?: ChapterFlushMeasurement,
): boolean {
  if (includeCurrentChapter) {
    queueDetachedChapter(preview, layout);
  }
  if (layout.pendingChapters.length === 0) {
    return false;
  }
  if (measurement === undefined) {
    preview.append(...layout.pendingChapters);
  } else {
    const start = performance.now();
    preview.append(...layout.pendingChapters);
    measurement.milliseconds += performance.now() - start;
    measurement.chapters += layout.pendingChapters.length;
  }
  layout.pendingChapters.length = 0;
  return true;
}

function appendContainer(
  parent: HTMLElement,
  className: string,
  attach = true,
): HTMLDivElement {
  const container = document.createElement("div");
  container.className = className;
  if (attach) {
    parent.append(container);
  }
  return container;
}

function changesPreview(response: RenderResult & { ok: true }): boolean {
  if (response.mode !== "patch") return response.blocks.length > 0;
  return response.blocks.length > 0 || response.removed.length > 0 ||
    (response.lineShifts?.length ?? 0) > 0;
}

function placeBlock(
  element: HTMLDivElement,
  wiring: RenderWorkerWiring,
  layout: BlockLayout,
  deferChapterAttach = false,
  measurement?: ChapterFlushMeasurement,
): boolean {
  let flushed = false;
  if (layout.page === null || layout.blocksInPage >= PAGE_BLOCK_LIMIT) {
    if (layout.section === null || layout.pagesInSection >= SECTION_PAGE_LIMIT) {
      if (layout.chapter === null || layout.sectionsInChapter >= CHAPTER_SECTION_LIMIT) {
        if (deferChapterAttach) {
          queueDetachedChapter(wiring.preview, layout);
        } else {
          flushed = flushPendingChapters(wiring.preview, layout, true, measurement);
        }
        layout.chapter = appendContainer(
          wiring.preview,
          "preview-chapter",
          !deferChapterAttach,
        );
        layout.sectionsInChapter = 0;
      }
      layout.section = appendContainer(
        layout.chapter as HTMLDivElement,
        "preview-section",
      );
      layout.pagesInSection = 0;
      layout.sectionsInChapter += 1;
    }
    layout.page = appendContainer(
      layout.section as HTMLDivElement,
      "preview-page",
    );
    layout.pagesInSection += 1;
    layout.blocksInPage = 0;
  }
  (layout.page as HTMLDivElement).append(element);
  layout.blocksInPage += 1;
  if (deferChapterAttach &&
    layout.sectionsInChapter >= CHAPTER_SECTION_LIMIT &&
    layout.pagesInSection >= SECTION_PAGE_LIMIT &&
    layout.blocksInPage >= PAGE_BLOCK_LIMIT) {
    queueDetachedChapter(wiring.preview, layout);
  }
  return flushed;
}

function initBlockElement(
  element: HTMLDivElement,
  block: RenderBlock,
  version: number,
  shifts: readonly LineShiftRecord[],
  wiring: RenderWorkerWiring,
): void {
  element.className = BLOCK_CLASS;
  element.dataset["blockId"] = block.id;
  element.dataset["line"] = String(block.startLine);
  element.dataset["version"] = String(version);
  recordShiftTable(element, wiring.preview, shifts);
}

function createBlock(
  block: RenderBlock,
  version: number,
  shifts: readonly LineShiftRecord[],
  wiring: RenderWorkerWiring,
): HTMLDivElement {
  const element = document.createElement("div");
  element.className = BLOCK_CLASS;
  element.dataset["blockId"] = block.id;
  updateBlock(element, block, version, shifts, wiring);
  return element;
}

function updateSingleTextElement(element: HTMLDivElement, html: string): boolean {
  const match = /^<(h[1-6]|p) data-line="(\d+)">([^<]*)<\/\1>\n$/.exec(html);
  const current = element.firstElementChild;
  if (match === null || current === null || element.childElementCount !== 1 ||
    current.localName !== match[1] || current.getAttribute("data-line") !== match[2] ||
    current.getAttributeNames().length !== 1 || current.childElementCount !== 0) {
    return false;
  }
  current.innerHTML = match[3] ?? "";
  return true;
}

function updateBlockHtml(element: HTMLDivElement, html: string): void {
  if (!updateSingleTextElement(element, html)) {
    element.innerHTML = html;
  }
}

function updateBlock(
  element: HTMLDivElement,
  block: RenderBlock,
  version: number,
  shifts: readonly LineShiftRecord[],
  wiring: RenderWorkerWiring,
): void {
  element.dataset["line"] = String(block.startLine);
  element.dataset["version"] = String(version);
  recordShiftTable(element, wiring.preview, shifts);
  const measurePhases = measureNextPreviewBlock;
  measureNextPreviewBlock = false;
  if (measurePhases) {
    performance.mark("preview-sanitize-start");
  }
  let exportHtml: string | undefined;
  if (wiring.rewriteFragment !== undefined) {
    if (isSafeTextBlock(block.html)) {
      if (measurePhases) {
        performance.mark("preview-sanitize-end");
        performance.mark("preview-rewrite-start");
        performance.mark("preview-rewrite-end");
        performance.mark("preview-dom-start");
      }
      updateBlockHtml(element, block.html);
      exportHtml = block.html;
    } else {
      const fragment = sanitizeRenderedFragment(block.html);
      if (measurePhases) {
        performance.mark("preview-sanitize-end");
        performance.mark("preview-rewrite-start");
      }
      if (IMG_TAG.test(block.html)) {
        wiring.rewriteFragment(fragment);
      }
      if (measurePhases) {
        performance.mark("preview-rewrite-end");
        performance.mark("preview-dom-start");
      }
      element.replaceChildren(fragment);
    }
  } else {
    const sanitized = sanitizeRenderedHtml(block.html);
    if (measurePhases) {
      performance.mark("preview-sanitize-end");
      performance.mark("preview-rewrite-start");
    }
    const rewritten = wiring.rewriteHtml(sanitized);
    if (measurePhases) {
      performance.mark("preview-rewrite-end");
      performance.mark("preview-dom-start");
    }
    updateBlockHtml(element, rewritten);
    exportHtml = rewritten;
  }
  if (measurePhases) {
    performance.mark("preview-dom-end");
  }
  publishExportBlockHtml(element, exportHtml);
}

function publishExportBlockHtml(element: HTMLDivElement, html?: string): void {
  document.dispatchEvent(new CustomEvent("solidmd:preview-block-html", {
    detail: { element, get html() { return html ?? element.innerHTML; } },
  }));
}

interface AppendOutcome {
  appendedBlockCount: number;
  flushedChapters: boolean;
}

interface ApplyBlocksOutcome extends AppendOutcome {
  deferredRenderComplete: boolean;
}

function appendBlocks(
  blocks: readonly RenderBlock[],
  version: number,
  shifts: readonly LineShiftRecord[],
  wiring: RenderWorkerWiring,
  elements: BlockElements,
  layout: BlockLayout,
  budget?: { milliseconds: number; now: () => number },
  deferChapterAttach = false,
  measurement?: ChapterFlushMeasurement,
): AppendOutcome {
  const start = performance.now();
  const taskStartedAt = budget?.now() ?? 0;
  let appendedBlockCount = 0;
  let flushedChapters = false;
  if (wiring.rewriteFragment !== undefined && !measureNextPreviewBlock &&
    blocks.length >= 2) {
    batches: for (let offset = 0; offset < blocks.length; offset += SANITIZE_BATCH_SIZE) {
      const sliceEnd = Math.min(blocks.length, offset + SANITIZE_BATCH_SIZE);
      const batchIndices: number[] = [];
      const batchHtmls: string[] = [];
      let hasImages = false;
      for (let index = offset; index < sliceEnd; index += 1) {
        const block = blocks[index] as RenderBlock;
        if (!isSafeTextBlock(block.html) && canBatchSanitize(block.html)) {
          batchIndices.push(index);
          batchHtmls.push(block.html);
          if (!hasImages && IMG_TAG.test(block.html)) {
            hasImages = true;
          }
        }
      }
      const prebuilt = batchHtmls.length >= 2
        ? sanitizeRenderedBlockBatch(
          batchHtmls,
          hasImages ? wiring.rewriteFragment : undefined,
        )
        : null;
      // Independent live blocks can yield without discarding prepared sanitizer output.
      const checkPerBlock = prebuilt === null && !deferChapterAttach;
      let prebuiltCursor = 0;
      for (let index = offset; index < sliceEnd; index += 1) {
        const block = blocks[index] as RenderBlock;
        let element: HTMLDivElement;
        if (prebuilt !== null && batchIndices[prebuiltCursor] === index) {
          element = prebuilt[prebuiltCursor] as HTMLDivElement;
          prebuiltCursor += 1;
          initBlockElement(element, block, version, shifts, wiring);
          publishExportBlockHtml(element);
        } else {
          element = createBlock(block, version, shifts, wiring);
        }
        elements.set(block.id, element);
        if (placeBlock(element, wiring, layout, deferChapterAttach, measurement)) {
          flushedChapters = true;
        }
        appendedBlockCount += 1;
        if ((checkPerBlock || index + 1 === sliceEnd) && budget !== undefined &&
          budget.now() - taskStartedAt >= budget.milliseconds) {
          break batches;
        }
      }
    }
  } else {
    for (const block of blocks) {
      const element = createBlock(block, version, shifts, wiring);
      elements.set(block.id, element);
      if (placeBlock(element, wiring, layout, deferChapterAttach, measurement)) {
        flushedChapters = true;
      }
      appendedBlockCount += 1;
      if (budget !== undefined &&
        budget.now() - taskStartedAt >= budget.milliseconds) {
        break;
      }
    }
  }
  if (appendMeasureCount === 0) {
    performance.clearMeasures("preview-append");
    performance.measure("preview-append", { start, end: performance.now() });
  }
  appendMeasureCount = (appendMeasureCount + 1) % APPEND_MEASURE_INTERVAL;
  return { appendedBlockCount, flushedChapters };
}

function replaceBlocks(
  blocks: readonly RenderBlock[],
  version: number,
  shifts: readonly LineShiftRecord[],
  wiring: RenderWorkerWiring,
  elements: BlockElements,
  layout: BlockLayout,
  budget: { milliseconds: number; now: () => number },
  measurement?: ChapterFlushMeasurement,
): AppendOutcome {
  elements.clear();
  wiring.preview.replaceChildren();
  resetLayout(layout);
  // Record only the first block. Per-block marks would add work to large fills.
  for (const mark of PREVIEW_PHASE_MARKS) performance.clearMarks(mark);
  measureNextPreviewBlock = blocks.length > 0;
  return appendBlocks(blocks, version, shifts, wiring, elements, layout, budget, false, measurement);
}

function removeElement(element: HTMLDivElement, layout: BlockLayout): void {
  const page = element.parentElement;
  element.remove();
  if (!page || page.classList.contains("preview-page") === false ||
    page.childElementCount > 0) {
    return;
  }
  const section = page.parentElement;
  page.remove();
  if (layout.page === page) {
    layout.page = null;
    layout.blocksInPage = 0;
  }
  if (!section || section.classList.contains("preview-section") === false ||
    section.childElementCount > 0) {
    return;
  }
  const chapter = section.parentElement;
  section.remove();
  if (layout.section === section) {
    layout.section = null;
    layout.pagesInSection = 0;
  }
  if (chapter && chapter.classList.contains("preview-chapter") &&
    chapter.childElementCount === 0) {
    chapter.remove();
    if (layout.chapter === chapter) {
      layout.chapter = null;
      layout.sectionsInChapter = 0;
    }
  }
}

function removeBlocks(
  removed: readonly string[],
  elements: BlockElements,
  layout: BlockLayout,
): void {
  for (const id of removed) {
    const element = elements.get(id);
    if (element) {
      removeElement(element, layout);
    }
    elements.delete(id);
  }
}

function insertPatch(
  patch: RenderBlockPatch,
  version: number,
  shifts: readonly LineShiftRecord[],
  wiring: RenderWorkerWiring,
  elements: BlockElements,
  layout: BlockLayout,
): void {
  const existing = elements.get(patch.block.id);
  if (existing) {
    updateBlock(existing, patch.block, version, shifts, wiring);
    return;
  }
  const element = createBlock(patch.block, version, shifts, wiring);
  const anchor = patch.after === null ? null : elements.get(patch.after) ?? null;
  if (anchor) {
    anchor.after(element);
  } else if (patch.after === null) {
    const first = wiring.preview.querySelector<HTMLDivElement>(".preview-page")
      ?.firstElementChild ?? null;
    if (first) {
      first.before(element);
    } else {
      placeBlock(element, wiring, layout);
    }
  } else {
    placeBlock(element, wiring, layout);
  }
  elements.set(patch.block.id, element);
}

function patchBlocks(
  blocks: readonly RenderBlockPatch[],
  removed: readonly string[],
  version: number,
  shifts: readonly LineShiftRecord[],
  wiring: RenderWorkerWiring,
  elements: BlockElements,
  layout: BlockLayout,
): void {
  const start = performance.now();
  removeBlocks(removed, elements, layout);
  for (const patch of blocks) {
    insertPatch(patch, version, shifts, wiring, elements, layout);
  }
  performance.measure("preview-patch", { start, end: performance.now() });
}

function applyBlocks(
  result: RenderResult & { ok: true },
  shifts: LineShiftRecord[],
  wiring: RenderWorkerWiring,
  elements: BlockElements,
  layout: BlockLayout,
  appendBudget: { milliseconds: number; now: () => number },
  deferFinalRenderComplete: boolean,
  measurement?: ChapterFlushMeasurement,
): ApplyBlocksOutcome {
  let outcome: AppendOutcome = { appendedBlockCount: 0, flushedChapters: false };
  if (result.mode === "replace") {
    // Replaced blocks are rendered from the current document, so no old shift
    // can apply to them.
    shifts.length = 0;
    // The first screen is budgeted like a fill: sanitizing a block costs most
    // while the sanitizer is still cold, so a slow machine can spend over
    // 100 ms on a dozen blocks in one task.
    outcome = replaceBlocks(
      result.blocks,
      result.version,
      shifts,
      wiring,
      elements,
      layout,
      appendBudget,
      measurement,
    );
  } else if (result.mode === "append") {
    outcome = appendBlocks(
      result.blocks,
      result.version,
      shifts,
      wiring,
      elements,
      layout,
      appendBudget,
      elements.size > INCREMENTAL_CHAPTER_BLOCK_LIMIT,
      measurement,
    );
  } else {
    flushPendingChapters(wiring.preview, layout, true, measurement);
    for (const shift of result.lineShifts ?? []) {
      shifts.push({ ...shift, version: result.version });
    }
    patchBlocks(
      result.blocks,
      result.removed,
      result.version,
      shifts,
      wiring,
      elements,
      layout,
    );
  }
  const appliedCompleteResult = result.mode === "patch" ||
    outcome.appendedBlockCount === result.blocks.length;
  let flushedFinalChapters = false;
  if (result.complete && appliedCompleteResult) {
    flushedFinalChapters = flushPendingChapters(wiring.preview, layout, true, measurement);
    if (flushedFinalChapters) {
      outcome.flushedChapters = true;
    }
  }
  const deferredRenderComplete = result.complete && appliedCompleteResult &&
    deferFinalRenderComplete && flushedFinalChapters;
  const nextRenderComplete = String(
    result.complete && appliedCompleteResult && !deferredRenderComplete,
  );
  if (wiring.preview.dataset["renderComplete"] !== nextRenderComplete) {
    wiring.preview.dataset["renderComplete"] = nextRenderComplete;
  }
  return { ...outcome, deferredRenderComplete };
}

interface AppliedRenderResult {
  accepted: boolean;
  appliedBlockCount: number;
  flushedChapters: boolean;
  deferredRenderComplete: boolean;
}

function applyRenderResult(
  result: RenderResult,
  shifts: LineShiftRecord[],
  wiring: RenderWorkerWiring,
  elements: BlockElements,
  layout: BlockLayout,
  appendBudget: { milliseconds: number; now: () => number },
  deferFinalRenderComplete: boolean,
  measurement?: ChapterFlushMeasurement,
): AppliedRenderResult {
  let outcome: ApplyBlocksOutcome = {
    appendedBlockCount: 0,
    flushedChapters: false,
    deferredRenderComplete: false,
  };
  const accepted = wiring.scheduler.applyResult(
    result.id,
    result,
    (appliedResponse) => {
      if (appliedResponse.ok) {
        outcome = applyBlocks(
          appliedResponse,
          shifts,
          wiring,
          elements,
          layout,
          appendBudget,
          deferFinalRenderComplete,
          measurement,
        );
        wiring.showError();
        wiring.showStatus();
      } else {
        wiring.showError(appliedResponse.message);
        wiring.showStatus(appliedResponse.message);
      }
    },
  );
  return {
    accepted,
    appliedBlockCount: outcome.appendedBlockCount,
    flushedChapters: outcome.flushedChapters,
    deferredRenderComplete: outcome.deferredRenderComplete,
  };
}

function requestNextFill(
  renderWorker: RenderWorkerEvents,
  response: RenderResult & { ok: true; mode: "append" },
  deferToTask: boolean,
  waitForFrame: boolean,
  paceLiveSection: boolean,
): void {
  const postFillReady = (): void => {
    renderWorker.postMessage({
      op: "fill-ready",
      docId: response.docId,
      epoch: response.epoch,
      version: response.version,
      token: response.fillToken,
    } satisfies RenderFillReadyMessage);
  };
  if (deferToTask) {
    requestAnimationFrame(() => {
      window.setTimeout(postFillReady, 0);
    });
    return;
  }
  if (waitForFrame) {
    requestAnimationFrame(postFillReady);
    return;
  }
  if (paceLiveSection) {
    // An active tab can still be in a window whose frames are suspended.
    let acknowledged = false;
    const acknowledge = (): void => {
      if (acknowledged) {
        return;
      }
      acknowledged = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      postFillReady();
    };
    const frame = requestAnimationFrame(acknowledge);
    const timer = window.setTimeout(acknowledge, LIVE_SECTION_FRAME_FALLBACK_MS);
    return;
  }
  // Once enough blocks are cached for extended scrolling, avoid stalling each
  // batch on an animation frame; the worker posts the next batch in a new task.
  postFillReady();
}

export function wireRenderWorker(
  renderWorker: RenderWorkerEvents,
  wiring: RenderWorkerWiring,
): PreviewDocuments {
  const previews = new PreviewDocuments(wiring.preview, cancelPendingComplete);
  const now = wiring.now ?? (() => performance.now());
  // Patch results are ordered deltas, so a result is stale only once a newer
  // version has actually been shown; comparing against the live editor version
  // would discard a delta the preview still needs.
  let shown: { docId: string; epoch: number; version: number } | null = null;
  let pendingAppend: {
    response: RenderResult & { ok: true; mode: "append" };
    // A first-screen remainder continues a replace; only worker fills are
    // acknowledged with fill-ready.
    requestFill: boolean;
    frame: number;
    timer: number;
  } | null = null;
  const pendingCompletions = new Map<string, { frame: number; timer: number }>();
  const queuedResponses: RenderResponse[] = [];
  let queuedResponseTimer = 0;

  function cancelPendingComplete(docId: string): void {
    const completion = pendingCompletions.get(docId);
    if (completion === undefined) {
      return;
    }
    pendingCompletions.delete(docId);
    cancelAnimationFrame(completion.frame);
    window.clearTimeout(completion.timer);
  }

  wiring.preview.addEventListener("scroll", () => {
    if (shown === null || wiring.preview.scrollTop <= 0) {
      return;
    }
    const currentPreview = previews.getOrCreate(shown.docId, shown.epoch);
    if (currentPreview.layout.pendingChapters.length > 0) {
      flushPendingChapters(currentPreview.container, currentPreview.layout, false);
    }
  }, { passive: true });

  function scheduleQueuedResponse(): void {
    if (queuedResponses.length === 0 || queuedResponseTimer !== 0) {
      return;
    }
    queuedResponseTimer = window.setTimeout(() => {
      queuedResponseTimer = 0;
      const response = queuedResponses.shift();
      if (response !== undefined) {
        handleResponse(response);
      }
      if (pendingAppend === null) {
        scheduleQueuedResponse();
      }
    }, 0);
  }

  const deferAppend = (
    pending: NonNullable<typeof pendingAppend>,
    waitForFrame: boolean,
  ): void => {
    if (waitForFrame) {
      pending.frame = requestAnimationFrame(() => {
        pending.timer = window.setTimeout(flushAppend, 0);
      });
      return;
    }
    const { scheduler } = globalThis as typeof globalThis & {
      scheduler?: {
        postTask(callback: () => void, options: { priority: "user-visible" }): Promise<void>;
      };
    };
    if (pending.requestFill && scheduler !== undefined) {
      // Yield to user-blocking input without starving behind frame work or timer clamps.
      void scheduler.postTask(() => {
        if (pendingAppend === pending) {
          flushAppend();
        }
      }, { priority: "user-visible" });
      return;
    }
    pending.timer = window.setTimeout(flushAppend, 0);
  };

  const applyAccepted = (
    response: RenderResult,
    requestFill: boolean,
    display: boolean = true,
  ): AppliedRenderResult => {
    performance.clearMarks("preview-apply-start");
    performance.clearMarks("preview-apply-end");
    const start = performance.mark("preview-apply-start", { detail: response.id });
    const documentPreview = previews.getOrCreate(response.docId, response.epoch);
    // A response for a document that is not shown must not touch the status
    // line or the error banner the shown document owns.
    const documentWiring = display
      ? { ...wiring, preview: documentPreview.container }
      : {
        ...wiring,
        preview: documentPreview.container,
        showStatus: () => undefined,
        showError: () => undefined,
      };
    const previousSection = documentPreview.layout.section;
    const scope = window as Window & { measurePreviewApply?: boolean };
    const measurement = scope.measurePreviewApply && response.ok
      ? { chapters: 0, milliseconds: 0 }
      : undefined;
    const before = measurement === undefined ? 0 : documentPreview.elements.size;
    const applied = applyRenderResult(
      response,
      documentPreview.shifts,
      documentWiring,
      documentPreview.elements,
      documentPreview.layout,
      { milliseconds: APPEND_TASK_BUDGET_MS, now },
      display,
      measurement,
    );
    if (measurement !== undefined && response.ok && applied.accepted) {
      performance.mark("preview-apply-end", {
        detail: {
          start: start.startTime,
          id: response.id,
          mode: response.mode,
          complete: response.complete,
          before,
          received: response.blocks.length,
          applied: response.mode === "patch" ? response.blocks.length : applied.appliedBlockCount,
          flush: measurement.chapters === 0 ? undefined : measurement,
        },
      });
    } else {
      performance.mark("preview-apply-end", { detail: response.id });
    }
    if (applied.accepted) {
      cancelPendingComplete(response.docId);
    }
    if (applied.accepted && response.ok) {
      documentPreview.version = response.version;
      if (display) {
        previews.display(documentPreview, changesPreview(response));
        shown = {
          docId: response.docId,
          epoch: response.epoch,
          version: response.version,
        };
      }
      if (applied.deferredRenderComplete) {
        const completedPreview = documentPreview;
        const completedDocId = response.docId;
        const completedEpoch = response.epoch;
        const completedVersion = response.version;
        const completion = { frame: 0, timer: 0 };
        pendingCompletions.set(completedDocId, completion);
        // Let Blink commit layout and content-visibility locks across two
        // frames for the final flushed sections before signaling renderComplete.
        completion.frame = requestAnimationFrame(() => {
          if (pendingCompletions.get(completedDocId) !== completion) {
            return;
          }
          completion.frame = requestAnimationFrame(() => {
            if (pendingCompletions.get(completedDocId) !== completion) {
              return;
            }
            completion.frame = 0;
            completion.timer = window.setTimeout(() => {
              if (pendingCompletions.get(completedDocId) !== completion) {
                return;
              }
              pendingCompletions.delete(completedDocId);
              if (completedPreview.epoch !== completedEpoch ||
                completedPreview.version !== completedVersion) {
                return;
              }
              completedPreview.container.dataset["renderComplete"] = "true";
              if (completedPreview.container.parentNode === wiring.preview) {
                previews.display(completedPreview);
              }
            }, 0);
          });
        });
      }
      if (requestFill && response.mode === "append" &&
        applied.appliedBlockCount === response.blocks.length) {
        // Give a newly attached visible section a frame before admitting
        // another worker batch. Detached deep fills keep their existing pace.
        const openedLiveSection = display &&
          documentPreview.elements.size <= INCREMENTAL_CHAPTER_BLOCK_LIMIT &&
          documentPreview.layout.section !== previousSection;
        requestNextFill(
          renderWorker,
          response,
          documentPreview.elements.size <= DEFERRED_FILL_BLOCK_LIMIT,
          !response.complete && applied.flushedChapters,
          !response.complete && openedLiveSection,
        );
      }
    }
    return applied;
  };

  const flushAppend = (): void => {
    const pending = pendingAppend;
    if (pending === null) {
      return;
    }
    cancelAnimationFrame(pending.frame);
    window.clearTimeout(pending.timer);
    pendingAppend = null;
    const current = wiring.currentVersion();
    if (pending.response.docId !== current.docId ||
      pending.response.epoch !== current.epoch) {
      if (pending.requestFill) {
        scheduleQueuedResponse();
        return;
      }
    }
    const display = pending.response.docId === current.docId &&
      pending.response.epoch === current.epoch;
    const applied = applyAccepted(pending.response, pending.requestFill, display);
    if (!applied.accepted) {
      scheduleQueuedResponse();
      return;
    }
    if (applied.appliedBlockCount === pending.response.blocks.length) {
      scheduleQueuedResponse();
      return;
    }
    const remainder = {
      ...pending.response,
      blocks: pending.response.blocks.slice(applied.appliedBlockCount),
    };
    const nextPending = {
      response: remainder,
      requestFill: pending.requestFill,
      frame: 0,
      timer: 0,
    };
    pendingAppend = nextPending;
    deferAppend(nextPending, applied.flushedChapters);
  };

  function handleResponse(response: RenderResponse): void {
    const current = wiring.currentVersion();
    if ("op" in response) {
      if (response.op === "resync") {
        if (response.docId === current.docId && response.epoch === current.epoch) {
          wiring.onResync(response);
        }
        wiring.scheduler.discardResult(response.id);
      }
      return;
    }
    if (response.docId !== current.docId || response.epoch !== current.epoch) {
      wiring.scheduler.discardResult(response.id);
      return;
    }
    if (response.version > current.version) {
      wiring.scheduler.discardResult(response.id);
      return;
    }
    if (shown !== null && shown.docId === response.docId &&
      shown.epoch === response.epoch && response.version < shown.version) {
      return;
    }
    if (response.ok && response.mode === "append") {
      const applied = applyAccepted(response, true);
      if (!applied.accepted ||
        applied.appliedBlockCount === response.blocks.length) {
        return;
      }
      const remainder = {
        ...response,
        blocks: response.blocks.slice(applied.appliedBlockCount),
      };
      const pending = {
        response: remainder,
        requestFill: true,
        frame: 0,
        timer: 0,
      };
      pendingAppend = pending;
      const documentPreview = previews.getOrCreate(response.docId, response.epoch);
      deferAppend(
        pending,
        applied.flushedChapters ||
          (documentPreview.elements.size <= DEFERRED_FILL_BLOCK_LIMIT &&
            response.blocks.length > APPEND_FRAME_BLOCK_THRESHOLD),
      );
      return;
    }
    const applied = applyAccepted(response, true);
    if (applied.accepted && response.ok && response.mode === "replace" &&
      applied.appliedBlockCount < response.blocks.length) {
      const pending = {
        response: {
          ...response,
          mode: "append" as const,
          blocks: response.blocks.slice(applied.appliedBlockCount),
          // Never sent: requestFill is false for a replace remainder.
          fillToken: -1,
        },
        requestFill: false,
        frame: 0,
        timer: 0,
      };
      pendingAppend = pending;
      deferAppend(pending, false);
    }
  }

  renderWorker.onmessage = (event: MessageEvent<RenderResponse>) => {
    if (pendingAppend !== null) {
      flushAppend();
      if (pendingAppend !== null || queuedResponses.length > 0) {
        queuedResponses.push(event.data);
        return;
      }
    }
    handleResponse(event.data);
  };

  renderWorker.onerror = (event) => {
    const message = event.message || "The preview worker failed";
    wiring.showError(message);
    wiring.showStatus(message);
  };

  return previews;
}

export function wirePreviewLinks(
  preview: HTMLElement,
  showStatus: (message?: string) => void,
): void {
  function handlePreviewLink(event: MouseEvent): void {
    if (event.type === "auxclick" && event.button !== 1) {
      return;
    }
    const link = event.target instanceof Element
      ? event.target.closest<HTMLAnchorElement>("a[href]")
      : null;
    const href = link?.getAttribute("href");
    if (!href) {
      return;
    }

    event.preventDefault();
    if (href.startsWith("#")) {
      if (href === "#") {
        preview.scrollTo({ top: 0 });
        return;
      }

      let id: string;
      try {
        id = decodeURIComponent(href.slice(1));
      } catch {
        return;
      }
      const target = Array.from(preview.querySelectorAll<HTMLElement>("[id]"))
        .find((element) => element.id === id);
      target?.scrollIntoView();
      return;
    }

    let protocol: string;
    try {
      protocol = new URL(href).protocol;
    } catch {
      showStatus(`Cannot open link: ${href}`);
      return;
    }
    if (protocol !== "http:" && protocol !== "https:" && protocol !== "mailto:") {
      showStatus(`Cannot open link: ${href}`);
      return;
    }

    void openExternal(href).then((result) => {
      if (!result.ok) {
        showStatus(formatMessage(result.error.messageKey, result.error.params));
      }
    }).catch((error) => {
      showStatus(error instanceof Error ? error.message : String(error));
    });
  }

  preview.addEventListener("click", handlePreviewLink);
  preview.addEventListener("auxclick", handlePreviewLink);
}
