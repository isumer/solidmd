import type {} from "../../core/resizeTrace";
import {
  previewTopForLine,
  sourceLineForPreviewTop,
  type PageGeometry,
  type SyncAnchor,
} from "./mapping";
import { resizeScrollDirection } from "./resizeInput";

const ENABLED_STORAGE_KEY = "syncScroll.enabled";
const RESIZE_INPUT_MS = 50;
type SyncPane = "editor" | "preview";

interface ResizeScrollPermit {
  readonly epoch: string;
  readonly pane: SyncPane;
  readonly expiresAt: number;
  readonly scrollTop: number;
  readonly direction: number;
}

export interface SyncScrollControllerOptions {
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
  private editorWriteTop: number | null = null;
  private editorTargetLine: number | null = null;
  private previewWriteTop: number | null = null;
  private anchorTimer: ReturnType<typeof setTimeout> | null = null;
  private documentRoot: Element | null;
  private pages: HTMLElement[] = [];
  private readonly pageSet = new Set<HTMLElement>();
  private readonly pendingPages = new Set<HTMLElement>();
  private pageGeometry: PageGeometry[] = [];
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
      : new ResizeObserver(() => this.scheduleDelayedRefresh(true));
    this.resizeObserver?.observe(options.preview);
    this.scheduleAnchorRefresh();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    delete this.options.preview.dataset["syncScrollOwner"];
    this.editorTargetLine = null;
    this.editorWriteTop = null;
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
    this.anchors = this.blockAnchors(preview, previewTop, scrollTop).sort((left, right) =>
      left.blockTop - right.blockTop || left.sourceLine - right.sourceLine);
  }

  dispose(): void {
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

  private readonly onEditorScroll = (event: Event): void => {
    if (!this.enabled || !this.isActive() || this.editorFrame) return;
    if (this.editorWriteTop !== null) {
      if (Math.abs(this.options.editorScroll.scrollTop - this.editorWriteTop) <= 1) return;
      this.editorWriteTop = null;
    }
    const epoch = this.options.getResizeEpoch?.();
    if (!this.acceptResizeScroll("editor", epoch, this.options.editorScroll.scrollTop)) return;
    window.recordResizeTrace?.("editor-scroll-accepted", { epoch, trusted: event.isTrusted });
    this.editorFrame = true;
    this.requestFrame(() => {
      this.editorFrame = false;
      window.recordResizeTrace?.("editor-sync-frame", { epoch: this.options.getResizeEpoch?.() });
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
      window.recordResizeTrace?.("editor-sync-write", { epoch, line, target });
      window.recordScrollPositionTrace?.("editor-to-preview-write", {
        epoch, line, target, editorTop: this.options.editorScroll.scrollTop,
        previewTop: this.options.preview.scrollTop,
      });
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
    if (event.isTrusted && event.type !== "pointermove") {
      window.recordResizeTrace?.("editor-input", {
        epoch: this.options.getResizeEpoch?.(), inputType: event.type,
      });
    }
    const permit = this.recordResizeInput("editor", event);
    const scrollInput = permit ||
      ((this.editorWriteTop !== null || this.blockedResizeTop.editor !== undefined) &&
        resizeScrollDirection(event, this.options.editorScroll, false) !== null);
    if (scrollInput) this.blockedResizeTop.editor = undefined;
    if (this.editorWriteTop !== null && scrollInput) {
      this.editorWriteTop = null;
      this.editorTargetLine = null;
    }
    if (event.type !== "pointermove" || permit) this.previewCanDriveEditor = false;
  };

  private readonly onPreviewInput = (event: Event): void => {
    if (event.isTrusted && event.type !== "pointermove") {
      window.recordResizeTrace?.("preview-input", {
        epoch: this.options.getResizeEpoch?.(), inputType: event.type,
      });
    }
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

  private readonly onPreviewScroll = (event: Event): void => {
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
      this.previewFrame || !this.hasAnchors()) {
      return;
    }
    const epoch = this.options.getResizeEpoch?.();
    if (!this.acceptResizeScroll("preview", epoch, top)) {
      this.previewTargetTop = null;
      return;
    }
    delete this.options.preview.dataset["syncScrollOwner"];
    this.previewTargetTop = top;
    this.previewTargetEpoch = epoch;
    window.recordResizeTrace?.("preview-scroll-accepted", { epoch, trusted: event.isTrusted });
    this.previewFrame = true;
    this.requestFrame(() => {
      this.previewFrame = false;
      window.recordResizeTrace?.("preview-sync-frame", { epoch: this.options.getResizeEpoch?.() });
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
    window.recordScrollPositionTrace?.("preview-to-editor-write", {
      epoch, line, editorTop: previousTop, previewTop: this.previewTargetTop,
      target: editor.scrollTop,
    });
    // CodeMirror can land on a different source line while wrapping settles.
    if (editor.scrollTop !== previousTop) this.editorWriteTop = editor.scrollTop;
  }

  private refreshAndReapply(): void {
    if (this.disposed || !this.isActive()) return;
    this.refreshAnchors();
    this.applyPreviewTarget(true);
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
    return this.nearbyPageAnchors(Math.max(0, high));
  }

  private anchorsForTop(top: number): readonly SyncAnchor[] {
    if (this.pageGeometry.length === 0) return this.anchors;
    let low = 0;
    let high = this.pageGeometry.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const geometry = this.pageGeometry[middle] as PageGeometry;
      if (geometry.top <= top) low = middle + 1;
      else high = middle - 1;
    }
    return this.nearbyPageAnchors(Math.max(0, high));
  }

  private nearbyPageAnchors(index: number): readonly SyncAnchor[] {
    const anchors: SyncAnchor[] = [];
    for (let offset = 0; offset < 2; offset += 1) {
      const geometry = this.pageGeometry[index + offset];
      if (geometry !== undefined) anchors.push(...geometry.anchors);
    }
    return anchors;
  }

  private measurePage(
    page: HTMLElement,
    previewTop: number,
    scrollTop: number,
  ): PageGeometry {
    const bounds = page.getBoundingClientRect();
    const blockAnchors = this.blockAnchors(page, previewTop, scrollTop);
    const blocks = page.querySelectorAll<HTMLElement>(".preview-block");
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
    const previous = new Map(this.pageGeometry.map((geometry) => [geometry.page, geometry]));
    const next: PageGeometry[] = [];
    let shift = 0;
    for (const page of this.pages) {
      const cached = previous.get(page);
      if (this.pendingPages.has(page) || cached === undefined) {
        const measured = this.measurePage(page, previewTop, scrollTop);
        shift += cached === undefined ? 0 : measured.height - cached.height;
        next.push(measured);
      } else {
        next.push(shift === 0 ? cached : { ...cached, top: cached.top + shift,
          anchors: cached.anchors.map((anchor) => ({ ...anchor, blockTop: anchor.blockTop + shift })) });
      }
    }
    this.pendingPages.clear();
    this.pageGeometry = next;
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
