export type ViewMode = "split" | "editor" | "preview";

const STORAGE_KEY = "view.dividerShare";
const DEFAULT_SHARE = 0.5;
const MIN_SHARE = 0.2;
const MAX_SHARE = 0.8;
const SIDEBAR_WIDTH = 220;
const RESIZE_SETTLE_MS = 500;
const ANCHOR_EPSILON_PX = 0.5;

export interface ViewControllerOptions {
  readonly divider: HTMLElement;
  readonly editorScroll?: HTMLElement;
  readonly enterFullScreen?: () => Promise<void>;
  readonly focusEditor?: () => void;
  readonly isEditorFocused?: () => boolean;
  readonly leaveFullScreen?: () => Promise<void>;
  readonly onFullScreenChange?: (listener: (fullScreen: boolean) => void) => () => void;
  readonly preview?: HTMLElement;
  readonly skipInitialMeasurement?: boolean;
  readonly workspace: HTMLElement;
}

interface PreviewAnchor {
  readonly block: Element;
  readonly offset: number;
  readonly preview: HTMLElement;
}

interface ResizeAnchorDebug {
  firstResizeAt: number | null;
  anchorSource: "settled" | "capture" | "none";
  anchorBlockId: string | null;
  anchorLine: string | null;
  anchorOffset: number | null;
  scrollRestoreCalls: number;
  rafRestoreCalls: number;
  finishRestoreCalls: number;
  appliedCount: number;
  cancelCount: number;
  firstDelta: number | null;
  lastDelta: number | null;
  guards: {
    reentrant: number;
    noAnchor: number;
    disconnected: number;
    epsilon: number;
  };
}

function emptyResizeDebug(): ResizeAnchorDebug {
  return {
    firstResizeAt: null,
    anchorSource: "none",
    anchorBlockId: null,
    anchorLine: null,
    anchorOffset: null,
    scrollRestoreCalls: 0,
    rafRestoreCalls: 0,
    finishRestoreCalls: 0,
    appliedCount: 0,
    cancelCount: 0,
    firstDelta: null,
    lastDelta: null,
    guards: {
      reentrant: 0,
      noAnchor: 0,
      disconnected: 0,
      epsilon: 0,
    },
  };
}

const resizeDebugGlobal = globalThis as typeof globalThis & {
  __viewResizeDebug?: ResizeAnchorDebug;
};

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

function firstVisibleChild(
  children: HTMLCollection,
  top: number,
): Element | null {
  let low = 0;
  let high = children.length - 1;
  let found: Element | null = null;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = children.item(mid)!;
    if (candidate.getBoundingClientRect().bottom > top) {
      found = candidate;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return found;
}

function visiblePreviewBlock(preview: HTMLElement): Element | null {
  const top = preview.getBoundingClientRect().top;
  let container: Element = preview;
  while (container.children.length > 0) {
    const next = firstVisibleChild(container.children, top);
    if (next === null) break;
    if (next.classList.contains("preview-block")) return next;
    container = next;
  }
  return [...preview.querySelectorAll(".preview-block")]
    .find((block) => block.getBoundingClientRect().bottom > top) ?? null;
}

export class ViewController {
  private share = savedShare();
  private dragging = false;
  private mode: ViewMode = "split";
  private editorScrollTop = 0;
  private previewScrollTop = 0;
  private restoreEditorFocus = false;
  private restoreGeneration = 0;
  private resizeTimer: number | null = null;
  private resizeAnchor: PreviewAnchor | null = null;
  private resizeRestoreFrame: number | null = null;
  private settledPreviewAnchor: PreviewAnchor | null = null;
  private restoringResizeAnchor = false;
  private resizeDebug: ResizeAnchorDebug = emptyResizeDebug();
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
    for (const pane of [options.editorScroll, options.preview]) {
      if (pane === undefined) continue;
      pane.addEventListener("keydown", this.cancelScrollRestore, true);
      pane.addEventListener("wheel", this.cancelScrollRestore, { passive: true });
      pane.addEventListener("pointerdown", this.cancelScrollRestore, { passive: true });
      pane.addEventListener("touchstart", this.cancelScrollRestore, { passive: true });
    }
    if (options.preview !== undefined) {
      options.preview.addEventListener("scroll", this.previewScrolled, { passive: true });
      options.preview.addEventListener("scrollend", this.previewScrollEnded, { passive: true });
    }
    if (options.onFullScreenChange !== undefined) {
      // OS full-screen exits (green button, menu, shortcut) must also drop focus mode.
      options.onFullScreenChange(this.nativeFullScreenChanged);
    } else {
      // Esc can leave the OS full screen without a keydown reaching the page.
      document.addEventListener("fullscreenchange", this.fullScreenChanged);
    }
  }

  get focusMode(): boolean {
    return document.body.classList.contains("focus-mode");
  }

  setMode(mode: ViewMode): void {
    this.clearResizeAnchor();
    this.settledPreviewAnchor = null;
    const previousMode = this.mode;
    if (previousMode !== "preview" && mode === "preview") {
      this.restoreEditorFocus = this.options.isEditorFocused?.() === true;
    }
    this.captureScroll();
    this.mode = mode;
    this.options.workspace.dataset["viewMode"] = mode;
    this.restoreScroll();
    if (previousMode === "preview" && mode !== "preview" && this.restoreEditorFocus) {
      this.restoreEditorFocus = false;
      const active = document.activeElement;
      if (active === null || active === document.body) {
        this.options.focusEditor?.();
      }
    }
    const generation = ++this.restoreGeneration;
    requestAnimationFrame(() => {
      if (generation !== this.restoreGeneration) return;
      this.restoreScroll();
      requestAnimationFrame(() => {
        if (generation === this.restoreGeneration) this.restoreScroll();
      });
    });
    if (mode === "split") this.refreshPaneWidths();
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
    this.clearResizeAnchor();
    this.settledPreviewAnchor = null;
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
    this.clearResizeAnchor();
    this.settledPreviewAnchor = null;
    this.share = DEFAULT_SHARE;
    this.applyShare();
    localStorage.setItem(STORAGE_KEY, String(this.share));
    this.refreshPaneWidths();
  };

  private readonly resize = (): void => {
    performance.clearMarks("resize-trace-last-resize");
    performance.mark("resize-trace-last-resize");
    if (this.resizeTimer === null && this.mode !== "editor") {
      const settled = this.activeSettledPreviewAnchor();
      this.resizeAnchor = settled ?? this.capturePreviewAnchor();
      const debug = emptyResizeDebug();
      debug.firstResizeAt = performance.now();
      debug.anchorSource = settled !== null
        ? "settled"
        : this.resizeAnchor !== null ? "capture" : "none";
      debug.anchorBlockId = this.resizeAnchor?.block.getAttribute("data-block-id") ?? null;
      debug.anchorLine = this.resizeAnchor?.block.getAttribute("data-line") ?? null;
      debug.anchorOffset = this.resizeAnchor?.offset ?? null;
      this.resizeDebug = debug;
      resizeDebugGlobal.__viewResizeDebug = debug;
    }
    if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(this.finishResize, RESIZE_SETTLE_MS);
    if (this.resizeAnchor !== null) {
      this.scheduleResizeAnchorRestore();
    }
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
    performance.clearMarks("resize-trace-finish-start");
    performance.clearMarks("resize-trace-finish-end");
    performance.mark("resize-trace-finish-start");
    this.resizeTimer = null;
    this.resizeDebug.finishRestoreCalls += 1;
    const anchor = this.resizeAnchor;
    this.clearResizeAnchor();
    if (this.mode === "split") {
      this.refreshPaneWidths(anchor);
    } else if (this.mode === "preview") {
      this.restorePreviewAnchor(anchor);
    }
    this.settledPreviewAnchor = this.mode === "editor" ? null : this.capturePreviewAnchor();
    performance.mark("resize-trace-finish-end");
  };

  private readonly cancelScrollRestore = (): void => {
    this.restoreGeneration += 1;
    this.resizeDebug.cancelCount += 1;
    this.settledPreviewAnchor = null;
    this.clearResizeAnchor();
  };

  private readonly previewScrolled = (): void => {
    if (this.restoringResizeAnchor) {
      this.resizeDebug.guards.reentrant += 1;
      return;
    }
    if (this.resizeAnchor !== null) {
      this.resizeDebug.scrollRestoreCalls += 1;
      this.restorePreviewAnchor(this.resizeAnchor);
      return;
    }
    this.settledPreviewAnchor = null;
  };

  private readonly previewScrollEnded = (): void => {
    if (this.resizeTimer !== null || this.mode === "editor") return;
    this.settledPreviewAnchor = this.capturePreviewAnchor();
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

  private captureScroll(): void {
    if (this.mode !== "preview" && this.options.editorScroll) {
      this.editorScrollTop = this.options.editorScroll.scrollTop;
    }
    if (this.mode !== "editor" && this.options.preview) {
      this.previewScrollTop = this.options.preview.scrollTop;
    }
  }

  private restoreScroll(): void {
    if (this.options.editorScroll) this.options.editorScroll.scrollTop = this.editorScrollTop;
    if (this.options.preview) this.options.preview.scrollTop = this.previewScrollTop;
  }

  private capturePreviewAnchor(): PreviewAnchor | null {
    const preview = this.options.preview;
    if (preview === undefined) return null;
    const block = visiblePreviewBlock(preview);
    if (block === null) return null;
    return {
      block,
      offset: block.getBoundingClientRect().top - preview.getBoundingClientRect().top,
      preview,
    };
  }

  private activeSettledPreviewAnchor(): PreviewAnchor | null {
    const settled = this.settledPreviewAnchor;
    if (settled === null || !settled.block.isConnected) {
      this.settledPreviewAnchor = null;
      return null;
    }
    return settled;
  }

  private scheduleResizeAnchorRestore(): void {
    if (this.resizeRestoreFrame !== null) return;
    this.resizeRestoreFrame = requestAnimationFrame(() => {
      this.resizeRestoreFrame = null;
      this.resizeDebug.rafRestoreCalls += 1;
      this.restorePreviewAnchor(this.resizeAnchor);
    });
  }

  private clearResizeAnchor(): void {
    this.resizeAnchor = null;
    if (this.resizeRestoreFrame !== null) {
      cancelAnimationFrame(this.resizeRestoreFrame);
      this.resizeRestoreFrame = null;
    }
  }

  private restorePreviewAnchor(anchor: PreviewAnchor | null): void {
    if (anchor === null) {
      this.resizeDebug.guards.noAnchor += 1;
      return;
    }
    if (!anchor.block.isConnected) {
      this.resizeDebug.guards.disconnected += 1;
      return;
    }
    const blockTop = anchor.block.getBoundingClientRect().top;
    const previewTop = anchor.preview.getBoundingClientRect().top;
    const delta = blockTop - previewTop - anchor.offset;
    this.resizeDebug.lastDelta = delta;
    this.resizeDebug.firstDelta ??= delta;
    if (Math.abs(delta) < ANCHOR_EPSILON_PX) {
      this.resizeDebug.guards.epsilon += 1;
      return;
    }
    this.resizeDebug.appliedCount += 1;
    this.restoringResizeAnchor = true;
    try {
      anchor.preview.scrollTop += delta;
    } finally {
      this.restoringResizeAnchor = false;
    }
  }

  private refreshPaneWidths(preservedAnchor: PreviewAnchor | null = null): void {
    const editor = this.options.divider.previousElementSibling;
    const preview = this.options.preview;
    if (!(editor instanceof HTMLElement) || preview === undefined) return;
    const anchor = preservedAnchor ?? this.capturePreviewAnchor();
    delete this.options.workspace.dataset["stablePaneWidths"];
    const editorWidth = editor.getBoundingClientRect().width;
    const previewWidth = preview.getBoundingClientRect().width;
    if (editorWidth > 0 && previewWidth > 0) {
      this.options.workspace.style.setProperty("--editor-resize-width", `${String(editorWidth)}px`);
      this.options.workspace.style.setProperty("--preview-resize-width", `${String(previewWidth)}px`);
      this.options.workspace.dataset["stablePaneWidths"] = "true";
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
