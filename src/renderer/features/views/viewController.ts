import { visiblePreviewBlock } from "../../core/visiblePreviewBlock";
import type {} from "../../core/resizeTrace";
import type { FeatureContext } from "../../editor/featureWiring";

type EditorState = FeatureContext["editor"]["state"];

export type ViewMode = "split" | "editor" | "preview";

const STORAGE_KEY = "view.dividerShare";
const DEFAULT_SHARE = 0.5;
const MIN_SHARE = 0.2;
const MAX_SHARE = 0.8;
const SIDEBAR_WIDTH = 220;
const RESIZE_SETTLE_MS = 500;
const RESIZE_SCROLL_SETTLE_MS = 100;

export interface ViewControllerOptions {
  readonly afterEditorMeasure?: (callback: () => void) => void;
  readonly divider: HTMLElement;
  readonly editorScroll?: HTMLElement;
  readonly saveEditorScrollBeforeHide?: (scrollTop: number) => void;
  readonly enterFullScreen?: () => Promise<void>;
  readonly focusEditor?: () => void;
  readonly getEditorState?: () => EditorState;
  readonly isEditorFocused?: () => boolean;
  readonly leaveFullScreen?: () => Promise<void>;
  readonly onFullScreenChange?: (listener: (fullScreen: boolean) => void) => () => void;
  readonly preview?: HTMLElement;
  readonly skipInitialMeasurement?: boolean;
  readonly watchEditorWidth?: (changed: () => void) => () => void;
  readonly workspace: HTMLElement;
}

interface PreviewAnchor {
  readonly block: Element;
  readonly offset: number;
  readonly preview: HTMLElement;
  readonly width: number;
}

interface ResizeAnchor {
  readonly anchor: PreviewAnchor;
  readonly root: Element | null;
  readonly scrollTop: number;
}

function savedShare(): number {
  const value = Number(localStorage.getItem(STORAGE_KEY));
  return Number.isFinite(value) && value >= MIN_SHARE && value <= MAX_SHARE
    ? value
    : DEFAULT_SHARE;
}

function percentage(share: number): string {
  return `${String(Math.round(share * 1_000) / 10)}%`;
}

function leaveBrowserFullScreen(): Promise<void> {
  if (document.fullscreenElement === null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      document.removeEventListener("fullscreenchange", changed);
      document.removeEventListener("fullscreenerror", failed);
    };
    const changed = (): void => {
      if (document.fullscreenElement !== null) return;
      cleanup();
      resolve();
    };
    const failed = (): void => {
      cleanup();
      reject(new Error("Full-screen exit failed"));
    };
    document.addEventListener("fullscreenchange", changed);
    document.addEventListener("fullscreenerror", failed);
    if (document.fullscreenElement === null) {
      changed();
    } else {
      void document.exitFullscreen().then(changed, failed);
    }
  });
}

export function traceWheelRestore(code: number, ...values: number[]): void {
  (globalThis as { __r201Hook?: (code: number, ...values: number[]) => void })
    .__r201Hook?.(code, ...values);
}

export class ViewController {
  private share = savedShare();
  private dragging = false;
  private mode: ViewMode = "split";
  private editorScrollTop = 0;
  private editorModeStart: { state: EditorState | undefined } | null = null;
  private previewScrollTop = 0;
  private restoreEditorFocus = false;
  private restoreGeneration = 0;
  private stopEditorWidthWatch?: () => void;
  private resizeTimer: number | null = null;
  private resizeEpoch = 0;
  private resizeAnchor: ResizeAnchor | null = null;
  private settledAnchor: ResizeAnchor | null = null;
  private protectSettledAnchor = false;
  private settledPreviewWidth: number | null = null;
  private settledPageObserver: ResizeObserver | null = null;
  private scrollendGeneration = 0;
  private resizeCleanupTimer: number | null = null;
  private disposed = false;
  private readonly unsubscribeFullScreen?: () => void;
  private readonly enterFullScreen: () => Promise<void>;
  private readonly leaveFullScreen: () => Promise<void>;

  constructor(private readonly options: ViewControllerOptions) {
    this.enterFullScreen = options.enterFullScreen ?? (() =>
      document.documentElement.requestFullscreen().then(() => undefined));
    this.leaveFullScreen = options.leaveFullScreen ?? leaveBrowserFullScreen;
    this.editorScrollTop = options.editorScroll?.scrollTop ?? 0;
    this.previewScrollTop = options.preview?.scrollTop ?? 0;
    this.applyShare();
    if (options.skipInitialMeasurement === true) {
      options.workspace.dataset["viewMode"] = "split";
      // Freeze pane widths after first paint without geometry reads on startup.
      requestAnimationFrame(() => requestAnimationFrame(() => this.refreshPaneWidths()));
    } else {
      this.setMode("split");
    }
    options.preview?.addEventListener("scrollend", this.rememberPreviewAnchor, { passive: true });
    options.preview?.addEventListener("contentvisibilityautostatechange", this.refreshSettledAnchor, true);
    options.divider.addEventListener("pointerdown", this.startDrag);
    options.divider.addEventListener("dblclick", this.resetDivider);
    window.addEventListener("pointermove", this.drag);
    window.addEventListener("pointerup", this.endDrag);
    window.addEventListener("resize", this.resize);
    window.addEventListener("pagehide", this.dispose, { once: true });
    for (const pane of [options.editorScroll, options.preview]) {
      if (pane === undefined) continue;
      pane.addEventListener("keydown", this.cancelScrollRestore, true);
      pane.addEventListener("wheel", this.cancelScrollRestore, { passive: true });
      pane.addEventListener("pointerdown", this.cancelScrollRestore, { passive: true });
    }
    options.editorScroll?.addEventListener("wheel", this.forgetClampedEditorScroll, { passive: true });
    options.editorScroll?.addEventListener("pointerdown", this.forgetClampedEditorScroll, { passive: true });
    options.editorScroll?.addEventListener("keydown", this.editorNavigation, true);
    if (options.onFullScreenChange !== undefined) {
      // OS full-screen exits (green button, menu, shortcut) must also drop focus mode.
      this.unsubscribeFullScreen = options.onFullScreenChange(this.nativeFullScreenChanged);
    } else {
      // Esc can leave the OS full screen without a keydown reaching the page.
      document.addEventListener("fullscreenchange", this.fullScreenChanged);
    }
  }

  get focusMode(): boolean {
    return document.body.classList.contains("focus-mode");
  }

  setMode(mode: ViewMode): void {
    this.cancelScrollRestore();
    const previousMode = this.mode;
    if (previousMode !== "preview" && mode === "preview") {
      this.restoreEditorFocus = this.options.isEditorFocused?.() === true;
    }
    this.captureScroll();
    if (mode === "preview" && previousMode !== "preview") {
      traceWheelRestore(2, this.editorScrollTop, this.restoreGeneration);
      this.options.saveEditorScrollBeforeHide?.(this.editorScrollTop);
    }
    const editorState = this.options.getEditorState?.();
    if (mode !== previousMode) {
      this.editorModeStart = mode === "editor" ? { state: editorState } : null;
    }
    this.mode = mode;
    this.options.workspace.dataset["viewMode"] = mode;
    this.restoreScroll(editorState);
    if (previousMode === "preview" && mode !== "preview" && this.restoreEditorFocus) {
      this.restoreEditorFocus = false;
      const active = document.activeElement;
      if (active === null || active === document.body) {
        this.options.focusEditor?.();
      }
    }
    const generation = ++this.restoreGeneration;
    traceWheelRestore(7, generation, this.resizeEpoch);
    const revealEditor = previousMode === "preview" && mode !== "preview";
    const restoreAfterMeasure = (): void => {
      traceWheelRestore(3, generation, this.restoreGeneration);
      if (generation !== this.restoreGeneration || !this.editorStateMatches(editorState)) return;
      this.options.afterEditorMeasure?.(() => {
        traceWheelRestore(4, generation, this.restoreGeneration);
        if (generation === this.restoreGeneration) this.restoreEditorScroll(editorState);
      });
    };
    if (mode === "split") this.refreshPaneWidths();
    if (revealEditor) this.stopEditorWidthWatch = this.options.watchEditorWidth?.(restoreAfterMeasure);
    requestAnimationFrame(() => {
      traceWheelRestore(8, generation, this.restoreGeneration);
      if (generation !== this.restoreGeneration) return;
      this.restoreScroll(editorState);
      requestAnimationFrame(() => {
        traceWheelRestore(9, generation, this.restoreGeneration);
        if (generation !== this.restoreGeneration) return;
        this.restoreScroll(editorState);
        if (revealEditor) restoreAfterMeasure();
      });
    });
  }

  async enterFocusMode(): Promise<void> {
    if (this.focusMode) return;
    document.body.classList.add("focus-mode");
    try {
      await this.enterFullScreen();
    } catch (error) {
      document.body.classList.remove("focus-mode");
      throw error;
    }
    if (!this.focusMode) {
      await this.leaveFullScreen();
      return;
    }
    this.refreshPaneWidths();
  }

  async leaveFocusMode(): Promise<void> {
    if (!this.focusMode) return;
    await this.leaveFullScreen();
    document.body.classList.remove("focus-mode");
    this.refreshPaneWidths();
  }

  async toggleFocusMode(): Promise<void> {
    if (this.focusMode) await this.leaveFocusMode();
    else await this.enterFocusMode();
  }

  private readonly startDrag = (event: PointerEvent): void => {
    event.preventDefault();
    this.cancelScrollRestore();
    this.dragging = true;
    // Frozen widths would override the share; the drag must resize the panes.
    delete this.options.workspace.dataset["stablePaneWidths"];
  };

  private readonly drag = (event: PointerEvent): void => {
    if (this.dragging) this.updateShare(event.clientX);
  };

  private readonly endDrag = (): void => {
    if (!this.dragging) return;
    this.dragging = false;
    localStorage.setItem(STORAGE_KEY, String(this.share));
    this.refreshPaneWidths();
  };

  private readonly resetDivider = (): void => {
    this.cancelScrollRestore();
    this.share = DEFAULT_SHARE;
    this.applyShare();
    localStorage.setItem(STORAGE_KEY, String(this.share));
    this.refreshPaneWidths();
  };

  private readonly invalidateSettledAnchor = (): void => {
    this.settledAnchor = null;
    this.protectSettledAnchor = false;
    this.settledPageObserver?.disconnect();
    this.settledPageObserver = null;
  };

  private watchSettledPages(snapshot: ResizeAnchor): void {
    const { anchor } = snapshot;
    const page = anchor.block.closest(".preview-page");
    if (page === null || typeof ResizeObserver === "undefined") return;
    const heights = new Map<Element, number>();
    const observer = new ResizeObserver((entries) => {
      if (this.settledPageObserver !== observer) return;
      for (const entry of entries) {
        const previous = heights.get(entry.target);
        const current = entry.borderBoxSize[0]?.blockSize;
        if (previous !== undefined && current !== undefined && Math.abs(current - previous) > 0.5) {
          if (this.hasProtectedSettledAnchor()) {
            if (this.correctSettlingPreview(snapshot)) return;
            heights.set(entry.target, current);
            continue;
          }
          this.refreshSettledAnchor();
          return;
        }
      }
    });
    this.settledPageObserver = observer;
    // Observe only the settled page and its predecessor. The initial notification
    // must match the geometry from the same sample as the scroll anchor.
    for (const target of [page, page.previousElementSibling]) {
      if (target === null || !target.classList.contains("preview-page")) continue;
      heights.set(target, target.getBoundingClientRect().height);
      observer.observe(target, { box: "border-box" });
    }
  }

  private hasProtectedSettledAnchor(): boolean {
    const snapshot = this.settledAnchor;
    if (!this.protectSettledAnchor || this.resizeCleanupTimer === null || snapshot === null) return false;
    const { anchor, root, scrollTop } = snapshot;
    return anchor.preview.scrollTop === scrollTop && anchor.preview.firstElementChild === root &&
      anchor.preview.contains(anchor.block);
  }

  private readonly refreshSettledAnchor = (): void => {
    const snapshot = this.settledAnchor;
    if (snapshot === null || this.hasProtectedSettledAnchor()) return;
    this.invalidateSettledAnchor();
    if (snapshot.anchor.preview.firstElementChild === snapshot.root) this.rememberPreviewAnchor();
  };

  private readonly rememberPreviewAnchor = (): void => {
    const preview = this.options.preview;
    if (preview === undefined || this.resizeTimer !== null || this.dragging || this.mode !== "split") return;
    if (this.hasProtectedSettledAnchor()) return;
    if (this.protectSettledAnchor) this.invalidateSettledAnchor();
    const root = preview.firstElementChild;
    const generation = ++this.scrollendGeneration;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (this.disposed || generation !== this.scrollendGeneration || this.resizeTimer !== null ||
        this.dragging || this.mode !== "split" || preview.firstElementChild !== root ||
        this.hasProtectedSettledAnchor()) return;
      this.captureSettledAnchor(preview, root);
    }));
  };

  private captureSettledAnchor(preview: HTMLElement, root: Element | null, protectResize = false): void {
    const anchor = this.capturePreviewAnchor("pre-resize-anchor", false);
    this.invalidateSettledAnchor();
    if (anchor === null || anchor.width !== this.settledPreviewWidth) return;
    this.settledAnchor = { anchor, root, scrollTop: preview.scrollTop };
    this.protectSettledAnchor = protectResize;
    this.watchSettledPages(this.settledAnchor);
  }

  private readonly resize = (): void => {
    if (this.resizeTimer === null) {
      this.cancelResizeCleanup();
      this.resizeEpoch += 1;
      traceWheelRestore(10, this.resizeEpoch, this.restoreGeneration);
      this.options.workspace.dataset["resizeEpoch"] = String(this.resizeEpoch);
      this.options.editorScroll?.dispatchEvent(new Event("resizeepochchange"));
      window.recordResizeTrace?.("epoch-start");
      this.scrollendGeneration += 1;
      this.resizeAnchor = this.settledAnchor;
      const snapshot = this.resizeAnchor;
      if (snapshot !== null && this.validResizeAnchor() !== null) {
        const viewport = snapshot.anchor.preview.getBoundingClientRect();
        // A resize event can arrive after the pane already reflowed. Refresh the
        // baseline only while its measured width still matches.
        if (viewport.width === snapshot.anchor.width) {
          const anchor = this.capturePreviewAnchor("resize-start-anchor", false, viewport);
          this.resizeAnchor = anchor === null ? null : { ...snapshot, anchor };
        }
      }
      this.invalidateSettledAnchor();
    } else {
      window.clearTimeout(this.resizeTimer);
    }
    this.resizeTimer = window.setTimeout(this.finishResize, RESIZE_SETTLE_MS);
  };

  private readonly fullScreenChanged = (): void => {
    // The OS can leave full screen by itself; focus mode must follow it.
    if (document.fullscreenElement === null && this.focusMode) {
      document.body.classList.remove("focus-mode");
      this.refreshPaneWidths();
    }
  };

  private readonly nativeFullScreenChanged = (fullScreen: boolean): void => {
    if (!fullScreen && this.focusMode) {
      document.body.classList.remove("focus-mode");
      this.refreshPaneWidths();
    }
  };

  private readonly finishResize = (): void => {
    this.resizeTimer = null;
    window.recordResizeTrace?.("finish-resize");
    const previousWidth = this.settledPreviewWidth;
    let finalCheck: ResizeAnchor | null = null;
    if (this.mode === "split") {
      const earlyAnchor = this.validResizeAnchor();
      const restored = this.refreshPaneWidths(earlyAnchor);
      const preview = this.options.preview;
      // The next resize can start before the input gate clears, even without scrollend.
      if (preview !== undefined && !this.dragging) {
        const widthChanged = previousWidth !== this.settledPreviewWidth;
        const restoredAtSameWidth = !widthChanged && earlyAnchor !== null && restored;
        this.captureSettledAnchor(preview, preview.firstElementChild, widthChanged || restoredAtSameWidth);
        if (restoredAtSameWidth) finalCheck = this.settledAnchor;
      }
    }
    const epoch = this.resizeEpoch;
    const clear = (): void => {
      if (epoch !== this.resizeEpoch) return;
      if (finalCheck !== null && finalCheck === this.settledAnchor && this.hasProtectedSettledAnchor()) {
        // Unobserved pages can still shift the restored block before the gate clears.
        this.correctSettlingPreview(finalCheck);
      }
      this.cancelResizeCleanup();
      traceWheelRestore(11, epoch, this.restoreGeneration);
      window.recordResizeTrace?.("epoch-clear");
      delete this.options.workspace.dataset["resizeEpoch"];
      this.options.editorScroll?.dispatchEvent(new Event("resizeepochchange"));
    };
    // Layout can deliver editor scroll events after the first frame.
    // Keep input gating through the existing bounded settle window.
    this.resizeCleanupTimer = window.setTimeout(clear, RESIZE_SCROLL_SETTLE_MS);
  };

  private correctSettlingPreview(snapshot: ResizeAnchor): boolean {
    const { anchor, root, scrollTop } = snapshot;
    const { preview, block } = anchor;
    if (preview.scrollTop !== scrollTop || preview.firstElementChild !== root || !preview.contains(block)) return false;
    const viewport = preview.getBoundingClientRect();
    if (viewport.width !== anchor.width) return false;
    const bounds = block.getBoundingClientRect();
    if (bounds.height <= 0) return false;
    const offset = Math.max(anchor.offset, Math.min(0, 1 - bounds.height));
    const drift = bounds.top - viewport.top - offset;
    if (Math.abs(drift) < 1) return false;
    const target = scrollTop + drift;
    window.recordResizeTrace?.("resize-settle-write", { block: (block as HTMLElement).dataset["blockId"], target });
    preview.scrollTop = target;
    const moved = preview.scrollTop !== scrollTop;
    this.captureSettledAnchor(preview, root);
    if (moved) preview.dispatchEvent(new Event("resizepreviewsettled"));
    return true;
  }

  private cancelResizeCleanup(): void {
    if (this.resizeCleanupTimer !== null) window.clearTimeout(this.resizeCleanupTimer);
    this.resizeCleanupTimer = null;
  }

  private readonly dispose = (): void => {
    this.disposed = true;
    this.resizeEpoch += 1;
    this.cancelScrollRestore();
    if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
    this.cancelResizeCleanup();
    delete this.options.workspace.dataset["resizeEpoch"];
    this.options.preview?.removeEventListener("scrollend", this.rememberPreviewAnchor);
    this.options.preview?.removeEventListener("contentvisibilityautostatechange", this.refreshSettledAnchor, true);
    this.options.divider.removeEventListener("pointerdown", this.startDrag);
    this.options.divider.removeEventListener("dblclick", this.resetDivider);
    window.removeEventListener("pointermove", this.drag);
    window.removeEventListener("pointerup", this.endDrag);
    window.removeEventListener("resize", this.resize);
    document.removeEventListener("fullscreenchange", this.fullScreenChanged);
    this.unsubscribeFullScreen?.();
    for (const pane of [this.options.editorScroll, this.options.preview]) {
      pane?.removeEventListener("keydown", this.cancelScrollRestore, true);
      pane?.removeEventListener("wheel", this.cancelScrollRestore);
      pane?.removeEventListener("pointerdown", this.cancelScrollRestore);
    }
  };

  private readonly cancelScrollRestore = (): void => {
    this.resizeAnchor = null;
    this.invalidateSettledAnchor();
    this.restoreGeneration += 1;
    traceWheelRestore(6, this.restoreGeneration, this.resizeEpoch);
    this.scrollendGeneration += 1;
    this.stopEditorWidthWatch?.();
    this.stopEditorWidthWatch = undefined;
  };

  private updateShare(clientX: number): void {
    const bounds = this.options.workspace.getBoundingClientRect();
    const paneWidth = bounds.width - SIDEBAR_WIDTH;
    if (paneWidth <= 0) return;
    // The share is a fraction of the pane area, so the divider follows the pointer.
    const share = (clientX - bounds.left - SIDEBAR_WIDTH) / paneWidth;
    this.share = Math.min(MAX_SHARE, Math.max(MIN_SHARE, share));
    this.applyShare();
  }

  editorDocumentActivated(scrollTop: number): void {
    this.forgetClampedEditorScroll();
    this.cancelScrollRestore();
    this.editorScrollTop = scrollTop;
    if (this.mode === "preview") return;
    const state = this.options.getEditorState?.();
    const generation = this.restoreGeneration;
    this.restoreEditorScroll(state);
    requestAnimationFrame(() => {
      if (generation === this.restoreGeneration) this.restoreEditorScroll(state);
    });
  }

  private readonly forgetClampedEditorScroll = (): void => {
    this.editorModeStart = null;
  };

  private readonly editorNavigation = (event: KeyboardEvent): void => {
    if (["Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown"].includes(event.key)) {
      this.forgetClampedEditorScroll();
    }
  };

  private editorStateMatches(expected: EditorState | undefined): boolean {
    const current = this.options.getEditorState?.();
    return current === expected || (current !== undefined && expected !== undefined &&
      current.doc === expected.doc && current.selection.eq(expected.selection));
  }

  private captureScroll(): void {
    const editor = this.options.editorScroll;
    if (this.mode !== "preview" && editor !== undefined) {
      const top = editor.scrollTop;
      const maxTop = editor.scrollHeight - editor.clientHeight;
      // A wider editor can temporarily fit more lines. Keep the requested
      // position when the browser has merely clamped it to the new limit.
      const clamped = this.editorModeStart !== null && editor.clientHeight > 0 &&
        this.editorScrollTop > maxTop + 1 && Math.abs(top - maxTop) <= 1 &&
        this.editorStateMatches(this.editorModeStart.state);
      traceWheelRestore(1, top, maxTop, this.editorScrollTop, Number(clamped));
      if (!clamped) this.editorScrollTop = top;
    }
    if (this.mode !== "editor" && this.options.preview) {
      this.previewScrollTop = this.options.preview.scrollTop;
    }
  }

  private restoreScroll(editorState: EditorState | undefined): void {
    this.restoreEditorScroll(editorState);
    if (this.options.preview) this.options.preview.scrollTop = this.previewScrollTop;
  }

  private restoreEditorScroll(editorState: EditorState | undefined): void {
    if (this.mode !== "preview" && this.options.editorScroll && this.editorStateMatches(editorState)) {
      traceWheelRestore(5, this.restoreGeneration, this.editorScrollTop);
      const write = (globalThis as {
        __r201Write?: (element: Element, source: number, top: number) => void;
      }).__r201Write;
      if (write) write(this.options.editorScroll, 1, this.editorScrollTop);
      else this.options.editorScroll.scrollTop = this.editorScrollTop;
    }
  }

  private capturePreviewAnchor(
    event = "anchor-capture",
    scanFallback = true,
    bounds?: DOMRect,
  ): PreviewAnchor | null {
    const preview = this.options.preview;
    if (preview === undefined) return null;
    const viewport = bounds ?? preview.getBoundingClientRect();
    const block = visiblePreviewBlock(preview, viewport.top, scanFallback);
    if (block === null) return null;
    const blockTop = block.getBoundingClientRect().top;
    const offset = blockTop - viewport.top;
    window.recordResizeTrace?.(event, {
      block: (block as HTMLElement).dataset["blockId"], anchorOffset: offset, blockTop,
      viewportTop: viewport.top, width: viewport.width, previewTop: preview.scrollTop,
    });
    return { block, offset, preview, width: viewport.width };
  }

  private restorePreviewAnchor(anchor: PreviewAnchor | null): boolean {
    if (anchor === null || !anchor.block.isConnected) return false;
    const bounds = anchor.block.getBoundingClientRect();
    const blockTop = bounds.top;
    // Keep at least one CSS pixel visible if reflow shortened this block.
    const offset = bounds.height > 0
      ? Math.max(anchor.offset, Math.min(0, 1 - bounds.height))
      : anchor.offset;
    const previewTop = anchor.preview.getBoundingClientRect().top;
    const before = anchor.preview.scrollTop;
    const target = before + (blockTop - previewTop - offset);
    window.recordResizeTrace?.("restore-write", {
      block: (anchor.block as HTMLElement).dataset["blockId"], target,
    });
    window.recordResizeTrace?.("anchor-at-restore", {
      block: (anchor.block as HTMLElement).dataset["blockId"], target,
      previewTop: before, blockTop, viewportTop: previewTop, anchorOffset: offset,
    });
    anchor.preview.scrollTop = target;
    return target !== before && anchor.preview.scrollTop !== before;
  }

  private validResizeAnchor(): PreviewAnchor | null {
    const pending = this.resizeAnchor;
    if (pending === null) return null;
    const { anchor, root, scrollTop } = pending;
    // Native or programmatic scrolling can change the intended position.
    if (anchor.preview.scrollTop !== scrollTop || anchor.preview.firstElementChild !== root ||
      !anchor.preview.contains(anchor.block)) return null;
    return anchor;
  }

  private refreshPaneWidths(earlyAnchor: PreviewAnchor | null = null): boolean {
    this.resizeAnchor = null;
    this.invalidateSettledAnchor();
    if (this.disposed) return false;
    const editor = this.options.divider.previousElementSibling;
    const preview = this.options.preview;
    if (!(editor instanceof HTMLElement) || preview === undefined) return false;
    const anchor = earlyAnchor ?? this.capturePreviewAnchor();
    const workspaceWidth = this.options.workspace.getBoundingClientRect().width;
    const panesWidth = workspaceWidth - (this.focusMode ? 0 : SIDEBAR_WIDTH);
    const editorWidth = panesWidth > 0
      ? panesWidth * this.share
      : editor.getBoundingClientRect().width;
    const previewWidth = panesWidth > 0
      ? panesWidth - editorWidth
      : preview.getBoundingClientRect().width;
    if (editorWidth > 0 && previewWidth > 0) {
      this.options.workspace.style.setProperty("--editor-resize-width", `${String(editorWidth)}px`);
      this.options.workspace.style.setProperty("--preview-resize-width", `${String(previewWidth)}px`);
      this.options.workspace.dataset["stablePaneWidths"] = "true";
      // Flush the single track change before reading the anchor's new position.
      editor.getBoundingClientRect();
      window.recordResizeTrace?.("width-layout", previewWidth);
    }
    this.settledPreviewWidth = preview.getBoundingClientRect().width;
    return this.restorePreviewAnchor(anchor);
  }

  private applyShare(): void {
    this.options.workspace.style.setProperty("--editor-share", percentage(this.share));
    this.options.workspace.style.setProperty(
      "--editor-width",
      `calc(${percentage(this.share)} - ${String(this.share * SIDEBAR_WIDTH)}px)`,
    );
    if (this.share === DEFAULT_SHARE) {
      delete this.options.workspace.dataset["dividerCustom"];
    } else {
      this.options.workspace.dataset["dividerCustom"] = "true";
    }
  }
}
