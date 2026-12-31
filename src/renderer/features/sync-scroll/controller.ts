/* eslint-disable max-lines -- The two scroll directions share frame ownership, resize state and the page geometry cache. */
import type {} from "../../core/resizeTrace";
import {
  previewTopForLine,
  sourceLineForPreviewTop,
  type PageGeometry,
  type SyncAnchor,
} from "./mapping";
import { PreparedPageStyles } from "./preparedPageStyles";
import type { R3PreparationTrace } from "./r3PreparationTrace";
import { resizeScrollDirection } from "./resizeInput";

const ENABLED_STORAGE_KEY = "syncScroll.enabled";
const RESIZE_INPUT_MS = 50;
type SyncPane = "editor" | "preview";
type SyncScrollDiagnosticKind = 0 | 1 | 2 | 3 | 4;
type SyncScrollDiagnosticRecorder = (kind: SyncScrollDiagnosticKind, phase: 0 | 1, time: number) => void;

function recordSyncScrollDiagnostic(kind: SyncScrollDiagnosticKind, phase: 0 | 1): void {
  const scope = window as Window & { __recordSyncScrollDiagnostic?: SyncScrollDiagnosticRecorder };
  try {
    scope.__recordSyncScrollDiagnostic?.(kind, phase, performance.now());
  } catch {
    // A temporary diagnostic hook must not change scroll behavior.
  }
}

function matchesEditorScrollTop(expected: number, actual: number): boolean {
  const scale = window.devicePixelRatio;
  // Chromium rounds to a device pixel and exposes the CSS offset at float precision.
  const pixels = Math.round(Math.fround(expected * scale));
  return actual === Math.fround(pixels / scale);
}

interface ResizeScrollPermit {
  readonly epoch: string;
  readonly pane: SyncPane;
  readonly expiresAt: number;
  readonly scrollTop: number;
  readonly direction: number;
}

interface ResizePreviewMove {
  phase: "queued" | "unresolved" | "closing";
  readonly epoch: string;
  readonly top: number;
  readonly root: Element | null;
}

interface DeferredSectionGeometry {
  readonly top: number;
  end: number;
  liveHeight: number | undefined;
}

interface PreviewVisibilitySubscription {
  flush(): void;
  disconnect(): void;
}

export interface SyncScrollControllerOptions {
  readonly blockLine: (element: HTMLElement) => number;
  readonly editorScroll: HTMLElement;
  readonly captureEditorAnchor?: () => () => number | null;
  readonly getResizeEpoch?: () => string | undefined;
  readonly isActive?: () => boolean;
  readonly preview: HTMLElement;
  readonly previewVisibility?: {
    isHidden(): boolean;
    observe(changed: () => void): PreviewVisibilitySubscription;
  };
  readonly requestFrame?: (callback: FrameRequestCallback) => number;
  readonly isBlankSourceLine?: (line: number) => boolean;
  readonly sourceLineAtEditorTop: () => number;
  readonly scrollEditorToLine: (line: number) => void;
}

export class SyncScrollController {
  private anchors: readonly SyncAnchor[] = [];
  private enabled = localStorage.getItem(ENABLED_STORAGE_KEY) !== "false";
  private pendingEditorFrame: (() => void) | null = null;
  private previewFrame: { readonly epoch: string | undefined } | null = null;
  private pendingRefresh: (() => void) | null = null;
  private previewGeometryNeedsRefresh = false;
  private readEditorAnchorTop: (() => number | null) | null = null;
  private editorLayoutTop: number | null = null;
  private editorWriteTop: number | null = null;
  private editorTargetLine: number | null = null;
  private previewWriteTop: number | null = null;
  private resizePreviewMove: ResizePreviewMove | null = null;
  private closingPreviewTop: number | undefined;
  private anchorTimer: ReturnType<typeof setTimeout> | null = null;
  private documentRoot: Element | null;
  private pages: HTMLElement[] = [];
  private readonly pageSet = new Set<HTMLElement>();
  private readonly pendingPages = new Set<HTMLElement>();
  private readonly backgroundPages = new Set<HTMLElement>();
  private sectionEndOffsets = new WeakMap<HTMLElement, number>();
  private readonly deferredPages = new Set<HTMLElement>();
  // A provisional cache entry needs a real boundary only if it participates in interpolation.
  private readonly unmeasuredPages = new Set<HTMLElement>();
  private deferredSections = new Map<HTMLElement, DeferredSectionGeometry>();
  private measuredPages = new WeakMap<
    HTMLElement, { width: number; pageWidth: number; geometry: PageGeometry }
  >();
  private pageGeometry: PageGeometry[] = [];
  private visiblePageGeometry: { geometry: PageGeometry; width: number } | null = null;
  private previewMaxTop = 0;
  private previewTargetTop: number | null = null;
  private advancedPreviewTop: number | null = null;
  private previewTargetEpoch: string | undefined;
  private lastPreviewLine: number | null = null;
  private previewCanDriveEditor = true;
  private resizeInput: ResizeScrollPermit | null = null;
  private observedResizeEpoch: string | undefined;
  private editorResizePosition: { epoch: string; top: number } | null = null;
  private readonly blockedResizeTop: Record<SyncPane, number | undefined> = { editor: undefined, preview: undefined };
  private readonly preparedPageStyles: PreparedPageStyles;
  private disposed = false;
  private readonly requestFrame: (callback: FrameRequestCallback) => number;
  private readonly isActive: () => boolean;
  private readonly mutationObserver: MutationObserver;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly previewVisibilitySubscription: PreviewVisibilitySubscription | undefined;

  constructor(private readonly options: SyncScrollControllerOptions) {
    this.requestFrame = options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
    this.isActive = () => !options.previewVisibility?.isHidden() && (options.isActive?.() ?? true);
    this.preparedPageStyles = new PreparedPageStyles(
      (callback) => this.requestFrame(callback),
      () => this.isActive(),
    );
    this.observedResizeEpoch = options.getResizeEpoch?.();
    this.documentRoot = options.preview.firstElementChild;
    window.addEventListener("pagehide", this.onPageHide, { once: true });
    options.editorScroll.addEventListener("scroll", this.onEditorScroll, { passive: true });
    options.editorScroll.addEventListener("resizeepochchange", this.onResizeEpochChange);
    options.editorScroll.addEventListener("keydown", this.onEditorInput, true);
    options.editorScroll.addEventListener("wheel", this.onEditorInput, { passive: true });
    options.editorScroll.addEventListener("pointerdown", this.onEditorInput, { passive: true });
    options.editorScroll.addEventListener("pointermove", this.onEditorInput, { passive: true });
    options.preview.addEventListener("scroll", this.onPreviewScroll, { passive: true });
    options.preview.addEventListener("resizepreviewsettled", this.onResizePreviewSettled);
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
    this.previewVisibilitySubscription = options.previewVisibility?.observe(this.onPreviewVisibilityChanged);
    this.scheduleAnchorRefresh();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.preparedPageStyles.clear();
    this.enabled = enabled;
    this.cancelResizePreviewMove();
    this.invalidateEditorAnchor();
    this.closingPreviewTop = undefined;
    this.advancedPreviewTop = null;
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
    if (this.options.previewVisibility?.isHidden()) return;
    this.previewGeometryNeedsRefresh = false;
    this.visiblePageGeometry = null;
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
    this.preparedPageStyles.clear();
    this.disposed = true;
    this.cancelResizePreviewMove();
    this.unmeasuredPages.clear();
    this.invalidateEditorAnchor();
    this.closingPreviewTop = undefined;
    delete this.options.preview.dataset["syncScrollOwner"];
    this.resizeInput = null;
    window.removeEventListener("pagehide", this.onPageHide);
    this.options.editorScroll.removeEventListener("scroll", this.onEditorScroll);
    this.options.editorScroll.removeEventListener("resizeepochchange", this.onResizeEpochChange);
    this.options.editorScroll.removeEventListener("keydown", this.onEditorInput, true);
    this.options.editorScroll.removeEventListener("wheel", this.onEditorInput);
    this.options.editorScroll.removeEventListener("pointerdown", this.onEditorInput);
    this.options.editorScroll.removeEventListener("pointermove", this.onEditorInput);
    this.options.preview.removeEventListener("scroll", this.onPreviewScroll);
    this.options.preview.removeEventListener("resizepreviewsettled", this.onResizePreviewSettled);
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
    this.previewVisibilitySubscription?.disconnect();
    this.cancelAnchorRefresh();
  }

  private readonly onPreviewVisibilityChanged = (): void => {
    this.preparedPageStyles.clear();
    this.pendingEditorFrame = null;
    this.cancelResizePreviewMove();
    this.previewFrame = null;
    this.cancelAnchorRefresh();
    this.invalidateEditorAnchor();
    this.editorWriteTop = null;
    this.editorTargetLine = null;
    this.previewWriteTop = null;
    this.previewTargetTop = null;
    this.advancedPreviewTop = null;
    this.lastPreviewLine = null;
    this.closingPreviewTop = undefined;
    this.editorResizePosition = null;
    this.resizeInput = null;
    this.blockedResizeTop.editor = undefined;
    this.blockedResizeTop.preview = undefined;
    this.previewCanDriveEditor = true;
    delete this.options.preview.dataset["syncScrollOwner"];

    this.previewGeometryNeedsRefresh = true;
    this.anchors = [];
    this.pageGeometry = [];
    this.visiblePageGeometry = null;
    this.deferredPages.clear();
    this.unmeasuredPages.clear();
    this.deferredSections.clear();
    this.backgroundPages.clear();
    this.sectionEndOffsets = new WeakMap();
    this.measuredPages = new WeakMap();
    this.scheduleAnchorRefresh();
  };

  private readonly onPageHide = (): void => this.dispose();

  private readonly onResizeEpochChange = (): void => {
    this.preparedPageStyles.clear();
    const epoch = this.options.getResizeEpoch?.();
    const previousEpoch = this.observedResizeEpoch;
    // Visibility resets editor geometry, but resize ownership spans hide and reveal.
    this.observedResizeEpoch = epoch;
    if (this.options.previewVisibility?.isHidden()) return;
    this.invalidateEditorAnchor();
    if (this.previewFrame !== null && this.previewFrame.epoch !== epoch) this.previewFrame = null;
    if (epoch !== undefined) {
      this.cancelResizePreviewMove();
      this.closingPreviewTop = undefined;
      const top = this.editorResizePosition?.top ?? this.options.editorScroll.scrollTop;
      this.editorResizePosition = { epoch, top };
      return;
    }
    const position = this.editorResizePosition;
    this.editorResizePosition = null;
    const move = this.resizePreviewMove;
    if (move !== null && move.epoch === previousEpoch) this.closeResizePreview(move);
    if (position === null || !this.enabled || !this.isActive()) return;
    const top = this.options.editorScroll.scrollTop;
    if (position.top === top) return;
    // The layout position can be present before its first scroll event is delivered.
    this.blockedResizeTop.editor = this.consumeResizeInput("editor", position.epoch, top)
      ? undefined
      : top;
  };

  private closeResizePreview(move: ResizePreviewMove): void {
    if (move.phase === "closing") return;
    const needsFrame = move.phase === "unresolved";
    move.phase = "closing";
    if (needsFrame) this.requestFrame(() => this.replayResizePreview(move));
  }

  private replayResizePreview(move: ResizePreviewMove): void {
    if (this.resizePreviewMove !== move) return;
    this.resizePreviewMove = null;
    const preview = this.options.preview;
    if (this.disposed || !this.enabled || !this.isActive() || !this.previewCanDriveEditor ||
      this.previewFrame !== null || this.options.getResizeEpoch?.() !== undefined ||
      this.previewTargetEpoch !== move.epoch || this.previewTargetTop !== move.top ||
      preview.firstElementChild !== move.root || preview.scrollTop !== move.top ||
      preview.dataset["syncScrollOwner"] === "editor") return;

    // Refresh without reapplying the old epoch's target.
    this.previewTargetTop = null;
    this.pendingRefresh?.();
    this.previewTargetTop = move.top;
    this.previewTargetEpoch = undefined;
    this.applyPreviewTarget(false);
    if (this.previewTargetTop === move.top) this.advancedPreviewTop = move.top;
  }

  private cancelResizePreviewMove(): void {
    this.resizePreviewMove = null;
    if (this.previewFrame?.epoch !== undefined) this.previewFrame = null;
  }

  private cancelResizePreviewOnInput(event: Event): void {
    if (event.type !== "pointermove" || (event instanceof MouseEvent && event.buttons === 1)) {
      this.cancelResizePreviewMove();
    }
  }

  invalidateEditorAnchor(): void {
    this.readEditorAnchorTop = null;
    this.editorLayoutTop = null;
  }

  editorLayoutChanged(): void {
    const readTop = this.readEditorAnchorTop;
    if (readTop === null) return;
    if (this.disposed || !this.enabled || !this.isActive() ||
      this.options.preview.firstElementChild !== this.documentRoot) {
      this.invalidateEditorAnchor();
      return;
    }
    const expected = readTop();
    const top = this.options.editorScroll.scrollTop;
    if (expected !== null && top !== this.editorWriteTop &&
      matchesEditorScrollTop(expected, top)) {
      this.editorLayoutTop = top;
      this.readEditorAnchorTop = null;
    } else if (expected !== null || top !== this.editorWriteTop) {
      this.invalidateEditorAnchor();
    }
  }

  // eslint-disable-next-line max-lines-per-function -- Keep input acceptance and the frame that owns the preview write in the same closure.
  private readonly onEditorScroll = (event: Event): void => {
    this.previewVisibilitySubscription?.flush();
    if (!this.enabled || !this.isActive() || this.pendingEditorFrame !== null) return;
    const top = this.options.editorScroll.scrollTop;
    if (top === this.editorLayoutTop && this.options.preview.firstElementChild === this.documentRoot) return;
    if (this.editorWriteTop !== null) {
      if (this.editorLayoutTop === null && Math.abs(top - this.editorWriteTop) <= 1) return;
      this.editorWriteTop = null;
    }
    this.invalidateEditorAnchor();
    const epoch = this.options.getResizeEpoch?.();
    if (!this.acceptResizeScroll("editor", epoch, top)) return;
    this.cancelResizePreviewMove();
    if (this.editorResizePosition !== null && epoch === this.editorResizePosition.epoch) {
      this.editorResizePosition.top = top;
    }
    window.recordResizeTrace?.("editor-scroll-accepted", { epoch, trusted: event.isTrusted });
    const trace = window.beginR3PreparationTrace?.();
    const frame = (): void => {
      trace?.([1]);
      if (this.pendingEditorFrame !== frame) return;
      this.pendingEditorFrame = null;
      window.recordResizeTrace?.("editor-sync-frame", { epoch: this.options.getResizeEpoch?.() });
      if (this.disposed || !this.enabled || !this.isActive() ||
        this.options.getResizeEpoch?.() !== epoch) return;
      this.refreshRevealedPreview();
      const line = this.options.sourceLineAtEditorTop();
      if (this.editorTargetLine !== null && Math.abs(line - this.editorTargetLine) <= 1) return;
      this.editorTargetLine = null;
      this.previewTargetTop = null;
      this.lastPreviewLine = null;
      const clearStarted = trace === undefined ? 0 : performance.now();
      this.preparedPageStyles.clear();
      const clearMs = trace === undefined ? 0 : performance.now() - clearStarted;
      try {
        const target = previewTopForLine(
          this.anchorsForLine(line, epoch === undefined, trace, clearMs),
          line,
          this.previewMaxTop,
          epoch === undefined ? this.options.isBlankSourceLine : undefined,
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
        trace?.([3]);
        window.recordScrollPositionTrace?.("editor-to-preview-applied", {
          previewTop: this.previewWriteTop,
        });
        if (claimOwnership && this.previewWriteTop === previousTop) {
          if (previousOwner === undefined) delete preview.dataset["syncScrollOwner"];
          else preview.dataset["syncScrollOwner"] = previousOwner;
        }
      } catch (error) {
        this.preparedPageStyles.clear();
        throw error;
      }
    };
    this.pendingEditorFrame = frame;
    this.requestFrame(frame);
  };

  private readonly onEditorInput = (event: Event): void => {
    this.previewVisibilitySubscription?.flush();
    if (event.type !== "pointermove") this.preparedPageStyles.clear();
    if (this.options.previewVisibility?.isHidden()) return;
    this.cancelResizePreviewOnInput(event);
    if (event.isTrusted && event.type !== "pointermove") {
      window.recordResizeTrace?.("editor-input", {
        epoch: this.options.getResizeEpoch?.(), inputType: event.type,
      });
    }
    const permit = this.recordResizeInput("editor", event);
    const scrollInput = permit ||
      ((this.editorWriteTop !== null || this.editorLayoutTop !== null || this.blockedResizeTop.editor !== undefined) &&
        resizeScrollDirection(event, this.options.editorScroll, false) !== null);
    if (scrollInput) {
      this.blockedResizeTop.editor = undefined;
      this.invalidateEditorAnchor();
    }
    if (this.editorWriteTop !== null && scrollInput) {
      this.editorWriteTop = null;
      this.editorTargetLine = null;
    }
    if (event.type !== "pointermove" || permit) this.previewCanDriveEditor = false;
  };

  private readonly onPreviewInput = (event: Event): void => {
    this.previewVisibilitySubscription?.flush();
    if (event.type !== "pointermove") this.preparedPageStyles.clear();
    if (this.options.previewVisibility?.isHidden()) return;
    this.cancelResizePreviewOnInput(event);
    if (event.isTrusted && event.type !== "pointermove") {
      window.recordResizeTrace?.("preview-input", {
        epoch: this.options.getResizeEpoch?.(), inputType: event.type,
      });
    }
    const permit = this.recordResizeInput("preview", event);
    if ((this.blockedResizeTop.preview !== undefined || this.closingPreviewTop !== undefined) &&
      (permit || resizeScrollDirection(event, this.options.preview, true) !== null)) {
      this.blockedResizeTop.preview = undefined;
      this.closingPreviewTop = undefined;
    }
    if (event.type !== "pointermove" || permit) {
      delete this.options.preview.dataset["syncScrollOwner"];
      this.previewCanDriveEditor = true;
      this.advancedPreviewTop = null;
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

  private readonly onResizePreviewSettled = (): void => {
    if (!this.enabled || !this.isActive() || this.options.getResizeEpoch?.() === undefined) return;
    // The DOM scroll event may arrive after the resize epoch has already cleared.
    this.cancelResizePreviewMove();
    this.closingPreviewTop = this.options.preview.scrollTop;
    this.blockedResizeTop.preview = undefined;
    this.previewWriteTop = null;
    this.previewTargetTop = null;
  };

  // eslint-disable-next-line max-lines-per-function -- Keep resize ownership checks and the matching queued frame together.
  private readonly onPreviewScroll = (event: Event): void => {
    this.previewVisibilitySubscription?.flush();
    if (this.options.previewVisibility?.isHidden()) return;
    if (this.anchorTimer !== null) this.scheduleDelayedRefresh(true, 250);
    const preview = this.options.preview;
    const top = preview.scrollTop;
    const move = this.resizePreviewMove;
    if (move !== null && move.top !== top) this.cancelResizePreviewMove();
    if (this.closingPreviewTop === top) return;
    this.closingPreviewTop = undefined;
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
      this.previewFrame !== null || (!this.hasAnchors() && !this.previewGeometryNeedsRefresh)) {
      return;
    }
    const epoch = this.options.getResizeEpoch?.();
    if (!this.acceptResizeScroll("preview", epoch, top)) {
      if (this.resizePreviewMove === null) this.previewTargetTop = null;
      return;
    }
    const resizeMove: ResizePreviewMove | null = epoch === undefined
      ? null
      : { epoch, top, root: this.documentRoot, phase: "queued" };
    this.resizePreviewMove = resizeMove;
    delete this.options.preview.dataset["syncScrollOwner"];
    const repeatsAdvancedTop = epoch === undefined && top === this.advancedPreviewTop &&
      top === this.previewTargetTop;
    this.advancedPreviewTop = null;
    this.previewTargetTop = top;
    this.previewTargetEpoch = epoch;
    window.recordResizeTrace?.("preview-scroll-accepted", { epoch, trusted: event.isTrusted });
    const frame = { epoch };
    this.previewFrame = frame;
    this.requestFrame(() => {
      if (resizeMove?.phase === "closing") {
        this.replayResizePreview(resizeMove);
        return;
      }
      if (this.previewFrame !== frame) return;
      // Use current geometry without moving this scroll ahead of queued editor work.
      this.pendingRefresh?.();
      if (this.previewFrame !== frame) return;
      this.previewFrame = null;
      window.recordResizeTrace?.("preview-sync-frame", { epoch: this.options.getResizeEpoch?.() });
      this.refreshRevealedPreview();
      this.applyPreviewTarget(false, repeatsAdvancedTop);
    });
  };

  private readonly onContentVisibilityChange = (event: Event): void => {
    if (event.target === this.options.preview) {
      this.markPagesWithin(event.target, this.pendingPages);
      this.scheduleAnchorRefresh();
    } else {
      const includesDeferredPage = this.markPagesWithin(event.target, this.backgroundPages);
      if (includesDeferredPage && (event as ContentVisibilityAutoStateChangeEvent).skipped !== true) {
        this.scheduleAnchorRefresh();
      } else {
        this.scheduleDelayedRefresh(true, 50);
      }
    }
  };

  private applyPreviewTarget(skipUnchanged: boolean, repeatsAdvancedTop = false): void {
    this.measureSyncScrollMethod(3, () => this.applyPreviewTargetMeasured(skipUnchanged, repeatsAdvancedTop));
  }

  private applyPreviewTargetMeasured(skipUnchanged: boolean, repeatsAdvancedTop: boolean): void {
    if (this.disposed || !this.enabled || this.previewTargetTop === null || !this.hasAnchors()) return;
    const epoch = this.options.getResizeEpoch?.();
    if (!this.isActive() || !this.previewCanDriveEditor || epoch !== this.previewTargetEpoch ||
      (skipUnchanged && epoch !== undefined)) {
      this.previewTargetTop = null;
      return;
    }
    const canCheckVisible = epoch === undefined &&
      (this.backgroundPages.size > 0 || this.deferredPages.size > 0);
    const candidateTop = canCheckVisible && !skipUnchanged
      ? this.visiblePreviewTarget(this.previewTargetTop)
      : this.previewTargetTop;
    const section = canCheckVisible ? this.deferredSectionTarget(candidateTop) : undefined;
    const shift = section?.shift ?? 0;
    const checkVisible = canCheckVisible &&
      (section?.inside === true || this.needsVisiblePage(candidateTop - shift));
    if ((checkVisible || shift !== 0) && candidateTop !== this.previewTargetTop) {
      this.advancedPreviewTop = candidateTop;
      this.previewTargetTop = candidateTop;
    }
    const line = this.lineForPreviewTop(this.previewTargetTop, checkVisible, epoch !== undefined, shift);
    const move = this.resizePreviewMove;
    if (line === null && move !== null && move.epoch === epoch &&
      move.top === this.options.preview.scrollTop) {
      move.phase = "unresolved";
    } else {
      this.resizePreviewMove = null;
    }
    if (line === undefined || line === null) return;
    if ((skipUnchanged || repeatsAdvancedTop) && line === this.lastPreviewLine) return;
    this.lastPreviewLine = line;
    this.editorTargetLine = line;
    const editor = this.options.editorScroll;
    const previousTop = editor.scrollTop;
    const pendingEditorFrame = this.pendingEditorFrame;
    this.invalidateEditorAnchor();
    this.measureSyncScrollMethod(4, () => this.options.scrollEditorToLine(line));
    window.recordScrollPositionTrace?.("preview-to-editor-write", {
      epoch, line, editorTop: previousTop, previewTop: this.previewTargetTop,
      target: editor.scrollTop,
    });
    // CodeMirror can land on a different source line while wrapping settles.
    if (editor.scrollTop !== previousTop) {
      this.editorWriteTop = editor.scrollTop;
      this.readEditorAnchorTop = this.options.captureEditorAnchor?.() ?? null;
      // A queued editor read would now see the position written by the preview.
      if (this.pendingEditorFrame === pendingEditorFrame) this.pendingEditorFrame = null;
    }
  }

  private visiblePreviewTarget(queuedTop: number): number {
    const preview = this.options.preview;
    const liveTop = preview.scrollTop;
    const offset = queuedTop - liveTop;
    if (offset === 0 || (offset > 0 && offset < preview.clientHeight)) return queuedTop;
    // The queued point has left the viewport; use the latest visible position.
    return liveTop;
  }

  private refreshRevealedPreview(): void {
    if (!this.previewGeometryNeedsRefresh || !this.isActive()) return;
    this.pendingRefresh = null;
    this.refreshAnchors();
  }

  private refreshAndReapply(): void {
    this.measureSyncScrollMethod(0, () => this.refreshAndReapplyMeasured());
  }

  private refreshAndReapplyMeasured(): void {
    if (this.disposed || !this.isActive()) return;
    this.refreshAnchors();
    const phase = this.resizePreviewMove?.phase;
    if (this.previewFrame === null && phase !== "unresolved" && phase !== "closing") this.applyPreviewTarget(true);
  }

  private hasAnchors(): boolean {
    return this.pageGeometry.some((geometry) => geometry.anchors.length > 0) ||
      this.anchors.length > 0;
  }

  private anchorsForLine(
    line: number, prepareTarget: boolean, trace: R3PreparationTrace | undefined, clearMs: number,
  ): readonly SyncAnchor[] {
    const started = trace === undefined ? 0 : performance.now();
    if (this.pageGeometry.length === 0) {
      trace?.([2, line, 0, clearMs, performance.now() - started, 0]);
      return this.anchors;
    }
    let low = 0;
    let high = this.pageGeometry.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const geometry = this.pageGeometry[middle] as PageGeometry;
      if (geometry.sourceLine <= line) low = middle + 1;
      else high = middle - 1;
    }
    const index = Math.max(0, high);
    const geometry = this.pageGeometry[index];
    const unmeasured = geometry !== undefined && this.unmeasuredPages.has(geometry.page);
    const prepared = prepareTarget && geometry !== undefined &&
      (unmeasured ||
        geometry.page.parentElement?.classList.contains("preview-section") === true &&
        geometry.page.firstElementChild?.checkVisibility?.({ contentVisibilityAuto: true }) === false);
    if (prepared) this.preparePage(geometry, index);
    const preparedAt = trace === undefined ? 0 : performance.now();
    const anchors = this.nearbyPageAnchors(index, { sourceLine: line }, true, prepared) ?? [];
    trace?.([2, line, prepared ? (unmeasured ? 1 : 2) : 0, clearMs,
      preparedAt - started, performance.now() - preparedAt]);
    return anchors;
  }

  private preparePage(geometry: PageGeometry, index: number): void {
    const page = geometry.page;
    const pages = [page];
    const section = page.parentElement;
    const sectioned = section !== null && section.classList.contains("preview-section");
    const viewportHeight = this.options.preview.clientHeight;
    const withinApproach = geometry.top - viewportHeight - Math.min(geometry.height, viewportHeight);
    for (let previous = index - 1; sectioned && previous >= 0; previous -= 1) {
      const entry = this.pageGeometry[previous];
      if (entry === undefined || entry.page.parentElement !== section ||
        entry.top + entry.height <= withinApproach) break;
      if (entry.page.firstElementChild?.checkVisibility?.({ contentVisibilityAuto: true }) === false) {
        pages.push(entry.page);
      }
    }
    const ancestors: HTMLElement[] = [];
    if (sectioned) {
      ancestors.push(section);
      const chapter = section.parentElement;
      if (chapter?.classList.contains("preview-chapter")) ancestors.push(chapter);
    }
    this.preparedPageStyles.open(pages, ancestors);
  }

  private lineForPreviewTop(
    top: number,
    checkVisible: boolean,
    duringResize: boolean,
    shift: number,
  ): number | null | undefined {
    const cachedTop = top - shift;
    const index = this.pageIndexForTop(cachedTop);
    const visible = checkVisible ? this.visibleAnchorsAt(top, index) : undefined;
    if (visible !== undefined) {
      return visible.length > 0 ? sourceLineForPreviewTop(visible, top) : undefined;
    }
    const anchors = this.pageGeometry.length > 0
      ? this.nearbyPageAnchors(index, { cachedTop, shift, duringResize }, checkVisible || duringResize)
      : this.anchors;
    if (anchors === null) return null;
    return anchors.length > 0 ? sourceLineForPreviewTop(anchors, cachedTop) : undefined;
  }

  private needsVisiblePage(top: number): boolean {
    if (this.backgroundPages.size > 0) return true;
    const selected = this.pageIndexForTop(top);
    return this.pageGeometry.slice(Math.max(0, selected - 1), selected + 2)
      .some(({ page }) => this.deferredPages.has(page) &&
        !page.parentElement?.classList.contains("preview-section"));
  }

  private deferredSectionTarget(top: number): { inside: boolean; shift: number } | undefined {
    if (this.deferredSections.size === 0) return undefined;
    const preview = this.options.preview;
    let origin: number | undefined;
    let shift = 0;
    for (const [section, cached] of this.deferredSections) {
      const box = section.checkVisibility?.({ contentVisibilityAuto: true }) === false
        ? undefined
        : section.getBoundingClientRect();
      let end: number;
      if (box === undefined || box.height <= 0) {
        end = cached.liveHeight === undefined
          ? cached.end + shift
          : cached.top + shift + cached.liveHeight;
        if (top < end) break;
      } else {
        origin ??= preview.scrollTop - preview.getBoundingClientRect().top;
        if (top < box.top + origin) break;
        end = box.bottom + origin;
        cached.liveHeight = box.height;
        if (top < end) return { inside: true, shift };
      }
      // A refresh may already have carried this section's height into the next page.
      shift = end - cached.end;
    }
    return { inside: false, shift };
  }

  private pageIndexForTop(top: number): number {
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

  private visibleAnchorsAt(top: number, cachedIndex: number): readonly SyncAnchor[] | undefined {
    const preview = this.options.preview;
    const document = preview.ownerDocument;
    if (typeof document.elementFromPoint !== "function") return undefined;
    const scrollTop = preview.scrollTop;
    const offset = top - scrollTop;
    const viewport = preview.getBoundingClientRect();
    if (offset < 0 || offset >= viewport.height) return undefined;
    const hit = document.elementFromPoint(viewport.left + viewport.width / 2, viewport.top + offset);
    const page = hit?.closest<HTMLElement>(".preview-page") ?? null;
    if (page === null || !this.pageSet.has(page) ||
      page.checkVisibility?.({ contentVisibilityAuto: true }) === false) return undefined;

    const bounds = page.getBoundingClientRect();
    const pageTop = bounds.top - viewport.top + scrollTop;
    if (top < pageTop || top >= pageTop + bounds.height) return undefined;
    const index = this.pages.indexOf(page);
    const cached = this.pageGeometry[index];
    if (!this.deferredPages.has(page) && cached?.page === page && cached.top === pageTop &&
      cached.height === bounds.height &&
      this.measuredPages.get(page)?.pageWidth === bounds.width) {
      return index === cachedIndex
        ? undefined
        : this.withNextPageAnchor(cached.anchors, index, top, scrollTop - viewport.top);
    }

    const visible = this.visiblePageGeometry;
    if (visible?.geometry.page === page && visible.geometry.top === pageTop &&
      visible.geometry.height === bounds.height && visible.width === bounds.width) {
      return this.withNextPageAnchor(visible.geometry.anchors, index, top, scrollTop - viewport.top);
    }
    // Keep the ordered cache intact until the scheduled geometry refresh.
    const geometry = this.measurePage(page, viewport.top, scrollTop, { bounds });
    if (geometry.anchors.length === 0) return undefined;
    this.visiblePageGeometry = { geometry, width: bounds.width };
    return this.withNextPageAnchor(geometry.anchors, index, top, scrollTop - viewport.top);
  }

  private withNextPageAnchor(
    anchors: readonly SyncAnchor[],
    index: number,
    top: number,
    viewportOffset: number,
  ): readonly SyncAnchor[] {
    const last = anchors.at(-1);
    if (last === undefined || top <= last.blockTop) return anchors;
    const nextPage = this.pages[index + 1];
    if (nextPage !== undefined && this.unmeasuredPages.has(nextPage)) {
      const boundary = this.unmeasuredPageBoundary(nextPage, viewportOffset);
      return boundary !== undefined && boundary.blockTop > last.blockTop
        ? [...anchors, boundary]
        : anchors;
    }
    if (nextPage?.checkVisibility?.({ contentVisibilityAuto: true }) === false) return anchors;
    const first = nextPage?.querySelector<HTMLElement>(".preview-block");
    if (first === undefined || first === null ||
      first.checkVisibility?.({ contentVisibilityAuto: true }) === false) return anchors;
    const bounds = first.getBoundingClientRect();
    const blockTop = bounds.top + viewportOffset;
    if (bounds.height <= 0 || blockTop <= last.blockTop) return anchors;
    return [...anchors, {
      sourceLine: this.options.blockLine(first) + 1,
      blockTop,
      blockHeight: bounds.height,
    }];
  }

  private unmeasuredPageBoundary(page: HTMLElement, origin: number): SyncAnchor | undefined {
    const blocks = page.querySelectorAll<HTMLElement>(".preview-block");
    for (const block of blocks) {
      const bounds = block.getBoundingClientRect();
      if (bounds.height > 0) {
        return {
          sourceLine: this.options.blockLine(block) + 1,
          blockTop: bounds.top + origin,
          blockHeight: bounds.height,
        };
      }
    }
    const first = blocks.item(0);
    if (first === null) return undefined;
    const bounds = page.getBoundingClientRect();
    return bounds.height > 0 ? {
      sourceLine: this.options.blockLine(first) + 1,
      blockTop: bounds.top + origin,
      blockHeight: bounds.height,
      synthetic: true,
    } : undefined;
  }

  private nearbyPageAnchors(
    index: number,
    position: { sourceLine: number } | { cachedTop: number; shift: number; duringResize: boolean },
    readDeferred = true,
    prepared = false,
  ): readonly SyncAnchor[] | null {
    const anchors: SyncAnchor[] = [];
    for (let offset = 0; offset < 2; offset += 1) {
      const geometry = this.pageGeometry[index + offset];
      if (geometry === undefined) continue;
      const page = geometry.page;
      if (offset === 1 && this.unmeasuredPages.has(page)) {
        if ("duringResize" in position && position.duringResize) {
          const last = anchors.at(-1);
          // A provisional page edge cannot stand in for an unknown block anchor during resize.
          if (last === undefined || position.cachedTop > last.blockTop) return null;
          continue;
        }
        this.appendUnmeasuredBoundary(anchors, page, position);
      } else if (offset === 0 && prepared || readDeferred && this.deferredPages.has(page) &&
        ("sourceLine" in position || page.checkVisibility?.({ contentVisibilityAuto: true }) === true)) {
        // Read just the target and interpolation neighbour before the first write.
        const preview = this.options.preview;
        const measured = this.measurePage(page, preview.getBoundingClientRect().top, preview.scrollTop);
        this.previewMaxTop = Math.max(0, preview.scrollHeight - preview.clientHeight);
        anchors.push(...measured.anchors);
      } else {
        anchors.push(...geometry.anchors);
      }
    }
    return anchors;
  }

  private appendUnmeasuredBoundary(
    anchors: SyncAnchor[],
    page: HTMLElement,
    position: { sourceLine: number } | { cachedTop: number; shift: number },
  ): void {
    const last = anchors.at(-1);
    const editorTarget = "sourceLine" in position;
    if (last !== undefined &&
      (editorTarget ? position.sourceLine <= last.sourceLine : position.cachedTop <= last.blockTop)) return;
    const preview = this.options.preview;
    const origin = preview.scrollTop - preview.getBoundingClientRect().top - (editorTarget ? 0 : position.shift);
    const boundary = this.unmeasuredPageBoundary(page, origin);
    if (boundary !== undefined && (last === undefined || boundary.blockTop > last.blockTop)) {
      anchors.push(boundary);
    }
    if (editorTarget) this.previewMaxTop = Math.max(0, preview.scrollHeight - preview.clientHeight);
  }

  private measurePage(
    page: HTMLElement,
    previewTop: number,
    scrollTop: number,
    geometry: { bounds?: DOMRect; skipBlocks?: boolean } = {},
  ): PageGeometry {
    const { bounds = page.getBoundingClientRect(), skipBlocks = false } = geometry;
    const blockAnchors = skipBlocks ? [] : this.blockAnchors(page, previewTop, scrollTop);
    const blocks = page.querySelectorAll<HTMLElement>(".preview-block");
    const first = blocks.item(0);
    const last = blocks.item(blocks.length - 1);
    const sourceLine = first === null
      ? Number.MAX_SAFE_INTEGER
      : this.options.blockLine(first) + 1;
    const top = bounds.top - previewTop + scrollTop;
    const fallback: SyncAnchor[] = bounds.height > 0 && first !== null
      ? [{ sourceLine, blockTop: top, blockHeight: bounds.height, synthetic: true }]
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
    const terminal: SyncAnchor = { sourceLine: lastLine + lineStep, blockTop: bottom, blockHeight: 0, synthetic: true };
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

  // eslint-disable-next-line max-lines-per-function -- Carry section offsets and deferred page shifts in one ordered pass.
  private refreshPageGeometry(
    previewTop: number,
    scrollTop: number,
  ): void {
    this.measureSyncScrollMethod(1, () => this.refreshPageGeometryMeasured(previewTop, scrollTop));
  }

  private refreshPageGeometryMeasured(
    previewTop: number,
    scrollTop: number,
  ): void {
    const previous = new Map(this.pageGeometry.map((geometry) => [geometry.page, geometry]));
    const next: PageGeometry[] = [];
    const width = this.options.preview.clientWidth;
    let shift = 0;
    let foregroundSection: HTMLElement | null = null;
    let lastDeferredParent: HTMLElement | null = null;
    const parents: (HTMLElement | null)[] = [];
    const starts: number[] = [];
    const deferredParents = new Set<HTMLElement>();
    let previousParent: HTMLElement | null | undefined;
    for (const page of this.pages) {
      const parent = page.parentElement;
      const cached = previous.get(page);
      const foreground = this.pendingPages.has(page) || cached === undefined;
      const background = this.backgroundPages.has(page);
      const pageVisible = !foreground && background
        ? page.checkVisibility?.({ contentVisibilityAuto: true }) : undefined;
      if (pageVisible === false && cached !== undefined) {
        this.deferredPages.add(page);
        next.push(this.shiftPage(cached, shift));
        shift = this.shiftAfterSkippedSection(cached, previewTop, scrollTop, shift);
      } else if (foreground || background) {
        const skipped = pageVisible === true ? this.skippedPageBox(page, width) : undefined;
        if (skipped !== undefined && cached !== undefined) {
          const { box, source } = skipped;
          const top = box.top - previewTop + scrollTop;
          const measured = this.rebaseSkippedPage(cached, source, top, box.height);
          shift = measured.top - cached.top + measured.height - cached.height -
            this.consumeMeasuredSectionEnd(page, lastDeferredParent);
          next.push(measured);
        } else {
          const bounds = page.getBoundingClientRect();
          const first = (cached === undefined || pageVisible === true) && !this.measuredPages.has(page)
            ? page.querySelector<HTMLElement>(".preview-block")
            : null;
          const unmeasured = first?.checkVisibility?.({ contentVisibilityAuto: true }) === false;
          const measured = this.measurePage(page, previewTop, scrollTop, { bounds, skipBlocks: unmeasured });
          if (!unmeasured) this.measuredPages.set(page, { width, pageWidth: bounds.width, geometry: measured });
          if (foreground) foregroundSection = parent;
          if (cached !== undefined) {
            const delta = measured.height - cached.height;
            const measuredEnd = this.deferredPages.has(page) || this.sectionEndOffsets.has(page);
            shift = measuredEnd
              ? measured.top - cached.top + delta - this.consumeMeasuredSectionEnd(page, lastDeferredParent)
              : shift + delta;
          }
          if (unmeasured) {
            this.unmeasuredPages.add(page);
            this.deferredPages.add(page);
          } else {
            this.unmeasuredPages.delete(page);
            this.deferredPages.delete(page);
          }
          next.push(measured);
        }
      } else {
        next.push(this.shiftPage(cached, shift));
        if (foregroundSection === parent && this.sectionEndOffsets.has(page)) {
          // A foreground measurement may already include part of the section's carried shift.
          shift = this.shiftAfterSkippedSection(cached, previewTop, scrollTop, shift);
        }
      }
      if (this.deferredPages.has(page)) {
        lastDeferredParent = parent;
        if (parent !== null) deferredParents.add(parent);
      }
      if (parent !== previousParent) {
        previousParent = parent;
        parents.push(parent);
        starts.push(next.length - 1);
      }
    }
    this.pendingPages.clear();
    this.backgroundPages.clear();
    this.updateDeferredSections(next, parents, starts, deferredParents);
    this.pageGeometry = next;
  }

  private updateDeferredSections(
    geometry: readonly PageGeometry[],
    parents: readonly (HTMLElement | null)[],
    starts: readonly number[],
    deferredParents: ReadonlySet<HTMLElement>,
  ): void {
    this.measureSyncScrollMethod(2, () =>
      this.updateDeferredSectionsMeasured(geometry, parents, starts, deferredParents));
  }

  private updateDeferredSectionsMeasured(
    geometry: readonly PageGeometry[],
    parents: readonly (HTMLElement | null)[],
    starts: readonly number[],
    deferredParents: ReadonlySet<HTMLElement>,
  ): void {
    const next = new Map<HTMLElement, DeferredSectionGeometry>();
    if (deferredParents.size > 0) {
      for (const [index, section] of parents.entries()) {
        if (section == null || !deferredParents.has(section)) continue;
        const entry = geometry[starts[index] ?? 0];
        const end = starts[index + 1] ?? geometry.length;
        const last = geometry[end - 1];
        if (entry === undefined || last === undefined) continue;
        const cached = next.get(section);
        if (cached !== undefined) {
          cached.end = geometry[end]?.top ?? last.top + last.height;
        } else if (section.classList.contains("preview-section")) {
          next.set(section, {
            top: entry.top,
            end: geometry[end]?.top ?? last.top + last.height,
            liveHeight: this.deferredSections.get(section)?.liveHeight,
          });
        }
      }
    }
    this.deferredSections = next;
  }

  private measureSyncScrollMethod<T>(kind: SyncScrollDiagnosticKind, work: () => T): T {
    recordSyncScrollDiagnostic(kind, 0);
    try {
      return work();
    } finally {
      recordSyncScrollDiagnostic(kind, 1);
    }
  }

  private shiftAfterSkippedSection(
    cached: PageGeometry,
    previewTop: number,
    scrollTop: number,
    shift: number,
  ): number {
    const section = cached.page.parentElement;
    if (section?.lastElementChild !== cached.page || !section.classList.contains("preview-section") ||
      section.checkVisibility?.({ contentVisibilityAuto: true }) !== true) return shift;
    const box = section.getBoundingClientRect();
    if (box.height <= 0) return shift;
    this.invalidateLiveSectionHeight(section);
    // Sections have no trailing inset. Carry their outer bottom past the deferred pages.
    const offset = box.bottom - previewTop + scrollTop - cached.top - cached.height;
    const previous = this.sectionEndOffsets.get(cached.page) ?? 0;
    this.sectionEndOffsets.set(cached.page, offset - shift);
    return offset - previous;
  }

  private consumeMeasuredSectionEnd(page: HTMLElement, lastDeferredParent: HTMLElement | null): number {
    const carried = this.sectionEndOffsets.get(page) ?? 0;
    this.sectionEndOffsets.delete(page);
    const section = page.parentElement;
    if (section?.lastElementChild !== page || !section.classList.contains("preview-section")) return carried;
    this.invalidateLiveSectionHeight(section);
    // The measured end replaces the carried offset, but earlier pages may still be deferred.
    if (section === lastDeferredParent) this.sectionEndOffsets.set(page, 0);
    return carried;
  }

  private invalidateLiveSectionHeight(section: HTMLElement): void {
    const deferred = this.deferredSections.get(section);
    if (deferred !== undefined) deferred.liveHeight = undefined;
  }

  private shiftPage(cached: PageGeometry, shift: number): PageGeometry {
    return shift === 0 ? cached : {
      ...cached,
      top: cached.top + shift,
      anchors: cached.anchors.map((anchor) => ({ ...anchor, blockTop: anchor.blockTop + shift })),
    };
  }

  private skippedPageBox(
    page: HTMLElement,
    width: number,
  ): { box: DOMRect; source: PageGeometry } | undefined {
    const measured = this.measuredPages.get(page);
    if (measured?.width !== width) return undefined;
    // Reading a page box under a skipped ancestor can force layout inside that ancestor.
    const visibility = { contentVisibilityAuto: true };
    if (page.querySelector<HTMLElement>(".preview-block")?.checkVisibility?.(visibility) !== false) {
      return undefined;
    }
    return { box: page.getBoundingClientRect(), source: measured.geometry };
  }

  private rebaseSkippedPage(
    cached: PageGeometry,
    source: PageGeometry,
    top: number,
    height: number,
  ): PageGeometry {
    if (top === cached.top && height === cached.height) return cached;
    const bottom = top + height;
    // Preserve measured offsets when a temporary box clips their projected anchors.
    const anchors = source.anchors.map((anchor) => {
      const blockTop = Math.min(bottom, anchor.blockTop + top - source.top);
      return { ...anchor, blockTop, blockHeight: Math.min(anchor.blockHeight, bottom - blockTop) };
    });
    return { ...cached, top, height, anchors };
  }

  private onPreviewMutation(records: readonly MutationRecord[]): void {
    const nextRoot = this.options.preview.firstElementChild;
    if (nextRoot !== this.documentRoot) {
      this.preparedPageStyles.clear();
      this.documentRoot = nextRoot;
      this.cancelResizePreviewMove();
      this.invalidateEditorAnchor();
      delete this.options.preview.dataset["syncScrollOwner"];
      this.anchors = [];
      this.pages = [];
      this.pageGeometry = [];
      this.pageSet.clear();
      this.pendingPages.clear();
      this.backgroundPages.clear();
      this.deferredPages.clear();
      this.unmeasuredPages.clear();
      this.deferredSections.clear();
      this.previewTargetTop = null;
      this.lastPreviewLine = null;
      this.editorTargetLine = null;
      this.previewWriteTop = null;
      this.blockedResizeTop.editor = undefined;
      this.blockedResizeTop.preview = undefined;
      this.closingPreviewTop = undefined;
    }
    if (records.some((record) => record.removedNodes.length > 0)) {
      this.pages = this.pages.filter((page) => {
        const keep = page.isConnected && this.documentRoot?.contains(page) === true;
        if (!keep) {
          this.pageSet.delete(page);
          this.deferredPages.delete(page);
          this.unmeasuredPages.delete(page);
        }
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

  private cancelAnchorRefresh(): void {
    this.pendingRefresh = null;
    if (this.anchorTimer !== null) {
      clearTimeout(this.anchorTimer);
      this.anchorTimer = null;
    }
  }

  private scheduleAnchorRefresh(): void {
    if (this.disposed || this.options.previewVisibility?.isHidden() || this.pendingRefresh !== null) return;
    const refresh = (): void => {
      if (this.pendingRefresh !== refresh) return;
      this.pendingRefresh = null;
      this.refreshAndReapply();
    };
    this.pendingRefresh = refresh;
    this.requestFrame(refresh);
  }

  private markPagesWithin(target: EventTarget | null, pages: Set<HTMLElement>): boolean {
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLElement && target.classList.contains("preview-page")) {
      pages.add(target);
      return this.deferredPages.has(target);
    }
    let includesDeferredPage = false;
    for (const page of target.querySelectorAll<HTMLElement>(".preview-page")) {
      pages.add(page);
      includesDeferredPage ||= this.deferredPages.has(page);
    }
    return includesDeferredPage;
  }

  private markMutationPage(target: Node): void {
    if (!(target instanceof Element)) return;
    const page = target instanceof HTMLElement && target.classList.contains("preview-page")
      ? target
      : target.closest<HTMLElement>(".preview-page");
    if (page !== null) {
      this.unmeasuredPages.delete(page);
      this.pendingPages.add(page);
    }
  }

  private scheduleDelayedRefresh(restart = false, delay = 100): void {
    if (this.disposed || this.options.previewVisibility?.isHidden()) return;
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
