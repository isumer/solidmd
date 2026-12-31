// @vitest-environment jsdom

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

  it.each(["layout", "wheel", "selection", "document", "tab", "away-from-limit"] as const)(
    "AC-R2-01: restores only the temporarily clamped editor position (%s)",
    (change) => {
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
      const readBlockDetail = vi.spyOn(block, "dataset", "get");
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
      expect(readBlockDetail).not.toHaveBeenCalled();
      blockTop = 100;
      const writes: { before: number; detail: unknown }[] = [];
      window.recordResizeTrace = (event, detail) => {
        if (event === "restore-write") writes.push({ before: preview.scrollTop, detail });
      };
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(500);
      expect(writes).toEqual([{ before: 530, detail: { block: "visible", target: 560 } }]);
      expect(preview.scrollTop).toBe(560);
    } finally {
      delete window.recordResizeTrace;
      vi.useRealTimers();
    }
  });

  it("AC-R2-05: locates the visible block hierarchically without reading off-screen section children", () => {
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
      let finishing = false;
      const box = (top: number, height: number): DOMRect => ({
        ...rect(610, 394),
        bottom: top + height,
        height,
        top,
        y: top,
      });
      vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(rect(0, 1_000));
      vi.spyOn(editor, "getBoundingClientRect").mockImplementation(() => {
        if (finishing) anchorTop = -22;
        return rect(220, 394);
      });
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
      finishing = true;

      window.dispatchEvent(new Event("resize"));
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
