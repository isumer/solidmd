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
    const revealEditor = previousMode === "preview" && mode !== "preview";
    const restoreAfterMeasure = (): void => {
      if (generation !== this.restoreGeneration || !this.editorStateMatches(editorState)) return;
      this.options.afterEditorMeasure?.(() => {
        if (generation === this.restoreGeneration) this.restoreEditorScroll(editorState);
      });
    };
    if (mode === "split") this.refreshPaneWidths();
    if (revealEditor) this.stopEditorWidthWatch = this.options.watchEditorWidth?.(restoreAfterMeasure);
    requestAnimationFrame(() => {
      if (generation !== this.restoreGeneration) return;
      this.restoreScroll(editorState);
      requestAnimationFrame(() => {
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

  private readonly resize = (): void => {
    if (this.resizeTimer === null) {
      this.cancelResizeCleanup();
      this.resizeEpoch += 1;
      this.options.workspace.dataset["resizeEpoch"] = String(this.resizeEpoch);
      window.recordResizeTrace?.("epoch-start");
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
    if (this.mode === "split") this.refreshPaneWidths();
    const epoch = this.resizeEpoch;
    const clear = (): void => {
      if (epoch !== this.resizeEpoch) return;
      this.cancelResizeCleanup();
      window.recordResizeTrace?.("epoch-clear");
      delete this.options.workspace.dataset["resizeEpoch"];
    };
    // Layout can deliver editor scroll events after the first frame.
    // Keep input gating through the existing bounded settle window.
    this.resizeCleanupTimer = window.setTimeout(clear, RESIZE_SCROLL_SETTLE_MS);
  };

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
    this.restoreGeneration += 1;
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
      this.options.editorScroll.scrollTop = this.editorScrollTop;
    }
  }

  private capturePreviewAnchor(): PreviewAnchor | null {
    const preview = this.options.preview;
    if (preview === undefined) return null;
    const block = visiblePreviewBlock(preview);
    if (block === null) return null;
    const blockTop = block.getBoundingClientRect().top;
    const viewport = preview.getBoundingClientRect();
    const offset = blockTop - viewport.top;
    window.recordResizeTrace?.("anchor-capture", {
      block: (block as HTMLElement).dataset["blockId"], anchorOffset: offset, blockTop,
      viewportTop: viewport.top, width: viewport.width, previewTop: preview.scrollTop,
    });
    return { block, offset, preview };
  }

  private restorePreviewAnchor(anchor: PreviewAnchor | null): void {
    if (anchor === null || !anchor.block.isConnected) return;
    const blockTop = anchor.block.getBoundingClientRect().top;
    const previewTop = anchor.preview.getBoundingClientRect().top;
    const before = anchor.preview.scrollTop;
    const target = before + (blockTop - previewTop - anchor.offset);
    window.recordResizeTrace?.("restore-write", {
      block: (anchor.block as HTMLElement).dataset["blockId"], target,
    });
    window.recordResizeTrace?.("anchor-at-restore", {
      block: (anchor.block as HTMLElement).dataset["blockId"], target,
      previewTop: before, blockTop, viewportTop: previewTop, anchorOffset: anchor.offset,
    });
    anchor.preview.scrollTop = target;
  }

  private refreshPaneWidths(): void {
    if (this.disposed) return;
    const editor = this.options.divider.previousElementSibling;
    const preview = this.options.preview;
    if (!(editor instanceof HTMLElement) || preview === undefined) return;
    const anchor = this.capturePreviewAnchor();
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
    this.restorePreviewAnchor(anchor);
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
