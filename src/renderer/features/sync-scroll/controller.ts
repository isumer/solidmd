/* eslint-disable max-lines -- Both scroll directions share page geometry, resize ownership and echo suppression. */
import {
  previewTopForLine,
  sourceLineForPreviewTop,
  type PageGeometry,
  type SyncAnchor,
} from "./mapping";
import { resizeScrollDirection } from "./resizeInput";

const ENABLED_STORAGE_KEY = "syncScroll.enabled";
// Bound layout at each end of a distant jump to one section of nearby pages.
const JUMP_PAGE_LIMIT = 25;
const RESIZE_INPUT_MS = 50;
type PageBounds = Pick<DOMRect, "top" | "bottom" | "height">;
type SyncPane = "editor" | "preview";

interface ResizeScrollPermit {
  readonly epoch: string;
  readonly pane: SyncPane;
  readonly expiresAt: number;
  readonly scrollTop: number;
  readonly direction: number;
}

export interface SyncScrollControllerOptions {
  readonly afterEditorMeasure?: (expected: number, measured: () => void) => void;
  readonly blockLine: (element: HTMLElement) => number;
  readonly editorScroll: HTMLElement;
  readonly getResizeEpoch?: () => string | undefined;
  readonly isActive?: () => boolean;
  readonly preview: HTMLElement;
  readonly requestFrame?: (callback: FrameRequestCallback) => number;
  readonly sourceLineAtEditorTop: () => number;
  readonly scrollEditorToLine: (line: number) => void;
}

export class SyncScrollController {
  private anchors: readonly SyncAnchor[] = [];
  private enabled = localStorage.getItem(ENABLED_STORAGE_KEY) !== "false";
  private editorFrame = false;
  private previewFrame = false;
  private refreshFrame = false;
  private editorWrite: { top: number } | null = null;
  private editorTargetLine: number | null = null;
  private previewWriteTop: number | null = null;
  private anchorTimer: ReturnType<typeof setTimeout> | null = null;
  private documentRoot: Element | null;
  private pages: HTMLElement[] = [];
  private readonly pageSet = new Set<HTMLElement>();
  private readonly pendingPages = new Set<HTMLElement>();
  private reflowPending = false;
  private readonly deferredPages = new WeakSet<HTMLElement>();
  private pageGeometry: PageGeometry[] = [];
  private restoreDestination: (() => void) | undefined;
  private previewMaxTop = 0;
  private previewTargetTop: number | null = null;
  private previewTargetEpoch: string | undefined;
  private lastPreviewLine: number | null = null;
  private previewCanDriveEditor = true;
  private resizeInput: ResizeScrollPermit | null = null;
  private readonly blockedResizeTop: Record<SyncPane, number | undefined> = { editor: undefined, preview: undefined };
  private disposed = false;
  private readonly requestFrame: (callback: FrameRequestCallback) => number;
  private readonly isActive: () => boolean;
  private readonly mutationObserver: MutationObserver;
  private readonly resizeObserver: ResizeObserver | null;

  constructor(private readonly options: SyncScrollControllerOptions) {
    this.requestFrame = options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
    this.isActive = options.isActive ?? (() => true);
    this.documentRoot = options.preview.firstElementChild;
    window.addEventListener("pagehide", this.onPageHide, { once: true });
    options.editorScroll.addEventListener("scroll", this.onEditorScroll, { passive: true });
    options.editorScroll.addEventListener("keydown", this.onEditorInput, true);
    options.editorScroll.addEventListener("wheel", this.onEditorInput, { passive: true });
    options.editorScroll.addEventListener("pointerdown", this.onEditorInput, { passive: true });
    options.editorScroll.addEventListener("pointermove", this.onEditorInput, { passive: true });
    options.preview.addEventListener("scroll", this.onPreviewScroll, { passive: true });
    options.preview.addEventListener("pointerdown", this.onPreviewInput, { passive: true });
    options.preview.addEventListener("pointermove", this.onPreviewInput, { passive: true });
    options.preview.addEventListener("wheel", this.onPreviewInput, { passive: true });
    options.preview.addEventListener("keydown", this.onPreviewInput, true);
    options.preview.addEventListener(
      "contentvisibilityautostatechange",
      this.onContentVisibilityChange,
      true,
    );
    this.collectPages(options.preview);
    this.mutationObserver = new MutationObserver((records) => this.onPreviewMutation(records));
    this.mutationObserver.observe(options.preview, { childList: true, subtree: true });
    this.resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
        this.reflowPending = true;
        this.scheduleDelayedRefresh(true);
      });
    this.resizeObserver?.observe(options.preview);
    this.scheduleAnchorRefresh();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.restoreDestination?.();
    this.enabled = enabled;
    delete this.options.preview.dataset["syncScrollOwner"];
    this.editorTargetLine = null;
    this.editorWrite = null;
    this.previewWriteTop = null;
    this.blockedResizeTop.editor = undefined;
    this.blockedResizeTop.preview = undefined;
    localStorage.setItem(ENABLED_STORAGE_KEY, String(enabled));
  }

  toggle(): void {
    this.setEnabled(!this.enabled);
  }

  refreshAnchors(): void {
    const preview = this.options.preview;
    const previewTop = preview.getBoundingClientRect().top;
    const scrollTop = preview.scrollTop;
    this.previewMaxTop = Math.max(0, preview.scrollHeight - preview.clientHeight);
    if (this.pages.length > 0) {
      this.anchors = [];
      this.refreshPageGeometry(previewTop, scrollTop);
      return;
    }
    this.pageGeometry = [];
    this.pendingPages.clear();
    this.anchors = this.blockAnchors(preview, previewTop, scrollTop).sort((left, right) =>
      left.blockTop - right.blockTop || left.sourceLine - right.sourceLine);
  }

  dispose(): void {
    this.restoreDestination?.();
    this.disposed = true;
    delete this.options.preview.dataset["syncScrollOwner"];
    this.resizeInput = null;
    window.removeEventListener("pagehide", this.onPageHide);
    this.options.editorScroll.removeEventListener("scroll", this.onEditorScroll);
    this.options.editorScroll.removeEventListener("keydown", this.onEditorInput, true);
    this.options.editorScroll.removeEventListener("wheel", this.onEditorInput);
    this.options.editorScroll.removeEventListener("pointerdown", this.onEditorInput);
    this.options.editorScroll.removeEventListener("pointermove", this.onEditorInput);
    this.options.preview.removeEventListener("scroll", this.onPreviewScroll);
    this.options.preview.removeEventListener("pointerdown", this.onPreviewInput);
    this.options.preview.removeEventListener("pointermove", this.onPreviewInput);
    this.options.preview.removeEventListener("wheel", this.onPreviewInput);
    this.options.preview.removeEventListener("keydown", this.onPreviewInput, true);
    this.options.preview.removeEventListener(
      "contentvisibilityautostatechange",
      this.onContentVisibilityChange,
      true,
    );
    this.mutationObserver.disconnect();
    this.resizeObserver?.disconnect();
    if (this.anchorTimer !== null) clearTimeout(this.anchorTimer);
  }

  private readonly onPageHide = (): void => this.dispose();

  private readonly onEditorScroll = (): void => {
    if (!this.enabled || !this.isActive() || this.editorFrame) return;
    if (this.editorWrite !== null) {
      if (Math.abs(this.options.editorScroll.scrollTop - this.editorWrite.top) <= 1) return;
      this.editorWrite = null;
    }
    const epoch = this.options.getResizeEpoch?.();
    if (!this.acceptResizeScroll("editor", epoch, this.options.editorScroll.scrollTop)) return;
    this.editorFrame = true;
    this.requestFrame(() => {
      this.editorFrame = false;
      if (this.disposed || !this.enabled || !this.isActive() ||
        this.options.getResizeEpoch?.() !== epoch) return;
      const line = this.options.sourceLineAtEditorTop();
      if (this.editorTargetLine !== null && Math.abs(line - this.editorTargetLine) <= 1) return;
      this.editorTargetLine = null;
      this.previewTargetTop = null;
      this.lastPreviewLine = null;
      const target = previewTopForLine(
        this.anchorsForLine(line),
        line,
        this.previewMaxTop,
      );
      const preview = this.options.preview;
      const previousTop = preview.scrollTop;
      const previousOwner = preview.dataset["syncScrollOwner"];
      const claimOwnership = epoch === undefined && target !== previousTop && previousOwner !== "editor";
      // Disable native anchoring before writing, but undo the claim if the browser clamps to the old position.
      if (claimOwnership) preview.dataset["syncScrollOwner"] = "editor";
      preview.scrollTop = target;
      this.previewWriteTop = preview.scrollTop;
      if (claimOwnership && this.previewWriteTop === previousTop) {
        if (previousOwner === undefined) delete preview.dataset["syncScrollOwner"];
        else preview.dataset["syncScrollOwner"] = previousOwner;
      }
    });
  };

  private readonly onEditorInput = (event: Event): void => {
    const permit = this.recordResizeInput("editor", event);
    const scrollInput = permit ||
      ((this.editorWrite !== null || this.blockedResizeTop.editor !== undefined) &&
        resizeScrollDirection(event, this.options.editorScroll, false) !== null);
    if (scrollInput) this.blockedResizeTop.editor = undefined;
    if (this.editorWrite !== null && scrollInput) {
      this.editorWrite = null;
      this.editorTargetLine = null;
    }
    if (event.type !== "pointermove" || permit) this.previewCanDriveEditor = false;
  };

  private readonly onPreviewInput = (event: Event): void => {
    const permit = this.recordResizeInput("preview", event);
    if (this.blockedResizeTop.preview !== undefined &&
      (permit || resizeScrollDirection(event, this.options.preview, true) !== null)) {
      this.blockedResizeTop.preview = undefined;
    }
    if (event.type !== "pointermove" || permit) {
      delete this.options.preview.dataset["syncScrollOwner"];
      this.previewCanDriveEditor = true;
    }
  };

  private recordResizeInput(pane: SyncPane, event: Event): boolean {
    const epoch = this.options.getResizeEpoch?.();
    if (epoch === undefined) return false;
    if (event.type === "pointermove" && (!(event instanceof MouseEvent) || event.buttons !== 1)) {
      return false;
    }
    const element = pane === "editor" ? this.options.editorScroll : this.options.preview;
    const direction = resizeScrollDirection(event, element, pane === "preview");
    this.resizeInput = direction === null ? null : {
      epoch, pane, direction, scrollTop: element.scrollTop,
      expiresAt: performance.now() + RESIZE_INPUT_MS,
    };
    return direction !== null;
  }

  private consumeResizeInput(pane: SyncPane, epoch: string, top: number): boolean {
    const permit = this.resizeInput;
    if (permit?.epoch !== epoch || permit.pane !== pane) return false;
    const delta = top - permit.scrollTop;
    this.resizeInput = null;
    return performance.now() <= permit.expiresAt && delta !== 0 &&
      (permit.direction === 0 || Math.sign(delta) === permit.direction);
  }

  private acceptResizeScroll(pane: SyncPane, epoch: string | undefined, top: number): boolean {
    if (epoch !== undefined && !this.consumeResizeInput(pane, epoch, top)) {
      this.blockedResizeTop[pane] = top;
      return false;
    }
    // A delayed notification can repeat the position rejected during resize.
    if (epoch === undefined && this.blockedResizeTop[pane] === top) return false;
    this.blockedResizeTop[pane] = undefined;
    return true;
  }

  private readonly onPreviewScroll = (): void => {
    if (this.anchorTimer !== null) this.scheduleDelayedRefresh(true, 250);
    const preview = this.options.preview;
    const top = preview.scrollTop;
    const writtenTop = this.previewWriteTop;
    if (writtenTop !== null && Math.abs(top - writtenTop) <= 1) return;
    if (writtenTop !== null && preview.dataset["syncScrollOwner"] === "editor" && top < writtenTop) {
      const maxTop = Math.max(0, preview.scrollHeight - preview.clientHeight);
      // Anchoring is disabled, but a shrinking scroll range can still clamp the offset.
      if (writtenTop > maxTop && Math.abs(top - maxTop) <= 1) {
        this.previewWriteTop = top;
        this.previewTargetTop = null;
        return;
      }
    }
    this.previewWriteTop = null;
    if (!this.enabled || !this.isActive() || !this.previewCanDriveEditor ||
      !this.hasAnchors()) {
      return;
    }
    const epoch = this.options.getResizeEpoch?.();
    if (!this.acceptResizeScroll("preview", epoch, top)) {
      if (!this.previewFrame) this.previewTargetTop = null;
      return;
    }
    delete this.options.preview.dataset["syncScrollOwner"];
    this.previewTargetTop = top;
    this.previewTargetEpoch = epoch;
    if (this.previewFrame) return;
    this.previewFrame = true;
    this.requestFrame(() => {
      this.previewFrame = false;
      this.applyPreviewTarget(false);
    });
  };

  private readonly onContentVisibilityChange = (event: Event): void => {
    this.markPagesWithin(event.target);
    if (event.target === this.options.preview) {
      this.scheduleAnchorRefresh();
    } else {
      this.scheduleDelayedRefresh(true, 50);
    }
  };

  private applyPreviewTarget(skipUnchanged: boolean): void {
    if (this.disposed || !this.enabled || this.previewTargetTop === null || !this.hasAnchors()) return;
    const epoch = this.options.getResizeEpoch?.();
    if (!this.isActive() || !this.previewCanDriveEditor || epoch !== this.previewTargetEpoch ||
      (skipUnchanged && epoch !== undefined)) {
      this.previewTargetTop = null;
      return;
    }
    const anchors = this.anchorsForTop(this.previewTargetTop);
    if (anchors.length === 0) return;
    const line = sourceLineForPreviewTop(anchors, this.previewTargetTop);
    if (skipUnchanged && line === this.lastPreviewLine) return;
    this.lastPreviewLine = line;
    this.editorTargetLine = line;
    const editor = this.options.editorScroll;
    const previousTop = editor.scrollTop;
    this.options.scrollEditorToLine(line);
    // CodeMirror can land on a different source line while wrapping settles.
    const top = editor.scrollTop;
    if (top === previousTop) return;
    const write = { top };
    this.editorWrite = write;
    this.options.afterEditorMeasure?.(top, () => {
      if (this.editorWrite === write && !this.disposed && this.isActive() &&
        this.options.getResizeEpoch?.() === epoch) write.top = editor.scrollTop;
    });
  }

  private refreshAndReapply(): void {
    if (this.disposed || !this.isActive()) return;
    this.refreshAnchors();
    if (!this.previewFrame) this.applyPreviewTarget(true);
  }

  private hasAnchors(): boolean {
    return this.pageGeometry.some((geometry) => geometry.anchors.length > 0) ||
      this.anchors.length > 0;
  }

  private anchorsForLine(line: number): readonly SyncAnchor[] {
    if (this.pageGeometry.length === 0) return this.anchors;
    let low = 0;
    let high = this.pageGeometry.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const geometry = this.pageGeometry[middle] as PageGeometry;
      if (geometry.sourceLine <= line) low = middle + 1;
      else high = middle - 1;
    }
    const index = Math.max(0, high);
    const target = this.pageGeometry[index];
    if (target && this.deferredPages.has(target.page)) {
      const exact = this.measureDestination(target.page, index);
      if (exact.length > 0) return [...exact, ...(this.pageGeometry[index + 1]?.anchors ?? [])];
    }
    return this.nearbyPageAnchors(index);
  }

  private measureDestination(page: HTMLElement, index: number): SyncAnchor[] {
    this.restoreDestination?.();
    const { preview } = this.options;
    const opened = new Map<HTMLElement, [string, string]>();
    const restore = (): void => {
      if (this.restoreDestination !== restore) return;
      this.restoreDestination = undefined;
      for (const [node, [value, priority]] of opened) {
        if (node.style.contentVisibility !== "visible") continue;
        if (value) node.style.setProperty("content-visibility", value, priority);
        else node.style.removeProperty("content-visibility");
      }
    };
    this.restoreDestination = restore;
    try {
      // A skipped ancestor also hides its pages. Lay out the destination and
      // nearby predecessors together before the single scrollTop write.
      const openPage = (i: number): void => {
        const item = this.pageGeometry[i];
        if (!item || !this.deferredPages.has(item.page)) return;
        let node: HTMLElement | null = item.page;
        while (node && !opened.has(node) &&
          node.matches(".preview-page, .preview-section, .preview-chapter")) {
          const { style } = node;
          if (style.contentVisibility === "hidden") break;
          opened.set(node, [style.contentVisibility, style.getPropertyPriority("content-visibility")]);
          style.setProperty("content-visibility", "visible");
          node = node.parentElement;
        }
      };
      // Chromium can still be revealing pages near the old viewport when
      // the jump starts. Their height changes also shift a destination below.
      const first = this.pageIndexAtTop(preview.scrollTop);
      const limit = Math.min(index - JUMP_PAGE_LIMIT, first + JUMP_PAGE_LIMIT);
      for (let i = first; i < limit; i += 1) openPage(i);
      for (let i = index; i >= Math.max(0, index - JUMP_PAGE_LIMIT); i -= 1) openPage(i);
      const anchors = this.blockAnchors(page, preview.getBoundingClientRect().top, preview.scrollTop);
      // Restoring before paint lets Chromium reinstate placeholder heights.
      this.requestFrame(restore);
      return anchors;
    } catch (error) {
      restore();
      throw error;
    }
  }

  private anchorsForTop(top: number): readonly SyncAnchor[] {
    if (this.pageGeometry.length === 0) return this.anchors;
    return this.nearbyPageAnchors(this.pageIndexAtTop(top));
  }

  private pageIndexAtTop(top: number): number {
    let low = 0;
    let high = this.pageGeometry.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const geometry = this.pageGeometry[middle] as PageGeometry;
      if (geometry.top <= top) low = middle + 1;
      else high = middle - 1;
    }
    return Math.max(0, high);
  }

  private nearbyPageAnchors(index: number): readonly SyncAnchor[] {
    const anchors: SyncAnchor[] = [];
    for (let offset = 0; offset < 2; offset += 1) {
      const geometry = this.pageGeometry[index + offset];
      if (geometry !== undefined) anchors.push(...geometry.anchors);
    }
    return anchors;
  }

  // Estimate only while Chromium skips the group. Measuring every descendant
  // would force layout of the entire document. A visibility event invalidates it.
  private readonly groups = new Map<HTMLElement, Map<HTMLElement, PageBounds> | null>();

  private groupBounds(group: HTMLElement, page: HTMLElement): PageBounds | undefined {
    if (!this.groups.has(group)) {
      // A skipped container still has a visible box. Only estimate the group
      // when none of its direct children participates in layout.
      let child = group.firstElementChild;
      while (child?.checkVisibility?.({ contentVisibilityAuto: true }) === false) {
        child = child.nextElementSibling;
      }
      if (child !== null) {
        this.groups.set(group, null);
      } else {
        const box = group.getBoundingClientRect();
        const pages = group.querySelectorAll<HTMLElement>(".preview-page");
        const height = box.height / pages.length;
        const bounds = new Map<HTMLElement, PageBounds>();
        pages.forEach((item, i) => {
          const top = box.top + i * height;
          bounds.set(item, { top, height, bottom: top + height });
        });
        this.groups.set(group, bounds);
      }
    }
    return this.groups.get(group)?.get(page);
  }

  private measurePage(
    page: HTMLElement,
    previewTop: number,
    scrollTop: number,
  ): PageGeometry {
    const section = page.parentElement;
    const chapter = section?.parentElement;
    const estimate = (chapter?.classList.contains("preview-chapter") ? this.groupBounds(chapter, page) : undefined)
      ?? (section?.classList.contains("preview-section") ? this.groupBounds(section, page) : undefined);
    const bounds = estimate ?? page.getBoundingClientRect();

    const blocks = page.querySelectorAll<HTMLElement>(".preview-block");
    const deferred = estimate !== undefined || (blocks.length > 0 &&
      Array.from(blocks).every((block) => block.checkVisibility?.({ contentVisibilityAuto: true }) === false));
    if (deferred) this.deferredPages.add(page);
    else this.deferredPages.delete(page);
    const blockAnchors = deferred ? [] : this.blockAnchors(page, previewTop, scrollTop);
    const first = blocks.item(0);
    const last = blocks.item(blocks.length - 1);
    const sourceLine = first === null
      ? Number.MAX_SAFE_INTEGER
      : this.options.blockLine(first) + 1;
    const top = bounds.top - previewTop + scrollTop;
    const fallback = bounds.height > 0 && first !== null
      ? [{ sourceLine, blockTop: top, blockHeight: bounds.height }]
      : [];
    const anchors = blockAnchors.length > 0 ? blockAnchors : fallback;
    return {
      anchors: blockAnchors.length > 0
        ? anchors
        : this.withTerminalAnchor(page, blocks, last, anchors, bounds.bottom - previewTop + scrollTop),
      height: bounds.height,
      page,
      sourceLine,
      top,
    };
  }

  private withTerminalAnchor(
    page: HTMLElement,
    blocks: NodeListOf<HTMLElement>,
    last: HTMLElement | null,
    anchors: readonly SyncAnchor[],
    bottom: number,
  ): readonly SyncAnchor[] {
    if (this.pages.at(-1) !== page || last === null) return anchors;
    const previous = blocks.item(blocks.length - 2);
    const lastLine = this.options.blockLine(last) + 1;
    const lineStep = previous === null
      ? 1
      : Math.max(1, lastLine - (this.options.blockLine(previous) + 1));
    const terminal = { sourceLine: lastLine + lineStep, blockTop: bottom, blockHeight: 0 };
    return anchors.at(-1)?.blockTop !== undefined && bottom > (anchors.at(-1)?.blockTop ?? bottom)
      ? [...anchors, terminal]
      : anchors;
  }

  private blockAnchors(
    container: ParentNode,
    previewTop: number,
    scrollTop: number,
  ): SyncAnchor[] {
    return [...container.querySelectorAll<HTMLElement>(".preview-block")]
      .flatMap((block) => {
        const bounds = block.getBoundingClientRect();
        return bounds.height <= 0 ? [] : [{
          sourceLine: this.options.blockLine(block) + 1,
          blockTop: bounds.top - previewTop + scrollTop,
          blockHeight: bounds.height,
        }];
      });
  }

  private refreshPageGeometry(
    previewTop: number,
    scrollTop: number,
  ): void {
    this.groups.clear();
    const previous = this.pageGeometry;
    let remeasure = this.reflowPending;
    this.reflowPending = false;
    const next: PageGeometry[] = [];
    let shift = 0;
    for (const page of this.pages) {
      const index = next.length;
      const cached = previous[index];
      // A changed prefix shifts every later page. The last page also owns a terminal anchor.
      if (cached?.page !== page) remeasure = true;
      const terminalChanged = (index === previous.length - 1) !== (index === this.pages.length - 1);
      if (remeasure || terminalChanged || this.pendingPages.has(page) || cached === undefined) {
        const measured = this.measurePage(page, previewTop, scrollTop);
        if (!remeasure && cached) shift += measured.height - cached.height;
        next.push(measured);
      } else {
        next.push(shift === 0 ? cached : { ...cached, top: cached.top + shift,
          anchors: cached.anchors.map((anchor) => ({ ...anchor, blockTop: anchor.blockTop + shift })) });
      }
    }
    this.pendingPages.clear();
    this.pageGeometry = next;
    this.groups.clear();
  }

  private onPreviewMutation(records: readonly MutationRecord[]): void {
    const nextRoot = this.options.preview.firstElementChild;
    if (nextRoot !== this.documentRoot) {
      this.documentRoot = nextRoot;
      delete this.options.preview.dataset["syncScrollOwner"];
      this.anchors = [];
      this.pages = [];
      this.pageGeometry = [];
      this.pageSet.clear();
      this.pendingPages.clear();
      this.previewTargetTop = null;
      this.lastPreviewLine = null;
      this.editorTargetLine = null;
      this.editorWrite = null;
      this.previewWriteTop = null;
      this.blockedResizeTop.editor = undefined;
      this.blockedResizeTop.preview = undefined;
    }
    if (records.some((record) => record.removedNodes.length > 0)) {
      this.pages = this.pages.filter((page) => {
        const keep = page.isConnected && this.documentRoot?.contains(page) === true;
        if (!keep) this.pageSet.delete(page);
        return keep;
      });
    }
    for (const record of records) {
      this.markMutationPage(record.target);
      for (const node of record.addedNodes) this.collectPages(node);
    }
    this.scheduleAnchorRefresh();
  }

  private collectPages(root: Node): void {
    if (root instanceof HTMLElement && root.classList.contains("preview-page")) {
      this.insertPage(root);
      return;
    }
    if (!(root instanceof Element)) return;
    const canContainPages = root === this.options.preview ||
      root instanceof HTMLElement &&
      (root.classList.contains("preview-section") ||
        root.classList.contains("preview-chapter") ||
        root.classList.contains("preview-document"));
    if (!canContainPages) return;
    for (const page of root.querySelectorAll<HTMLElement>(".preview-page")) {
      this.insertPage(page);
    }
  }

  private insertPage(page: HTMLElement): void {
    if (this.pageSet.has(page)) return;
    this.pendingPages.add(page);
    const last = this.pages.at(-1);
    if (last === undefined ||
      (last.compareDocumentPosition(page) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      this.pages.push(page);
      this.pageSet.add(page);
      return;
    }
    let low = 0;
    let high = this.pages.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const current = this.pages[middle] as HTMLElement;
      if ((current.compareDocumentPosition(page) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    this.pages.splice(low, 0, page);
    this.pageSet.add(page);
  }

  private scheduleAnchorRefresh(): void {
    if (this.refreshFrame) return;
    this.refreshFrame = true;
    this.requestFrame(() => {
      this.refreshFrame = false;
      this.refreshAndReapply();
    });
  }

  private markPagesWithin(target: EventTarget | Node | null): void {
    if (!(target instanceof Element)) return;
    if (target instanceof HTMLElement && target.classList.contains("preview-page")) {
      this.pendingPages.add(target);
      return;
    }
    for (const page of target.querySelectorAll<HTMLElement>(".preview-page")) {
      this.pendingPages.add(page);
    }
  }

  private markMutationPage(target: Node): void {
    if (!(target instanceof Element)) return;
    const page = target instanceof HTMLElement && target.classList.contains("preview-page")
      ? target
      : target.closest<HTMLElement>(".preview-page");
    if (page !== null) this.pendingPages.add(page);
  }

  private scheduleDelayedRefresh(restart = false, delay = 100): void {
    if (this.anchorTimer !== null) {
      if (!restart) return;
      clearTimeout(this.anchorTimer);
    }
    this.anchorTimer = setTimeout(() => {
      this.anchorTimer = null;
      this.scheduleAnchorRefresh();
    }, delay);
  }
}
