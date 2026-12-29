// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { ViewController } from "../../src/renderer/features/views/viewController";

function fixture(): { divider: HTMLElement; workspace: HTMLElement } {
  document.body.innerHTML = `
    <main id="workspace">
      <aside></aside>
      <section id="editor"></section>
      <div id="divider"></div>
      <section id="preview"></section>
    </main>`;
  const divider = document.querySelector<HTMLElement>("#divider");
  const workspace = document.querySelector<HTMLElement>("#workspace");
  if (divider === null || workspace === null) throw new Error("Missing view fixture");
  return { divider, workspace };
}

function rect(left: number, width: number): DOMRect {
  return {
    bottom: 600,
    height: 600,
    left,
    right: left + width,
    top: 0,
    width,
    x: left,
    y: 0,
    toJSON: () => ({}),
  };
}

describe("view controller", () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.className = "";
  });

  it("AC-PERF-03: startup defers pane geometry until after first paint", () => {
    const { divider, workspace } = fixture();
    const editor = document.querySelector<HTMLElement>("#editor");
    const preview = document.querySelector<HTMLElement>("#preview");
    if (editor === null || preview === null) throw new Error("Missing pane fixture");
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(rect(220, 390));
    const measurePreview = vi.spyOn(preview, "getBoundingClientRect");
    measurePreview.mockReturnValue(rect(610, 390));

    new ViewController({
      divider,
      preview,
      skipInitialMeasurement: true,
      workspace,
    });

    try {
      expect(workspace.dataset["viewMode"]).toBe("split");
      expect(measurePreview).not.toHaveBeenCalled();
      frames[0]?.(0);
      expect(measurePreview).not.toHaveBeenCalled();
      frames[1]?.(16);
      expect(workspace.dataset["stablePaneWidths"]).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("AC-R2-01: switches modes without replacing pane elements", () => {
    const { divider, workspace } = fixture();
    const editor = document.querySelector("#editor");
    const preview = document.querySelector("#preview");
    const controller = new ViewController({ divider, workspace });

    controller.setMode("editor");
    controller.setMode("preview");
    controller.setMode("split");

    expect(workspace.dataset["viewMode"]).toBe("split");
    expect(document.querySelector("#editor")).toBe(editor);
    expect(document.querySelector("#preview")).toBe(preview);
  });

  it("AC-R2-02: stores a dragged divider and resets it", () => {
    const { divider, workspace } = fixture();
    vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue({
      bottom: 600,
      height: 600,
      left: 0,
      right: 1_000,
      top: 0,
      width: 1_000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    new ViewController({ divider, workspace });

    divider.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 500 }));
    // 30 % of the pane area (1000 - 220 px) past the sidebar.
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 454 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));

    expect(workspace.style.getPropertyValue("--editor-share")).toBe("30%");
    expect(workspace.style.getPropertyValue("--editor-width")).toBe("calc(30% - 66px)");
    expect(localStorage.getItem("view.dividerShare")).toBe("0.3");
    divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(workspace.style.getPropertyValue("--editor-share")).toBe("50%");
    expect(localStorage.getItem("view.dividerShare")).toBe("0.5");
  });

  it("AC-R2-02: a drag resizes the panes past the frozen widths", () => {
    const { divider, workspace } = fixture();
    const editor = document.querySelector<HTMLElement>("#editor");
    const preview = document.querySelector<HTMLElement>("#preview");
    if (editor === null || preview === null) throw new Error("Missing pane fixture");
    vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_000));
    vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(rect(220, 390));
    vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(rect(610, 390));
    new ViewController({ divider, preview, workspace });
    expect(workspace.dataset["stablePaneWidths"]).toBe("true");

    divider.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(workspace.dataset["stablePaneWidths"]).toBeUndefined();

    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 454 }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    expect(workspace.dataset["stablePaneWidths"]).toBe("true");
  });

  it("AC-R2-02: restores a valid divider position", () => {
    localStorage.setItem("view.dividerShare", "0.3");
    const { divider, workspace } = fixture();

    new ViewController({ divider, workspace });

    expect(workspace.style.getPropertyValue("--editor-share")).toBe("30%");
  });

  it("AC-R2-02: rejects invalid storage and clamps divider movement", () => {
    localStorage.setItem("view.dividerShare", "0.1");
    const { divider, workspace } = fixture();
    const bounds = vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue({
      bottom: 600,
      height: 600,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    new ViewController({ divider, workspace });

    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 900 }));
    window.dispatchEvent(new MouseEvent("pointerup"));
    divider.dispatchEvent(new MouseEvent("pointerdown", { clientX: 900 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 900 }));
    expect(workspace.style.getPropertyValue("--editor-share")).toBe("50%");
    bounds.mockReturnValue({
      bottom: 600,
      height: 600,
      left: 0,
      right: 1_000,
      top: 0,
      width: 1_000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 0 }));
    expect(workspace.style.getPropertyValue("--editor-share")).toBe("20%");
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 1_000 }));
    expect(workspace.style.getPropertyValue("--editor-share")).toBe("80%");
  });

  it("AC-R2-01: restores pane scroll after layout", () => {
    const { divider, workspace } = fixture();
    const editorScroll = document.createElement("div");
    const preview = document.querySelector<HTMLElement>("#preview");
    if (preview === null) throw new Error("Missing preview fixture");
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    editorScroll.scrollTop = 120;
    preview.scrollTop = 80;
    const controller = new ViewController({ divider, editorScroll, preview, workspace });

    controller.setMode("editor");
    editorScroll.scrollTop = 0;
    preview.scrollTop = 0;
    frames.at(-1)?.(0);
    expect(editorScroll.scrollTop).toBe(120);
    expect(preview.scrollTop).toBe(80);
    controller.setMode("preview");
    controller.setMode("split");

    expect(editorScroll.scrollTop).toBe(120);
    expect(preview.scrollTop).toBe(80);
  });

  it("AC-R2-01: restores pane scroll after a second-frame editor measurement", () => {
    const { divider, workspace } = fixture();
    const editorScroll = document.createElement("div");
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    editorScroll.scrollTop = 120;
    const controller = new ViewController({ divider, editorScroll, workspace });
    const before = frames.length;

    controller.setMode("editor");
    frames[before]?.(0);
    editorScroll.scrollTop = 0;

    expect(frames).toHaveLength(before + 2);
    frames[before + 1]?.(16);
    expect(editorScroll.scrollTop).toBe(120);
  });

  it("AC-R2-01: discards a stale second-frame scroll restoration", () => {
    const { divider, workspace } = fixture();
    const editorScroll = document.createElement("div");
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    editorScroll.scrollTop = 120;
    const controller = new ViewController({ divider, editorScroll, workspace });
    const first = frames.length;

    controller.setMode("editor");
    frames[first]?.(0);
    const staleSecond = frames[first + 1];
    controller.setMode("preview");
    editorScroll.scrollTop = 0;
    staleSecond?.(16);

    expect(editorScroll.scrollTop).toBe(0);
  });

  it("AC-R2-01: cancels pending scroll restoration on user input", () => {
    const { divider, workspace } = fixture();
    const editorScroll = document.createElement("div");
    const preview = document.querySelector<HTMLElement>("#preview");
    if (preview === null) throw new Error("Missing preview fixture");
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    editorScroll.scrollTop = 120;
    preview.scrollTop = 80;
    const controller = new ViewController({ divider, editorScroll, preview, workspace });

    controller.setMode("split");
    const afterSplit = frames.length - 1;
    editorScroll.scrollTop = 0;
    editorScroll.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
    frames[afterSplit]?.(16);
    expect(editorScroll.scrollTop).toBe(0);

    controller.setMode("split");
    const afterSecondSplit = frames.length - 1;
    preview.scrollTop = 10;
    preview.dispatchEvent(new Event("wheel"));
    frames[afterSecondSplit]?.(32);
    expect(preview.scrollTop).toBe(10);

    controller.setMode("split");
    const afterThirdSplit = frames.length - 1;
    editorScroll.scrollTop = 25;
    editorScroll.dispatchEvent(new Event("pointerdown"));
    frames[afterThirdSplit]?.(48);
    expect(editorScroll.scrollTop).toBe(25);
  });

  it("AC-R2-01: restores editor focus after preview only when no other control took focus", () => {
    const { divider, workspace } = fixture();
    const otherControl = document.createElement("input");
    document.body.append(otherControl);
    let editorFocused = true;
    const focusEditor = vi.fn();
    const controller = new ViewController({
      divider,
      focusEditor,
      isEditorFocused: () => editorFocused,
      workspace,
    });

    // Focused editor returning from preview restores focus when activeElement is body.
    controller.setMode("preview");
    editorFocused = false;
    controller.setMode("split");
    expect(focusEditor).toHaveBeenCalledTimes(1);

    // Restores focus also when activeElement is null.
    editorFocused = true;
    controller.setMode("preview");
    editorFocused = false;
    const activeDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "activeElement");
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => null });
    try {
      controller.setMode("editor");
    } finally {
      if (activeDescriptor === undefined) Reflect.deleteProperty(document, "activeElement");
      else Object.defineProperty(document, "activeElement", activeDescriptor);
    }
    expect(focusEditor).toHaveBeenCalledTimes(2);

    // Another focused control keeps focus when returning from preview.
    editorFocused = true;
    controller.setMode("preview");
    editorFocused = false;
    otherControl.focus();
    controller.setMode("split");
    expect(focusEditor).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(otherControl);

    // Unfocused editor before preview is not focused on return.
    otherControl.blur();
    editorFocused = false;
    controller.setMode("preview");
    controller.setMode("split");
    expect(focusEditor).toHaveBeenCalledTimes(2);
  });

  it("AC-R2-04: focus mode preserves the selected view mode", async () => {
    const { divider, workspace } = fixture();
    const enterFullScreen = vi.fn(async () => undefined);
    const leaveFullScreen = vi.fn(async () => undefined);
    const controller = new ViewController({
      divider,
      enterFullScreen,
      leaveFullScreen,
      workspace,
    });
    controller.setMode("preview");

    await controller.enterFocusMode();
    expect(document.body.classList.contains("focus-mode")).toBe(true);
    expect(workspace.dataset["viewMode"]).toBe("preview");
    await controller.leaveFocusMode();

    expect(document.body.classList.contains("focus-mode")).toBe(false);
    expect(workspace.dataset["viewMode"]).toBe("preview");
    expect(enterFullScreen).toHaveBeenCalledOnce();
    expect(leaveFullScreen).toHaveBeenCalledOnce();
  });

  it("AC-R2-04: failed full-screen exit keeps focus mode active", async () => {
    const { divider, workspace } = fixture();
    const controller = new ViewController({
      divider,
      enterFullScreen: async () => undefined,
      leaveFullScreen: async () => Promise.reject(new Error("exit failed")),
      workspace,
    });
    await controller.enterFocusMode();

    await expect(controller.leaveFocusMode()).rejects.toThrow("exit failed");

    expect(document.body.classList.contains("focus-mode")).toBe(true);
  });

  it("AC-R2-04: full-screen exit waits for its completion signal", async () => {
    const { divider, workspace } = fixture();
    const fullScreenDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    const exitDescriptor = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    let fullScreenElement: Element | null = document.body;
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullScreenElement,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: () => new Promise<void>(() => undefined),
    });
    try {
      const controller = new ViewController({ divider, workspace });
      document.body.classList.add("focus-mode");
      const leaving = controller.leaveFocusMode();
      document.dispatchEvent(new Event("fullscreenchange"));
      expect(controller.focusMode).toBe(true);
      fullScreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));

      await leaving;

      expect(controller.focusMode).toBe(false);
    } finally {
      if (fullScreenDescriptor === undefined) Reflect.deleteProperty(document, "fullscreenElement");
      else Object.defineProperty(document, "fullscreenElement", fullScreenDescriptor);
      if (exitDescriptor === undefined) Reflect.deleteProperty(document, "exitFullscreen");
      else Object.defineProperty(document, "exitFullscreen", exitDescriptor);
    }
  });

  it("AC-R2-04: full-screen exit errors keep focus mode active", async () => {
    const { divider, workspace } = fixture();
    const fullScreenDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    const exitDescriptor = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: document.body,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: () => new Promise<void>(() => undefined),
    });
    try {
      const controller = new ViewController({ divider, workspace });
      document.body.classList.add("focus-mode");
      const leaving = controller.leaveFocusMode();
      document.dispatchEvent(new Event("fullscreenerror"));

      await expect(leaving).rejects.toThrow("Full-screen exit failed");

      expect(controller.focusMode).toBe(true);
    } finally {
      if (fullScreenDescriptor === undefined) Reflect.deleteProperty(document, "fullscreenElement");
      else Object.defineProperty(document, "fullscreenElement", fullScreenDescriptor);
      if (exitDescriptor === undefined) Reflect.deleteProperty(document, "exitFullscreen");
      else Object.defineProperty(document, "exitFullscreen", exitDescriptor);
    }
  });

  it("AC-R2-04: repeated focus transitions do not repeat full-screen requests", async () => {
    const { divider, workspace } = fixture();
    const enterFullScreen = vi.fn(async () => undefined);
    const leaveFullScreen = vi.fn(async () => undefined);
    const controller = new ViewController({
      divider,
      enterFullScreen,
      leaveFullScreen,
      workspace,
    });

    await controller.leaveFocusMode();
    await controller.enterFocusMode();
    await controller.enterFocusMode();
    await controller.leaveFocusMode();
    await controller.leaveFocusMode();

    expect(enterFullScreen).toHaveBeenCalledOnce();
    expect(leaveFullScreen).toHaveBeenCalledOnce();
  });

  it("AC-R2-04: an OS full-screen exit leaves focus mode", () => {
    const descriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    let fullScreenElement: Element | null = document.documentElement;
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullScreenElement,
    });
    try {
      const { divider, workspace } = fixture();
      new ViewController({ divider, workspace });
      document.body.classList.add("focus-mode");

      fullScreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));

      expect(document.body.classList.contains("focus-mode")).toBe(false);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(document, "fullscreenElement");
      else Object.defineProperty(document, "fullscreenElement", descriptor);
    }
  });

  it("AC-R2-04: a native OS full-screen exit leaves focus mode", async () => {
    const listeners: Array<(fullScreen: boolean) => void> = [];
    const { divider, workspace } = fixture();
    const controller = new ViewController({
      divider,
      enterFullScreen: async () => undefined,
      leaveFullScreen: async () => undefined,
      onFullScreenChange: (callback) => {
        listeners.push(callback);
        return () => undefined;
      },
      workspace,
    });

    await controller.enterFocusMode();
    listeners[0]?.(true);
    expect(controller.focusMode).toBe(true);

    listeners[0]?.(false);
    expect(controller.focusMode).toBe(false);

    listeners[0]?.(false);
    expect(controller.focusMode).toBe(false);
  });

  it("AC-R2-05: the trailing resize keeps the visible preview block fixed", () => {
    vi.useFakeTimers();
    try {
      const { divider, workspace } = fixture();
      const editor = document.querySelector<HTMLElement>("#editor");
      const preview = document.querySelector<HTMLElement>("#preview");
      if (editor === null || preview === null) throw new Error("Missing pane fixture");
      const page = document.createElement("div");
      page.className = "preview-page";
      const block = document.createElement("div");
      block.className = "preview-block";
      page.append(block);
      preview.append(page);
      let blockTop = 100;
      let finishing = false;
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_000));
      vi.spyOn(editor, "getBoundingClientRect").mockImplementation(() => {
        if (finishing) blockTop = 130;
        return rect(220, 390);
      });
      vi.spyOn(divider, "getBoundingClientRect").mockReturnValue(rect(607, 6));
      vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(rect(610, 390));
      vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => ({
        ...rect(610, 390),
        bottom: blockTop + 40,
        height: 40,
        top: blockTop,
        y: blockTop,
      }));
      new ViewController({ divider, preview, workspace });
      vi.advanceTimersByTime(50);
      Object.defineProperty(preview, "scrollTop", {
        configurable: true,
        value: 500,
        writable: true,
      });
      finishing = true;

      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);

      expect(preview.scrollTop).toBe(530);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);
      expect(preview.scrollTop).toBe(530);
    } finally {
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: restores scroll-anchoring drift during active resize and guards re-entrant scroll", () => {
    vi.useFakeTimers();
    try {
      const { divider, workspace } = fixture();
      const editor = document.querySelector<HTMLElement>("#editor");
      const preview = document.querySelector<HTMLElement>("#preview");
      if (editor === null || preview === null) throw new Error("Missing pane fixture");
      const doc = document.createElement("div");
      doc.className = "preview-document";
      const sectionAbove = document.createElement("div");
      sectionAbove.className = "preview-section";
      const sectionVisible = document.createElement("div");
      sectionVisible.className = "preview-section";
      const pageVisible = document.createElement("div");
      pageVisible.className = "preview-page";
      const blockAbove = document.createElement("div");
      blockAbove.className = "preview-block";
      const blockAnchor = document.createElement("div");
      blockAnchor.className = "preview-block";
      blockAnchor.dataset["blockId"] = "block-1079";
      blockAnchor.dataset["line"] = "7591";
      pageVisible.append(blockAbove, blockAnchor);
      sectionVisible.append(pageVisible);
      doc.append(sectionAbove, sectionVisible);
      preview.append(doc);

      let scrollTop = 133_347;
      let anchorTop = -52;
      let scrollCalls = 0;
      const box = (top: number, height: number): DOMRect => ({
        ...rect(610, 394),
        bottom: top + height,
        height,
        top,
        y: top,
      });
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_000));
      vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(rect(220, 394));
      vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(box(0, 677));
      vi.spyOn(doc, "getBoundingClientRect").mockReturnValue(box(-133_000, 270_000));
      vi.spyOn(sectionAbove, "getBoundingClientRect").mockReturnValue(box(-133_000, 100_000));
      vi.spyOn(sectionVisible, "getBoundingClientRect").mockReturnValue(box(-500, 12_000));
      vi.spyOn(pageVisible, "getBoundingClientRect").mockReturnValue(box(-200, 2_400));
      vi.spyOn(blockAbove, "getBoundingClientRect").mockReturnValue(box(-120, 60));
      vi.spyOn(blockAnchor, "getBoundingClientRect").mockImplementation(() => box(anchorTop, 80));
      Object.defineProperty(preview, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          const delta = value - scrollTop;
          scrollTop = value;
          anchorTop -= delta;
          scrollCalls += 1;
          preview.dispatchEvent(new Event("scroll"));
        },
      });

      new ViewController({ divider, preview, workspace });
      vi.advanceTimersByTime(50);
      scrollCalls = 0;
      preview.dispatchEvent(new Event("scrollend"));

      window.dispatchEvent(new Event("resize"));
      // Simulate scroll-anchoring jump during active resize before finishResize.
      scrollTop = 135_232;
      anchorTop = -1_937;
      preview.dispatchEvent(new Event("scroll"));

      expect(scrollTop).toBe(133_347);
      expect(scrollCalls).toBe(1);

      // Subpixel drift below epsilon does not trigger another write.
      anchorTop = -51.8;
      preview.dispatchEvent(new Event("scroll"));
      expect(scrollTop).toBe(133_347);
      expect(scrollCalls).toBe(1);

      // scrollend during active resize is ignored; trailing settle completes cleanly.
      preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(500);
      expect(scrollTop).toBe(133_347);
      const debug = (globalThis as {
        __viewResizeDebug?: {
          anchorSource: string;
          anchorBlockId: string | null;
          anchorLine: string | null;
          appliedCount: number;
          firstDelta: number | null;
          guards: { reentrant: number; epsilon: number; disconnected: number; noAnchor: number };
        };
      }).__viewResizeDebug;
      expect(debug).toMatchObject({
        anchorSource: "settled",
        anchorBlockId: "block-1079",
        anchorLine: "7591",
        appliedCount: 1,
        firstDelta: -1_885,
        guards: expect.objectContaining({ reentrant: 1, epsilon: expect.any(Number) }),
      });

      // Disconnected anchor during active resize hits the disconnected guard without throwing.
      window.dispatchEvent(new Event("resize"));
      blockAnchor.remove();
      preview.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(500);
      expect((globalThis as {
        __viewResizeDebug?: { guards: { disconnected: number } };
      }).__viewResizeDebug?.guards.disconnected).toBeGreaterThanOrEqual(1);

      // Resizing an empty preview records anchorSource "none" cleanly.
      preview.replaceChildren();
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);
      expect((globalThis as {
        __viewResizeDebug?: { anchorSource: string; anchorBlockId: string | null };
      }).__viewResizeDebug).toMatchObject({
        anchorSource: "none",
        anchorBlockId: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: uses pre-resize settled anchor when first resize shifts layout and ignores detached anchors", () => {
    vi.useFakeTimers();
    try {
      const { divider, workspace } = fixture();
      const editor = document.querySelector<HTMLElement>("#editor");
      const preview = document.querySelector<HTMLElement>("#preview");
      if (editor === null || preview === null) throw new Error("Missing pane fixture");
      const block1 = document.createElement("div");
      block1.className = "preview-block";
      const block2 = document.createElement("div");
      block2.className = "preview-block";
      preview.append(block1, block2);

      let block1Top = -50;
      let block2Top = 10;
      let scrollTop = 132_884;
      const box = (top: number, height: number): DOMRect => ({
        ...rect(610, 490),
        bottom: top + height,
        height,
        top,
        y: top,
      });
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_200));
      vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(rect(220, 490));
      vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(box(0, 715));
      vi.spyOn(block1, "getBoundingClientRect").mockImplementation(() => box(block1Top, 40));
      vi.spyOn(block2, "getBoundingClientRect").mockImplementation(() => box(block2Top, 40));
      Object.defineProperty(preview, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          const delta = value - scrollTop;
          scrollTop = value;
          block1Top -= delta;
          block2Top -= delta;
        },
      });

      const controller = new ViewController({ divider, preview, workspace });
      preview.dispatchEvent(new Event("scrollend"));

      // First resize shrinks layout before the resize callback runs, exposing block1.
      block1Top = 5;
      block2Top = 65;
      scrollTop = 133_008;
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(16);
      expect(block2Top).toBe(10);
      expect(scrollTop).toBe(133_063);
      vi.advanceTimersByTime(500);

      // Preview-only mode restores the resize anchor at finishResize, and a detached settled anchor falls back.
      controller.setMode("preview");
      vi.advanceTimersByTime(50);
      preview.dispatchEvent(new Event("scrollend"));
      block2.remove();
      block1Top = 20;
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(16);
      block1Top = 50;
      vi.advanceTimersByTime(500);
      expect(block1Top).toBe(20);

      // Editor-only mode skips preview resize anchoring and scrollend capture.
      controller.setMode("editor");
      const scrollBeforeEditorResize = scrollTop;
      preview.dispatchEvent(new Event("scrollend"));
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);
      expect(scrollTop).toBe(scrollBeforeEditorResize);
    } finally {
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: never overrides user scroll outside or during a resize window", () => {
    vi.useFakeTimers();
    try {
      const { divider, workspace } = fixture();
      const editor = document.querySelector<HTMLElement>("#editor");
      const preview = document.querySelector<HTMLElement>("#preview");
      if (editor === null || preview === null) throw new Error("Missing pane fixture");
      const block = document.createElement("div");
      block.className = "preview-block";
      preview.append(block);

      let blockTop = 100;
      let scrollTop = 500;
      const box = (top: number, height: number): DOMRect => ({
        ...rect(610, 390),
        bottom: top + height,
        height,
        top,
        y: top,
      });
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_000));
      vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(rect(220, 390));
      vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(box(0, 600));
      vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => box(blockTop, 40));
      Object.defineProperty(preview, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value; },
      });

      new ViewController({ divider, preview, workspace });

      // Normal scroll outside resize is never modified.
      preview.dispatchEvent(new Event("scrollend"));
      scrollTop = 900;
      blockTop = -300;
      preview.dispatchEvent(new Event("scroll"));
      expect(scrollTop).toBe(900);

      // Each user scroll intent during active resize cancels resize anchor preservation.
      for (const intent of ["wheel", "pointerdown", "touchstart", "keydown"] as const) {
        blockTop = 100;
        scrollTop = 500;
        window.dispatchEvent(new Event("resize"));
        preview.dispatchEvent(intent === "keydown"
          ? new KeyboardEvent("keydown", { bubbles: true, key: "PageDown" })
          : new Event(intent));
        scrollTop = 1_200;
        blockTop = 20;
        preview.dispatchEvent(new Event("scroll"));
        expect(scrollTop).toBe(1_200);
        vi.advanceTimersByTime(500);
        expect(scrollTop).toBe(1_200);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
