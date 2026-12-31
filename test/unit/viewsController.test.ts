// @vitest-environment jsdom
/* eslint-disable max-lines -- The view scenarios share simulated geometry, editor state and frame scheduling. */

import { EditorState } from "@codemirror/state";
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

function resizeFixture(initialWidth = 390) {
  const { divider, workspace } = fixture();
  const preview = workspace.querySelector<HTMLElement>("#preview");
  if (preview === null) throw new Error("Missing preview");
  const page = document.createElement("div");
  page.className = "preview-page";
  const blocks = [document.createElement("div"), document.createElement("div")];
  blocks.forEach((block) => block.classList.add("preview-block"));
  page.append(...blocks);
  preview.append(page);
  let shift = 0;
  vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(rect(610, initialWidth));
  vi.spyOn(page, "getBoundingClientRect").mockReturnValue(rect(610, 390));
  blocks.forEach((block, index) => {
    vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => {
      const top = index * 40 - 20 + shift;
      return { ...rect(610, 390), top, y: top, height: 40, bottom: top + 40 };
    });
  });
  const editorScroll = document.createElement("div");
  const listen = vi.spyOn(editorScroll, "addEventListener");
  const remove = vi.spyOn(editorScroll, "removeEventListener");
  const controller = new ViewController({ divider, editorScroll, preview, workspace, leaveFullScreen: async () => undefined });
  vi.advanceTimersByTime(50);
  preview.scrollTop = 500;
  preview.dispatchEvent(new Event("scrollend"));
  vi.advanceTimersByTime(50);
  return { controller, divider, editorScroll, listen, remove, preview, workspace, moveBlocks: (offset: number) => { shift = offset; } };
}

function returningWidthFixture({ restoreShift = -112, endWidth = 490, clampRestore = false } = {}) {
  const { preview } = resizeFixture(490);
  const blocks = preview.querySelectorAll<HTMLElement>(".preview-block");
  const anchor = blocks.item(0);
  let shift = 0;
  blocks.forEach((block, index) => {
    vi.mocked(block.getBoundingClientRect).mockImplementation(() => {
      const top = 340 + index * 480 + shift - preview.scrollTop;
      return { ...rect(610, 490), top, y: top, height: 480, bottom: top + 480 };
    });
  });
  preview.dispatchEvent(new Event("scrollend"));
  vi.advanceTimersByTime(50);
  const write = vi.spyOn(preview, "scrollTop", "set");
  if (clampRestore) write.mockImplementation(() => {});
  vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, 440));
  window.dispatchEvent(new Event("resize"));
  vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, endWidth));
  window.dispatchEvent(new Event("resize"));
  shift = restoreShift;
  vi.advanceTimersByTime(500);
  return { anchor, preview, write, drift: (offset: number) => { shift = restoreShift + offset; } };
}

type ResizeFixture = ReturnType<typeof resizeFixture>;

/* eslint-disable-next-line max-lines-per-function -- The suite shares one setup for controller lifecycle tests. */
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
    const measureEditor = vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(rect(220, 390));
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
      expect(measurePreview).toHaveBeenCalledOnce();
      expect(measureEditor).not.toHaveBeenCalled();
      expect(workspace.dataset["stablePaneWidths"]).toBeUndefined();
      expect(workspace.style.getPropertyValue("--editor-resize-width")).toBe("");
      expect(workspace.style.getPropertyValue("--preview-resize-width")).toBe("");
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

  it("AC-R2-01: rapid pane switches retain the current scroll position", () => {
    const { divider, workspace } = fixture();
    const editorScroll = document.createElement("div");
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    editorScroll.scrollTop = 120;
    const controller = new ViewController({ divider, editorScroll, workspace });

    controller.setMode("editor");
    editorScroll.scrollTop = 121;
    controller.setMode("preview");
    controller.setMode("split");

    expect(editorScroll.scrollTop).toBe(121);
  });

  it.each([
    { name: "layout", change: "layout" },
    { name: "non-navigation key", change: "layout", key: "Shift" },
    { name: "wheel", change: "wheel" },
    { name: "selection", change: "selection" },
    { name: "document", change: "document" },
    { name: "tab", change: "tab" },
    { name: "away-from-limit", change: "away-from-limit" },
  ])(
    "AC-R2-01: restores only the temporarily clamped editor position ($name)",
    ({ change, key }) => {
      const { divider, workspace } = fixture();
      const editorScroll = document.createElement("div");
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
      let scrollTop = 30_921;
      let editorHeight = 31_636;
      let state = EditorState.create({ doc: "first line\nsecond line" });
      const maxTop = () => (workspace.dataset["viewMode"] === "editor" ? editorHeight : 31_636) - 714;
      Object.defineProperties(editorScroll, {
        clientHeight: { value: 714 },
        scrollHeight: { get: () => maxTop() + 714 },
        scrollTop: {
          get: () => Math.min(scrollTop, maxTop()),
          set: (top: number) => { scrollTop = Math.min(top, maxTop()); },
        },
      });
      const controller = new ViewController({
        divider, editorScroll, workspace, getEditorState: () => state,
      });

      controller.setMode("editor");
      frames.at(-1)?.(0);
      editorHeight = 31_400;
      frames.at(-1)?.(16);
      expect(editorScroll.scrollTop).toBe(30_686);

      if (key !== undefined) editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key }));
      if (change === "wheel") editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 120 }));
      if (change === "selection") state = state.update({ selection: { anchor: 2 } }).state;
      if (change === "document") state = state.update({ changes: { from: 0, insert: "new" } }).state;
      if (change === "tab") controller.editorDocumentActivated(editorScroll.scrollTop);
      if (change === "away-from-limit") editorScroll.scrollTop = 30_000;
      controller.setMode("preview");
      controller.setMode("split");

      expect(editorScroll.scrollTop).toBe(
        change === "layout" ? 30_921 : change === "away-from-limit" ? 30_000 : 30_686,
      );
    },
  );

  it.each(["early", "late", "wheel", "tab", "document", "selection"] as const)(
    "AC-R2-01: restores after the editor measure unless invalidated (%s)",
    (order) => {
      const { divider, workspace } = fixture();
      const editorScroll = document.createElement("div");
      const frames: FrameRequestCallback[] = [];
      const editorMeasures: Array<() => void> = [];
      let state = EditorState.create({ doc: "first line\nsecond line" });
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
      editorScroll.scrollTop = 29_567;
      const controller = new ViewController({
        divider, editorScroll, workspace, getEditorState: () => state,
        afterEditorMeasure: (restore: () => void) => { editorMeasures.push(restore); },
      });
      controller.setMode("preview");
      editorScroll.scrollTop = 0;
      controller.setMode("split");
      if (order === "early") editorScroll.scrollTop = 29_658;
      for (const frame of frames.splice(0)) frame(0);
      for (const frame of frames.splice(0)) frame(16);
      if (order !== "early") editorScroll.scrollTop = 29_658;

      if (order === "wheel") {
        editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
        editorScroll.scrollTop = 29_400;
      }
      if (order === "tab") {
        editorScroll.scrollTop = 175;
        controller.editorDocumentActivated(175);
      }
      if (order === "document") {
        state = state.update({ changes: { from: 0, insert: "new" } }).state;
      }
      if (order === "selection") state = state.update({ selection: { anchor: 2 } }).state;
      for (const restore of editorMeasures) restore();

      expect(editorScroll.scrollTop).toBe(
        order === "wheel" ? 29_400 : order === "tab" ? 175 :
          order === "selection" || order === "document" ? 29_658 : 29_567,
      );
    },
  );

  it("restores the latest hidden tab and cancels older writes on wheel input", () => {
    const { divider, workspace } = fixture();
    const editorScroll = document.createElement("div");
    const saveEditorScrollBeforeHide = vi.fn();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    const controller = new ViewController({
      divider, editorScroll, workspace, saveEditorScrollBeforeHide,
    });
    editorScroll.scrollTop = 6659;
    controller.setMode("preview");
    expect(saveEditorScrollBeforeHide).toHaveBeenCalledWith(6659);
    editorScroll.scrollTop = 0;
    controller.editorDocumentActivated(3100);
    controller.editorDocumentActivated(6659);
    expect(editorScroll.scrollTop).toBe(0);

    controller.setMode("split");
    expect(editorScroll.scrollTop).toBe(6659);
    controller.editorDocumentActivated(3100);
    expect(editorScroll.scrollTop).toBe(3100);
    editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -800 }));
    editorScroll.scrollTop = 2300;
    for (const frame of frames.splice(0)) frame(16);
    expect(editorScroll.scrollTop).toBe(2300);
  });

  it.each(["programmatic", "wheel"] as const)(
    "handles %s scroll while the tab activation frame is pending",
    (input) => {
      const { divider, workspace } = fixture();
      const editorScroll = document.createElement("div");
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
      const controller = new ViewController({ divider, editorScroll, workspace });
      controller.editorDocumentActivated(0);
      if (input === "wheel") editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 3100 }));
      editorScroll.scrollTop = 3100;
      for (const frame of frames.splice(0)) frame(16);
      expect(editorScroll.scrollTop).toBe(input === "wheel" ? 3100 : 0);
    },
  );

  it.each([false, true])("restores after late reveal width unless a new wheel owns the scroll (%s)", (wheel) => {
    const { divider, workspace } = fixture();
    const editorScroll = document.createElement("div");
    const frames: FrameRequestCallback[] = [];
    const editorMeasures: Array<() => void> = [];
    const disconnect = vi.fn();
    let widthChanged!: () => void;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    editorScroll.scrollTop = 29_567;
    const controller = new ViewController({
      divider, editorScroll, workspace,
      afterEditorMeasure: (restore) => { editorMeasures.push(restore); },
      watchEditorWidth: (restore) => { widthChanged = restore; return disconnect; },
    });
    controller.setMode("preview");
    editorScroll.scrollTop = 0;
    controller.setMode("split");
    for (const frame of frames.splice(0)) frame(0);
    for (const frame of frames.splice(0)) frame(16);
    for (const restore of editorMeasures.splice(0)) restore();

    widthChanged();
    editorScroll.scrollTop = 29_658;
    if (wheel) {
      editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
      editorScroll.scrollTop = 29_400;
      expect(disconnect).toHaveBeenCalledOnce();
    }
    for (const restore of editorMeasures.splice(0)) restore();

    expect(editorScroll.scrollTop).toBe(wheel ? 29_400 : 29_567);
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

  it("clears resize state when animation frames are suspended and ignores an old frame", () => {
    vi.useFakeTimers();
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      callbacks.push(callback));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    try {
      const { divider, workspace } = fixture();
      const preview = workspace.querySelector<HTMLElement>("#preview");
      if (preview === null) throw new Error("Missing preview fixture");
      const measureWorkspace = vi.spyOn(workspace, "getBoundingClientRect");
      new ViewController({ divider, preview, workspace, skipInitialMeasurement: true });
      window.dispatchEvent(new Event("resize"));
      const first = workspace.dataset["resizeEpoch"];
      expect(first).toBeDefined();
      vi.advanceTimersByTime(625);
      expect(workspace.dataset["resizeEpoch"]).toBeUndefined();

      window.dispatchEvent(new Event("resize"));
      const second = workspace.dataset["resizeEpoch"];
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      callbacks.at(-1)?.(625);
      expect(workspace.dataset["resizeEpoch"]).toBe(second);
      window.dispatchEvent(new Event("pagehide"));
      expect(workspace.dataset["resizeEpoch"]).toBeUndefined();
      measureWorkspace.mockClear();
      callbacks[0]?.(625);
      callbacks.at(-1)?.(641);
      expect(measureWorkspace).not.toHaveBeenCalled();
      window.dispatchEvent(new Event("resize"));
      expect(workspace.dataset["resizeEpoch"]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("keeps resize input gating through layout scrolls arriving after the first frame", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    try {
      const { divider, workspace } = fixture();
      const preview = workspace.querySelector<HTMLElement>("#preview");
      if (preview === null) throw new Error("Missing preview fixture");
      new ViewController({ divider, preview, workspace });
      window.dispatchEvent(new Event("resize"));
      const epoch = workspace.dataset["resizeEpoch"];
      expect(epoch).toBeDefined();

      vi.advanceTimersByTime(500);
      frames.at(-1)?.(503);
      vi.advanceTimersByTime(74);
      expect(workspace.dataset["resizeEpoch"]).toBe(epoch);

      vi.advanceTimersByTime(26);
      expect(workspace.dataset["resizeEpoch"]).toBeUndefined();
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  /* eslint-disable-next-line max-lines-per-function -- Both consecutive resize writes use the same measured preview. */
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
      block.dataset["blockId"] = "visible";
      page.append(block);
      preview.append(page);
      vi.spyOn(page, "getBoundingClientRect").mockReturnValue(rect(610, 390));
      let blockTop = 100;
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_000));
      const measureEditor = vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(rect(220, 390));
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
      preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(50);

      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
      blockTop = 130;
      vi.advanceTimersByTime(500);

      expect(preview.scrollTop).toBe(530);
      expect(measureEditor).not.toHaveBeenCalled();
      blockTop = 100;
      const writes: number[] = [];
      let position = preview.scrollTop;
      Object.defineProperty(preview, "scrollTop", {
        configurable: true,
        get: () => position,
        set: (target: number) => { writes.push(target); position = target; },
      });
      window.dispatchEvent(new Event("resize"));
      blockTop = 130;
      vi.advanceTimersByTime(500);
      expect(writes).toEqual([560]);
      expect(preview.scrollTop).toBe(560);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each(["keydown", "wheel", "pointerdown"])("keeps the preview anchor after editor %s", (type) => {
    vi.useFakeTimers();
    try {
      const { editorScroll, preview, moveBlocks } = resizeFixture();
      editorScroll.dispatchEvent(type === "keydown" ? new KeyboardEvent(type, { key: "a" }) : new Event(type));
      window.dispatchEvent(new Event("resize"));
      moveBlocks(-30);
      vi.advanceTimersByTime(500);
      expect(preview.scrollTop).toBe(470);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("restores the preview offset across a double-click divider reset", () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem("view.dividerShare", "0.3");
      const { divider, preview, workspace, moveBlocks } = resizeFixture();
      vi.mocked(preview.getBoundingClientRect).mockImplementation(() => {
        const custom = workspace.hasAttribute("data-divider-custom");
        moveBlocks(custom ? 0 : 60);
        return rect(610, custom ? 390 : 300);
      });
      divider.dispatchEvent(new MouseEvent("dblclick"));
      expect(preview.scrollTop).toBe(560);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each(["drag", "focus exit"])("anchors the next resize after %s without another scroll", async (action) => {
    vi.useFakeTimers();
    try {
      const { controller, divider, workspace, preview, moveBlocks } = resizeFixture();
      vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, 340));
      if (action === "drag") {
        vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1000));
        divider.dispatchEvent(new MouseEvent("pointerdown"));
        window.dispatchEvent(new MouseEvent("pointermove", { clientX: 454 }));
        window.dispatchEvent(new MouseEvent("pointerup"));
      } else {
        document.body.classList.add("focus-mode");
        await controller.leaveFocusMode();
        expect(document.body.classList.contains("focus-mode")).toBe(false);
      }
      vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, 310));
      moveBlocks(-30);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);
      expect(preview.scrollTop).toBe(470);
    } finally {
      document.body.classList.remove("focus-mode");
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("detaches every editor input handler on pagehide", () => {
    vi.useFakeTimers();
    try {
      const { listen, remove } = resizeFixture();
      window.dispatchEvent(new Event("pagehide"));
      expect(listen.mock.calls.length).toBeGreaterThan(0);
      for (const [type, listener, options] of listen.mock.calls) {
        if (options === true) expect(remove).toHaveBeenCalledWith(type, listener, true);
        else expect(remove).toHaveBeenCalledWith(type, listener);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["layout alone", 470, () => undefined],
    ["wheel", 500, ({ preview }: ResizeFixture) => preview.dispatchEvent(new WheelEvent("wheel"))],
    ["keyboard", 500, ({ preview }: ResizeFixture) =>
      preview.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }))],
    ["programmatic scrolling", 560, ({ preview }: ResizeFixture) => { preview.scrollTop = 560; }],
    ["layout visibility changed", 500, ({ preview }: ResizeFixture) => {
      preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    }],
    ["document activation", 500, ({ controller }: ResizeFixture) => controller.editorDocumentActivated(0)],
    ["preview root replacement", 500, ({ preview }: ResizeFixture) => preview.replaceChildren()],
    ["view mode change", 500, ({ controller }: ResizeFixture) => controller.setMode("preview")],
    ["divider drag", 500, ({ divider }: ResizeFixture) =>
      divider.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }))],
    ["page teardown", 500, () => window.dispatchEvent(new Event("pagehide"))],
  ] as const)("AC-R2-05: handles late geometry followed by %s", (_action, expected, intervene) => {
    vi.useFakeTimers();
    try {
      const setup = resizeFixture();
      if (_action === "layout visibility changed") intervene(setup);
      window.dispatchEvent(new Event("resize"));
      setup.moveBlocks(-30);
      if (_action !== "layout visibility changed") intervene(setup);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);
      expect(setup.preview.scrollTop).toBe(expected);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each([
    ["before", 500],
    ["before with notification", 500],
    ["during", 510],
    ["after width changed", 510],
  ] as const)("AC-R2-05: preserves the same block offset when geometry moves %s resize", (phase, expected) => {
    vi.useFakeTimers();
    try {
      const setup = resizeFixture();
      if (phase !== "during") setup.moveBlocks(10);
      if (phase === "before with notification") {
        setup.preview.firstElementChild?.dispatchEvent(new Event("contentvisibilityautostatechange"));
        vi.advanceTimersByTime(60);
      }
      if (phase === "after width changed") {
        vi.mocked(setup.preview.getBoundingClientRect).mockReturnValue(rect(610, 340));
      }
      window.dispatchEvent(new Event("resize"));
      if (phase === "during") setup.moveBlocks(10);
      vi.advanceTimersByTime(500);
      expect(setup.preview.scrollTop).toBe(expected);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: ignores scrollend during resize and accepts a later position", () => {
    vi.useFakeTimers();
    try {
      const setup = resizeFixture();
      window.dispatchEvent(new Event("resize"));
      setup.preview.dispatchEvent(new Event("scrollend"));
      setup.moveBlocks(-30);
      vi.advanceTimersByTime(600);
      expect(setup.preview.scrollTop).toBe(470);

      setup.preview.scrollTop = 550;
      setup.preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(50);
      window.dispatchEvent(new Event("resize"));
      setup.moveBlocks(-50);
      vi.advanceTimersByTime(500);
      expect(setup.preview.scrollTop).toBe(530);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: drops a missing live anchor and accepts a later visible block", () => {
    vi.useFakeTimers();
    try {
      const setup = resizeFixture();
      const page = setup.preview.firstElementChild;
      if (page === null) throw new Error("Missing preview page");
      const blocks = [...page.children];
      page.replaceChildren();
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(600);
      expect(setup.preview.scrollTop).toBe(500);

      page.append(...blocks);
      setup.preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(50);
      window.dispatchEvent(new Event("resize"));
      setup.moveBlocks(-30);
      vi.advanceTimersByTime(500);
      expect(setup.preview.scrollTop).toBe(470);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each([["before", 500], ["during", 470]] as const)(
    "AC-R2-05: distinguishes page geometry changes %s resize",
    (phase, expected) => {
      vi.useFakeTimers();
      const observe = vi.fn();
      const disconnect = vi.fn();
      let deliver: ((page: Element, height: number) => void) | undefined;
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: ResizeObserverCallback) {
          deliver = (page, height) => callback([
            { target: page, borderBoxSize: [{ blockSize: height }] } as unknown as ResizeObserverEntry,
          ], this as unknown as ResizeObserver);
        }
        observe = observe;
        disconnect = disconnect;
      });
      try {
        const setup = resizeFixture();
        const page = setup.preview.querySelector(".preview-page")!;
        expect(observe).toHaveBeenCalledExactlyOnceWith(page, { box: "border-box" });
        deliver?.(page, 600);
        if (phase === "during") window.dispatchEvent(new Event("resize"));
        setup.moveBlocks(-30);
        deliver?.(page, 570);
        if (phase === "before") window.dispatchEvent(new Event("resize"));
        vi.advanceTimersByTime(500);
        expect(setup.preview.scrollTop).toBe(expected);
        expect(disconnect).toHaveBeenCalledOnce();
      } finally {
        window.dispatchEvent(new Event("pagehide"));
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("AC-R2-05: refreshes the settled block after a later visibility notification", () => {
    vi.useFakeTimers();
    try {
      const setup = resizeFixture();
      const unrelatedPage = document.createElement("div");
      unrelatedPage.className = "preview-page";
      setup.preview.append(unrelatedPage);
      setup.moveBlocks(-30);
      unrelatedPage.dispatchEvent(new Event("contentvisibilityautostatechange"));
      vi.advanceTimersByTime(50);

      window.dispatchEvent(new Event("resize"));
      setup.moveBlocks(0);
      vi.advanceTimersByTime(500);

      expect(setup.preview.scrollTop).toBe(530);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each(["a replacement root", "a new scroll position"])(
    "AC-R2-05: discards the pre-resize anchor after %s during resizing",
    (change) => {
      vi.useFakeTimers();
      try {
        const { preview, moveBlocks } = resizeFixture();
        vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, 440));
        window.dispatchEvent(new Event("resize"));
        if (change === "a replacement root") {
          const replacement = document.createElement("div");
          replacement.className = "preview-page";
          vi.spyOn(replacement, "getBoundingClientRect").mockReturnValue(rect(610, 440));
          replacement.append(...preview.querySelectorAll(".preview-block"));
          preview.replaceChildren(replacement);
        } else {
          preview.scrollTop = 450;
        }
        const intendedTop = preview.scrollTop;
        moveBlocks(15);

        vi.advanceTimersByTime(600);

        expect(preview.scrollTop).toBe(intendedTop);
      } finally {
        window.dispatchEvent(new Event("pagehide"));
        vi.useRealTimers();
      }
    },
  );

  it("AC-R2-05: does not restore a block that moved above the viewport before resize", () => {
    vi.useFakeTimers();
    try {
      const { preview, moveBlocks } = resizeFixture();
      moveBlocks(-650);
      window.dispatchEvent(new Event("resize"));
      vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, 440));
      moveBlocks(15);

      vi.advanceTimersByTime(600);

      expect(preview.scrollTop).toBe(500);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: retains the anchor offset if the block collapses during resize", () => {
    vi.useFakeTimers();
    try {
      const { preview } = resizeFixture();
      const block = preview.querySelector(".preview-block");
      if (block === null) throw new Error("Missing anchor block");
      vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, 440));
      window.dispatchEvent(new Event("resize"));
      vi.mocked(block.getBoundingClientRect).mockReturnValue({
        ...rect(610, 440), top: -45, y: -45, height: 0, bottom: -45,
      });

      vi.advanceTimersByTime(500);

      expect(preview.scrollTop).toBe(475);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each([-24, 24])("AC-R2-05: corrects unreported %i px drift after a same-width restore", (offset) => {
    vi.useFakeTimers();
    try {
      const { anchor, drift, preview, write } = returningWidthFixture();
      expect(write).toHaveBeenCalledExactlyOnceWith(388);
      drift(offset);
      vi.advanceTimersByTime(99);
      expect(preview.scrollTop).toBe(388);

      vi.advanceTimersByTime(1);

      expect(write.mock.calls).toEqual([[388], [388 + offset]]);
      expect(anchor.getBoundingClientRect().top).toBe(-160);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "no late drift", restoreShift: -112, endWidth: 490, drift: 0 },
    { name: "no actual restore", restoreShift: 0, endWidth: 490, drift: 24 },
    { name: "a different final width", restoreShift: -112, endWidth: 440, drift: 24 },
  ])("AC-R2-05: makes no final write with $name", ({ restoreShift, endWidth, drift }) => {
    vi.useFakeTimers();
    try {
      const state = returningWidthFixture({ restoreShift, endWidth });
      state.drift(drift);
      vi.advanceTimersByTime(100);

      expect(state.write).toHaveBeenCalledExactlyOnceWith(500 + restoreShift);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: a clamped same-width restore does not arm the final correction", () => {
    vi.useFakeTimers();
    try {
      const { drift, preview, write } = returningWidthFixture({ clampRestore: true });
      expect(preview.scrollTop).toBe(500);
      drift(24);
      vi.advanceTimersByTime(100);

      expect(write).toHaveBeenCalledExactlyOnceWith(388);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it.each([
    ["wheel", (preview: HTMLElement) => preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 24 }))],
    ["key", (preview: HTMLElement) => preview.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }))],
    ["root replacement", (preview: HTMLElement) => preview.replaceChildren()],
    ["a new scroll position", (preview: HTMLElement) => { preview.scrollTop = 450; }],
    ["a new epoch", () => window.dispatchEvent(new Event("resize"))],
    ["dispose", () => window.dispatchEvent(new Event("pagehide"))],
    ["gate expiry", () => vi.advanceTimersByTime(100)],
  ] as const)("AC-R2-05: cancels a same-width correction after %s", (_, cancel) => {
    vi.useFakeTimers();
    try {
      const { drift, preview, write } = returningWidthFixture();
      cancel(preview);
      write.mockClear();
      drift(24);
      vi.advanceTimersByTime(100);

      expect(write).not.toHaveBeenCalled();
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: keeps a single same-width correction when the observer writes first", () => {
    vi.useFakeTimers();
    let notify: ((height: number) => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element): void {
        notify = (height) => this.callback([
          { target, borderBoxSize: [{ blockSize: height }] } as unknown as ResizeObserverEntry,
        ], this as unknown as ResizeObserver);
      }
      disconnect(): void {}
    });
    try {
      const { drift, write } = returningWidthFixture();
      drift(24);
      notify?.(650);
      expect(write.mock.calls).toEqual([[388], [412]]);

      drift(30);
      vi.advanceTimersByTime(100);

      expect(write.mock.calls).toEqual([[388], [412]]);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([
    ["before restore", 500],
    ["after restore", 500],
    ["no drift notification", 500],
    ["scrollend", 500],
    ["contentvisibilityautostatechange", 500],
    ["different viewport width", 500],
    ["zero block height", 500],
    ["new position followed by scrollend", 450],
    ["after the resize gate", 388],
    ["wheel", 388],
    ["programmatic scroll", 450],
    ["root replacement", 388],
    ["dispose", 388],
  ] as const)("AC-R2-05: handles returning page geometry %s", (phase, expected) => {
    vi.useFakeTimers();
    let pageHeight = 600;
    let notify: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element): void {
        notify = () => this.callback([{ target, borderBoxSize: [{ blockSize: pageHeight }] } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver);
      }
      disconnect(): void {}
    });
    try {
      const setup = resizeFixture(490);
      const { preview } = setup;
      const page = preview.querySelector<HTMLElement>(".preview-page");
      const block = page?.querySelector<HTMLElement>(".preview-block");
      if (!page || !block) throw new Error("Missing preview geometry");
      vi.mocked(page.getBoundingClientRect).mockImplementation(() =>
        ({ ...rect(610, 490), height: pageHeight, bottom: pageHeight }));
      let shift = 0;
      let blockHeight = 480;
      const width = (value: number): void => {
        vi.mocked(preview.getBoundingClientRect).mockReturnValue(rect(610, value));
      };
      preview.querySelectorAll<HTMLElement>(".preview-block").forEach((item, index) => {
        vi.mocked(item.getBoundingClientRect).mockImplementation(() => {
          const top = 340 + index * 480 + shift - preview.scrollTop;
          return { ...rect(610, 490), top, y: top, height: blockHeight, bottom: top + blockHeight };
        });
      });
      preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(50);
      window.dispatchEvent(new Event("resize"));
      width(440);
      shift = -112;
      vi.advanceTimersByTime(540);
      expect(preview.scrollTop).toBe(388);
      expect(block.getBoundingClientRect().top).toBe(-160);

      window.dispatchEvent(new Event("resize"));
      width(490);
      if (phase === "before restore") shift = 0;
      vi.advanceTimersByTime(500);
      if (phase === "after the resize gate") vi.advanceTimersByTime(100);
      if (phase === "wheel") preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 62 }));
      if (phase === "programmatic scroll") preview.scrollTop = 450;
      if (phase === "new position followed by scrollend") {
        preview.scrollTop = 450;
        preview.dispatchEvent(new Event("scrollend"));
        vi.advanceTimersByTime(40);
        expect(preview.scrollTop).toBe(450);
      }
      if (phase === "root replacement") preview.replaceChildren();
      if (phase === "dispose") window.dispatchEvent(new Event("pagehide"));
      if (phase === "different viewport width" || phase === "zero block height") {
        shift = 0;
        if (phase === "different viewport width") width(440);
        else blockHeight = 0;
        pageHeight = 650;
        notify?.();
        expect(preview.scrollTop).toBe(388);
        width(490);
        blockHeight = 480;
      }
      if (phase === "no drift notification" || phase === "scrollend" || phase === "contentvisibilityautostatechange") {
        if (phase === "no drift notification") {
          pageHeight = 606;
          notify?.();
        } else {
          preview.dispatchEvent(new Event(phase));
        }
        vi.advanceTimersByTime(50);
        expect(preview.scrollTop).toBe(388);
      }
      shift = 0;
      pageHeight = 712;
      notify?.();
      if (phase === "after restore") {
        shift = 5;
        pageHeight = 717;
        notify?.();
        shift = 0;
      }
      vi.advanceTimersByTime(100);
      expect(preview.scrollTop).toBe(expected);
      expect(block.getBoundingClientRect().top).toBe(340 - expected);
      if (phase === "new position followed by scrollend") {
        preview.dispatchEvent(new Event("scrollend"));
        vi.advanceTimersByTime(50);
        window.dispatchEvent(new Event("resize"));
        shift = -20;
        vi.advanceTimersByTime(500);
        expect(preview.scrollTop).toBe(430);
      }
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([510, 550, 600, 620, 650])(
    "AC-R2-05: renews a no-op resize anchor before the next resize at %d ms",
    (elapsed) => {
      vi.useFakeTimers();
      try {
        const setup = resizeFixture();

        window.dispatchEvent(new Event("resize"));
        vi.advanceTimersByTime(elapsed);
        expect(setup.preview.scrollTop).toBe(500);

        window.dispatchEvent(new Event("resize"));
        setup.moveBlocks(-30);
        vi.advanceTimersByTime(500);

        expect(setup.preview.scrollTop).toBe(470);
      } finally {
        window.dispatchEvent(new Event("pagehide"));
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["wheel", 500, ({ preview }: ResizeFixture) => preview.dispatchEvent(new WheelEvent("wheel"))],
    ["keyboard", 500, ({ preview }: ResizeFixture) =>
      preview.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }))],
    ["document activation", 500, ({ controller }: ResizeFixture) => controller.editorDocumentActivated(0)],
    ["root replacement", 500, ({ preview }: ResizeFixture) => preview.replaceChildren()],
    ["scroll position", 560, ({ preview }: ResizeFixture) => { preview.scrollTop = 560; }],
    ["dispose", 500, () => window.dispatchEvent(new Event("pagehide"))],
  ] as const)("AC-R2-05: rejects an immediate handoff after %s", (_action, expected, intervene) => {
    vi.useFakeTimers();
    try {
      const setup = resizeFixture();
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(550);
      expect(setup.preview.scrollTop).toBe(500);
      intervene(setup);
      window.dispatchEvent(new Event("resize"));
      setup.moveBlocks(-30);
      vi.advanceTimersByTime(500);
      expect(setup.preview.scrollTop).toBe(expected);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: preserves one visible pixel when resize shortens the anchored block", () => {
    vi.useFakeTimers();
    try {
      const { divider, workspace } = fixture();
      const preview = workspace.querySelector<HTMLElement>("#preview");
      if (!preview) throw new Error("Missing preview");
      const block = document.createElement("div");
      block.className = "preview-block";
      preview.append(block);
      let height = 100;
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1000));
      vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(rect(610, 390));
      vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => ({
        ...rect(610, 390), top: -60, y: -60, height, bottom: height - 60,
      }));
      new ViewController({ divider, preview, workspace });
      vi.advanceTimersByTime(50);
      preview.scrollTop = 500;
      preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(50);

      window.dispatchEvent(new Event("resize"));
      height = 35;
      vi.advanceTimersByTime(500);

      expect(preview.scrollTop).toBe(474);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: locates the visible block hierarchically without reading off-screen section children", () => {
    vi.useFakeTimers();
    try {
      const { divider, workspace } = fixture();
      const preview = document.querySelector<HTMLElement>("#preview");
      if (preview === null) throw new Error("Missing pane fixture");
      const doc = document.createElement("div");
      doc.className = "preview-document";
      const sectionAbove = document.createElement("div");
      sectionAbove.className = "preview-section";
      const skippedPage = document.createElement("div");
      skippedPage.className = "preview-page";
      const skippedBlock = document.createElement("div");
      skippedBlock.className = "preview-block";
      skippedPage.append(skippedBlock);
      sectionAbove.append(skippedPage);

      const sectionVisible = document.createElement("div");
      sectionVisible.className = "preview-section";
      const pageVisible = document.createElement("div");
      pageVisible.className = "preview-page";
      const blockAbove = document.createElement("div");
      blockAbove.className = "preview-block";
      const blockAnchor = document.createElement("div");
      blockAnchor.className = "preview-block";
      pageVisible.append(blockAbove, blockAnchor);
      sectionVisible.append(pageVisible);
      doc.append(sectionAbove, sectionVisible);
      preview.append(doc);

      let anchorTop = -52;
      const box = (top: number, height: number): DOMRect => ({
        ...rect(610, 394),
        bottom: top + height,
        height,
        top,
        y: top,
      });
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_000));
      vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(box(0, 677));
      vi.spyOn(doc, "getBoundingClientRect").mockReturnValue(box(-133_000, 270_000));
      vi.spyOn(sectionAbove, "getBoundingClientRect").mockReturnValue(box(-133_000, 100_000));
      const skippedBlockRect = vi.spyOn(skippedBlock, "getBoundingClientRect");
      vi.spyOn(sectionVisible, "getBoundingClientRect").mockReturnValue(box(-500, 12_000));
      vi.spyOn(pageVisible, "getBoundingClientRect").mockReturnValue(box(-200, 2_400));
      vi.spyOn(blockAbove, "getBoundingClientRect").mockReturnValue(box(-120, 60));
      vi.spyOn(blockAnchor, "getBoundingClientRect").mockImplementation(() => box(anchorTop, 80));
      Object.defineProperty(preview, "scrollTop", {
        configurable: true,
        value: 133_347,
        writable: true,
      });

      new ViewController({ divider, preview, workspace });
      vi.advanceTimersByTime(50);
      preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(50);

      window.dispatchEvent(new Event("resize"));
      anchorTop = -22;
      vi.advanceTimersByTime(500);

      expect(skippedBlockRect).not.toHaveBeenCalled();
      expect(preview.scrollTop).toBe(133_377);

      // Resizing an empty preview leaves scrollTop unchanged.
      preview.replaceChildren();
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);
      expect(preview.scrollTop).toBe(133_377);
    } finally {
      vi.useRealTimers();
    }
  });
});
