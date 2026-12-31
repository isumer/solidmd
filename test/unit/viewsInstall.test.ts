// @vitest-environment jsdom

import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { viewsFeature } from "../../src/renderer/features/views/wiring";

type DocumentListener = Parameters<Document["addEventListener"]>;
const registeredListeners: DocumentListener[] = [];
const addDocumentListener = document.addEventListener.bind(document);

type TestEditor = Parameters<typeof viewsFeature.create>[0]["editor"];
type MeasureRequest = NonNullable<Parameters<TestEditor["requestMeasure"]>[0]>;
let frames: FrameRequestCallback[];
let measures: Array<() => void>;

function editorWithMeasure(scrollDOM: HTMLElement) {
  const queue = { measureScheduled: 1, measureRequests: [] as MeasureRequest[] };
  const editor = {
    scrollDOM,
    requestMeasure(request?: MeasureRequest) {
      const needsFlush = queue.measureRequests.length === 0;
      EditorView.prototype.requestMeasure.call(queue as unknown as EditorView, request);
      if (!needsFlush || queue.measureRequests.length === 0) return;
      measures.push(() => {
        const view = editor as unknown as TestEditor;
        const reads = queue.measureRequests.splice(0).map((task) => ({ task, value: task.read(view) }));
        for (const { task, value } of reads) task.write?.(value, view);
      });
    },
  };
  return editor;
}

function runFrame(time: number) {
  for (const frame of frames.splice(0)) frame(time);
}

beforeEach(() => {
  registeredListeners.length = 0;
  frames = [];
  measures = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
  document.addEventListener = ((...args: DocumentListener): void => {
    registeredListeners.push(args);
    addDocumentListener(...args);
  }) as typeof document.addEventListener;
  document.body.innerHTML = `
    <main id="workspace">
      <section id="editor"></section>
      <div id="divider"></div>
      <section id="preview"></section>
    </main>`;
  localStorage.clear();
  document.body.className = "";
});

afterEach(async () => {
  frames.length = 0;
  measures.length = 0;
  await Promise.resolve();
  vi.unstubAllGlobals();
  document.addEventListener = addDocumentListener;
  while (registeredListeners.length > 0) {
    const entry = registeredListeners.pop();
    if (entry !== undefined) {
      document.removeEventListener(...entry);
    }
  }
});

function installViews() {
  const workspace = document.querySelector<HTMLElement>("#workspace");
  const preview = document.querySelector<HTMLElement>("#preview");
  const editor = document.querySelector<HTMLElement>("#editor");
  if (workspace === null || preview === null || editor === null) {
    throw new Error("Missing view fixture");
  }
  const hooks = viewsFeature.create({
    editor: editorWithMeasure(editor),
    preview,
    showStatus: vi.fn(),
    workspace,
  } as unknown as Parameters<typeof viewsFeature.create>[0]);
  return { hooks, workspace, editor };
}

it("AC-R2-01: exposes mode changes only as command handlers", () => {
  const { hooks, workspace } = installViews();

  hooks.commands?.["view.editor"]?.();
  expect(workspace.dataset["viewMode"]).toBe("editor");
  hooks.commands?.["view.preview"]?.();
  expect(workspace.dataset["viewMode"]).toBe("preview");
  hooks.commands?.["view.split"]?.();
  expect(workspace.dataset["viewMode"]).toBe("split");
});

it.each([
  { explicit: 135, saved: 310, expected: 135 },
  { explicit: 0, saved: 310, expected: 0 },
  { explicit: undefined, saved: 310, expected: 310 },
])("restores the activated document position on the next frame ($explicit)", ({ explicit, saved, expected }) => {
  const { hooks, editor } = installViews();
  const document = { scrollTop: saved } as Parameters<NonNullable<typeof hooks.documentActivated>>[0];
  if (!hooks.documentActivated) throw new Error("Missing document activation hook");

  hooks.documentActivated(document, explicit);
  expect(editor.scrollTop).toBe(expected);
  editor.scrollTop = expected + 41;
  runFrame(16);

  expect(editor.scrollTop).toBe(expected);
});

it("keeps user wheel input instead of a queued activated-document restore", () => {
  const { hooks, editor } = installViews();
  const document = { scrollTop: 310 } as Parameters<NonNullable<typeof hooks.documentActivated>>[0];
  if (!hooks.documentActivated) throw new Error("Missing document activation hook");
  hooks.documentActivated(document);
  editor.scrollTop = 221;
  editor.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));

  runFrame(16);

  expect(editor.scrollTop).toBe(221);
});

it("AC-R2-01: restores scroll after the measured editor adjustment", async () => {
  const { hooks, editor } = installViews();
  editor.scrollTop = 29_567;

  hooks.commands?.["view.preview"]?.();
  editor.scrollTop = 0;
  hooks.commands?.["view.split"]?.();
  runFrame(0);
  runFrame(16);
  expect(measures).toHaveLength(1);
  expect(editor.scrollTop).toBe(29_567);

  for (const measure of measures.splice(0)) measure();
  // CodeMirror compensates the scroll anchor after running measure writes.
  editor.scrollTop = 29_658;
  expect(editor.scrollTop).toBe(29_658);
  await Promise.resolve();
  expect(editor.scrollTop).toBe(29_567);
});

function installVisibleEditor() {
  let width = 964;
  const observers: EditorWidthObserver[] = [];
  class EditorWidthObserver {
    private observing = false;
    readonly observe = vi.fn(() => { this.observing = true; });
    readonly disconnect = vi.fn(() => { this.observing = false; });

    constructor(readonly deliverQueued: () => void) {
      observers.push(this);
    }

    deliver() {
      if (this.observing) this.deliverQueued();
    }
  }
  vi.stubGlobal("ResizeObserver", EditorWidthObserver);
  const { hooks, editor } = installViews();
  Object.defineProperty(editor, "clientWidth", { get: () => width });
  editor.scrollTop = 29_567;
  hooks.commands?.["view.preview"]?.();
  editor.scrollTop = 0;
  hooks.commands?.["view.split"]?.();
  runFrame(0);
  runFrame(16);
  const observer = observers[0];
  if (observer === undefined) throw new Error("Editor width is not observed on reveal");
  expect(observer.observe).toHaveBeenCalledExactlyOnceWith(editor);
  return { editor, hooks, observer, resize: (value: number) => { width = value; observer.deliver(); } };
}

async function finishEditorMeasure() {
  expect(measures).toHaveLength(1);
  for (const measure of measures.splice(0)) measure();
  await Promise.resolve();
}

it("corrects one late editor width change after its measurement, ignoring equal and hidden widths", async () => {
  const { editor, observer, resize } = installVisibleEditor();
  await finishEditorMeasure();
  resize(964);
  resize(0);
  expect(measures).toHaveLength(0);
  expect(observer.disconnect).not.toHaveBeenCalled();

  resize(474);
  editor.scrollTop = 29_658;
  await finishEditorMeasure();
  expect(editor.scrollTop).toBe(29_567);
  await finishEditorMeasure();
  runFrame(32);
  runFrame(48);
  runFrame(64);
  expect(observer.disconnect).toHaveBeenCalledOnce();

  resize(420);
  editor.scrollTop = 29_400;
  expect(measures).toHaveLength(0);
  expect(editor.scrollTop).toBe(29_400);
});

it.each([
  { widths: [950, 310], wheel: false, expected: 29_567 },
  { widths: [950, 310], wheel: true, expected: 29_658 },
  { widths: [950], wheel: false, expected: 29_567 },
])("restores a pending width correction for $widths unless wheel input arrives ($wheel)", async ({
  widths, wheel, expected,
}) => {
  const { editor, resize } = installVisibleEditor();
  await finishEditorMeasure();

  for (const width of widths) resize(width);
  editor.scrollTop = 29_658;
  if (wheel) editor.dispatchEvent(new WheelEvent("wheel", { deltaY: 91 }));
  await finishEditorMeasure();

  expect(editor.scrollTop).toBe(expected);
});

it.each(["unchanged", "wheel", "document", "new-scroll"] as const)(
  "applies a second reveal-width correction only while the saved position is current (%s)",
  async (change) => {
    const { editor, hooks, resize } = installVisibleEditor();
    await finishEditorMeasure();
    resize(950);
    await finishEditorMeasure();
    resize(310);

    if (change === "wheel") editor.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    if (change === "document") {
      const saved = { scrollTop: 21_000 } as Parameters<NonNullable<typeof hooks.documentActivated>>[0];
      hooks.documentActivated?.(saved, 21_000);
    }
    if (change === "wheel" || change === "new-scroll") editor.scrollTop = 20_000;

    for (const measure of measures.splice(0)) measure();
    if (change === "unchanged") editor.scrollTop += 274;
    await Promise.resolve();

    expect(editor.scrollTop).toBe(change === "unchanged" ? 29_567 : change === "document" ? 21_000 : 20_000);
  },
);

it.each(["second width notification", "dispose"] as const)(
  "ignores a queued width frame after %s closes the observer",
  async (closeBy) => {
    const { editor, observer, resize } = installVisibleEditor();
    await finishEditorMeasure();
    resize(950);
    await finishEditorMeasure();
    expect(frames).toHaveLength(1);

    if (closeBy === "second width notification") {
      resize(310);
      await finishEditorMeasure();
    } else {
      window.dispatchEvent(new Event("pagehide"));
    }
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect(frames).toHaveLength(1);
    editor.scrollTop = 20_000;
    const writeScrollTop = vi.spyOn(editor, "scrollTop", "set");

    try {
      runFrame(32);
      await Promise.resolve();

      expect(observer.disconnect).toHaveBeenCalledOnce();
      expect(measures).toHaveLength(0);
      expect(writeScrollTop).not.toHaveBeenCalled();
      expect(editor.scrollTop).toBe(20_000);
      expect(frames).toHaveLength(0);
    } finally {
      writeScrollTop.mockRestore();
    }
  },
);

it.each(["outerWidth", "outerHeight"] as const)(
  "releases the editor width observer when only the window %s changes",
  async (dimension) => {
    const { editor, observer, resize } = installVisibleEditor();
    await finishEditorMeasure();
    vi.stubGlobal(dimension, window[dimension] + 1);
    resize(474);
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect(measures).toHaveLength(0);
    expect(editor.scrollTop).toBe(29_567);
  },
);

it.each(["outerWidth", "outerHeight", "wheel"] as const)(
  "preserves the new position when %s changes after the width callback queues a measure",
  async (change) => {
    const { editor, resize } = installVisibleEditor();
    await finishEditorMeasure();
    resize(474);
    expect(measures).toHaveLength(1);
    if (change === "wheel") {
      editor.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    } else {
      vi.stubGlobal(change, window[change] + 100);
      window.dispatchEvent(new Event("resize"));
    }
    editor.scrollTop = 20_000;
    await finishEditorMeasure();
    expect(editor.scrollTop).toBe(20_000);
  },
);

it.each(["wheel", "tab"] as const)("ignores a queued editor width callback after %s input", async (input) => {
  const { editor, hooks, observer, resize } = installVisibleEditor();
  await finishEditorMeasure();
  if (input === "wheel") editor.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
  else {
    const saved = { scrollTop: 29_400 } as Parameters<NonNullable<typeof hooks.documentActivated>>[0];
    hooks.documentActivated?.(saved, 29_400);
  }
  editor.scrollTop = 29_400;
  expect(observer.disconnect).toHaveBeenCalledOnce();
  resize(474);
  observer.deliverQueued();
  expect(measures).toHaveLength(0);
  expect(editor.scrollTop).toBe(29_400);
});

it("restores the first measurement when ResizeObserver is unavailable", async () => {
  vi.stubGlobal("ResizeObserver", undefined);
  const { hooks, editor } = installViews();
  Object.defineProperty(editor, "clientWidth", { value: 964 });
  editor.scrollTop = 29_567;
  hooks.commands?.["view.preview"]?.();
  editor.scrollTop = 0;
  hooks.commands?.["view.split"]?.();
  runFrame(0);
  runFrame(16);
  await finishEditorMeasure();
  expect(editor.scrollTop).toBe(29_567);
});

it("AC-R2-01: restores editor contentDOM focus without scrolling after preview mode", () => {
  const workspace = document.querySelector<HTMLElement>("#workspace");
  const preview = document.querySelector<HTMLElement>("#preview");
  const editor = document.querySelector<HTMLElement>("#editor");
  if (workspace === null || preview === null || editor === null) {
    throw new Error("Missing view fixture");
  }
  const focus = vi.fn();
  const fakeEditor = {
    ...editorWithMeasure(editor),
    contentDOM: { focus },
    hasFocus: true,
  };
  const hooks = viewsFeature.create({
    editor: fakeEditor,
    preview,
    showStatus: vi.fn(),
    workspace,
  } as unknown as Parameters<typeof viewsFeature.create>[0]);

  hooks.commands?.["view.preview"]?.();
  fakeEditor.hasFocus = false;
  hooks.commands?.["view.split"]?.();

  expect(focus).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
});

it("AC-R2-01: tolerates missing contentDOM when restoring focus after preview mode", () => {
  const workspace = document.querySelector<HTMLElement>("#workspace");
  const preview = document.querySelector<HTMLElement>("#preview");
  const editor = document.querySelector<HTMLElement>("#editor");
  if (workspace === null || preview === null || editor === null) {
    throw new Error("Missing view fixture");
  }
  const fakeEditor = {
    ...editorWithMeasure(editor),
    hasFocus: true,
  };
  const hooks = viewsFeature.create({
    editor: fakeEditor,
    preview,
    showStatus: vi.fn(),
    workspace,
  } as unknown as Parameters<typeof viewsFeature.create>[0]);

  hooks.commands?.["view.preview"]?.();
  fakeEditor.hasFocus = false;
  hooks.commands?.["view.split"]?.();

  expect(workspace.dataset["viewMode"]).toBe("split");
});

it("does not expose commands when the view controller cannot start", () => {
  document.querySelector("#divider")?.remove();

  expect(installViews().hooks.commands).toBeUndefined();
});

it("AC-R2-04: focus mode reports transition failures", async () => {
  const showStatus = vi.fn();
  const workspace = document.querySelector<HTMLElement>("#workspace");
  const preview = document.querySelector<HTMLElement>("#preview");
  const editor = document.querySelector<HTMLElement>("#editor");
  if (workspace === null || preview === null || editor === null) {
    throw new Error("Missing view fixture");
  }
  const hooks = viewsFeature.create({
    editor: editorWithMeasure(editor),
    preview,
    showStatus,
    workspace,
  } as unknown as Parameters<typeof viewsFeature.create>[0]);

  hooks.commands?.["view.focusMode"]?.();
  await vi.waitFor(() => expect(showStatus).toHaveBeenCalledOnce());

  expect(String(showStatus.mock.calls[0]?.[0]).toLowerCase()).toContain("fullscreen");
  Object.defineProperty(document.documentElement, "requestFullscreen", {
    configurable: true,
    value: async () => Promise.reject("denied"),
  });
  hooks.commands?.["view.focusMode"]?.();
  await vi.waitFor(() => expect(showStatus).toHaveBeenCalledTimes(2));
  expect(showStatus).toHaveBeenLastCalledWith("denied");
});

it("AC-R2-04: Escape leaves focus mode", async () => {
  const fullScreenDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
  const requestDescriptor = Object.getOwnPropertyDescriptor(
    document.documentElement,
    "requestFullscreen",
  );
  const exitDescriptor = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
  let fullScreenElement: Element | null = null;
  const exitFullscreen = vi.fn(async () => {
    fullScreenElement = null;
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => fullScreenElement,
  });
  Object.defineProperty(document.documentElement, "requestFullscreen", {
    configurable: true,
    value: async () => {
      fullScreenElement = document.documentElement;
    },
  });
  Object.defineProperty(document, "exitFullscreen", {
    configurable: true,
    value: exitFullscreen,
  });
  try {
    const { hooks } = installViews();
    hooks.commands?.["view.focusMode"]?.();
    await vi.waitFor(() => expect(document.body.classList.contains("focus-mode")).toBe(true));

    document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));

    await vi.waitFor(() => expect(document.body.classList.contains("focus-mode")).toBe(false));
    expect(exitFullscreen).toHaveBeenCalledOnce();
  } finally {
    if (fullScreenDescriptor === undefined) Reflect.deleteProperty(document, "fullscreenElement");
    else Object.defineProperty(document, "fullscreenElement", fullScreenDescriptor);
    if (requestDescriptor === undefined) {
      Reflect.deleteProperty(document.documentElement, "requestFullscreen");
    } else {
      Object.defineProperty(document.documentElement, "requestFullscreen", requestDescriptor);
    }
    if (exitDescriptor === undefined) Reflect.deleteProperty(document, "exitFullscreen");
    else Object.defineProperty(document, "exitFullscreen", exitDescriptor);
  }
});

it("AC-R2-04: uses native full-screen IPC when exposed on window.api", async () => {
  const apiDescriptor = Object.getOwnPropertyDescriptor(window, "api");
  const fullScreenListeners: Array<(message: { fullScreen: boolean }) => void> = [];
  const setFullScreen = vi.fn<Window["api"]["setFullScreen"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const onFullScreenChange = vi.fn<Window["api"]["onFullScreenChange"]>((listener) => {
    fullScreenListeners.push(listener);
    return () => undefined;
  });
  Object.defineProperty(window, "api", {
    configurable: true,
    value: { onFullScreenChange, setFullScreen },
  });
  try {
    const showStatus = vi.fn();
    const workspace = document.querySelector<HTMLElement>("#workspace");
    const preview = document.querySelector<HTMLElement>("#preview");
    const editor = document.querySelector<HTMLElement>("#editor");
    if (workspace === null || preview === null || editor === null) {
      throw new Error("Missing view fixture");
    }
    const hooks = viewsFeature.create({
      editor: editorWithMeasure(editor),
      preview,
      showStatus,
      workspace,
    } as unknown as Parameters<typeof viewsFeature.create>[0]);

    hooks.commands?.["view.focusMode"]?.();
    await vi.waitFor(() => expect(setFullScreen).toHaveBeenCalledWith({ fullScreen: true }));
    expect(document.body.classList.contains("focus-mode")).toBe(true);

    document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    await vi.waitFor(() => expect(document.body.classList.contains("focus-mode")).toBe(false));
    expect(setFullScreen).toHaveBeenLastCalledWith({ fullScreen: false });

    hooks.commands?.["view.focusMode"]?.();
    await vi.waitFor(() => expect(setFullScreen).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    await Promise.resolve();
    expect(document.body.classList.contains("focus-mode")).toBe(true);
    fullScreenListeners[0]?.({ fullScreen: false });
    expect(document.body.classList.contains("focus-mode")).toBe(false);

    setFullScreen.mockResolvedValueOnce({
      ok: false,
      error: {
        code: "BAD_REQUEST",
        messageKey: "request.invalid",
        params: {},
        retryable: false,
      },
    });
    hooks.commands?.["view.focusMode"]?.();
    await vi.waitFor(() => expect(showStatus).toHaveBeenCalledOnce());
    expect(document.body.classList.contains("focus-mode")).toBe(false);
  } finally {
    if (apiDescriptor === undefined) Reflect.deleteProperty(window, "api");
    else Object.defineProperty(window, "api", apiDescriptor);
  }
});

it.each([
  { key: "ArrowDown", focused: true },
  { key: "Escape", focused: false },
])("leaves $key available when focus mode is $focused and the shortcut does not apply", ({ key, focused }) => {
  installViews();
  document.body.classList.toggle("focus-mode", focused);
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key });

  expect(document.dispatchEvent(event)).toBe(true);
  expect(document.body.classList.contains("focus-mode")).toBe(focused);
});

it("keeps the newly activated document position after revealing without ResizeObserver", async () => {
  vi.stubGlobal("ResizeObserver", undefined);
  const { hooks, editor } = installViews();
  Object.defineProperty(editor, "clientWidth", { value: 964 });
  editor.scrollTop = 700;
  hooks.commands?.["view.preview"]?.();
  editor.scrollTop = 0;
  hooks.commands?.["view.split"]?.();
  runFrame(0);
  runFrame(16);
  const next = { scrollTop: 240 } as Parameters<NonNullable<typeof hooks.documentActivated>>[0];

  hooks.documentActivated?.(next);
  await finishEditorMeasure();
  runFrame(32);

  expect(editor.scrollTop).toBe(240);
});

it.each(["layout", "wheel", "new-scroll"] as const)(
  "guards one trailing CodeMirror adjustment after correcting a reveal (%s)",
  async (change) => {
    const { editor } = installVisibleEditor();
    for (const measure of measures.splice(0)) measure();
    editor.scrollTop += 291;
    await Promise.resolve();
    expect(editor.scrollTop).toBe(29_567);

    if (change === "new-scroll") editor.scrollTop = 20_000;
    for (const measure of measures.splice(0)) measure();
    if (change === "wheel") editor.dispatchEvent(new WheelEvent("wheel", { deltaY: -300 }));
    editor.scrollTop = change === "layout" ? 29_858 : 20_000;
    await Promise.resolve();

    expect(editor.scrollTop).toBe(change === "layout" ? 29_567 : 20_000);
    expect(measures).toHaveLength(0);
  },
);

it.each([false, true])(
  "follows a late width correction once even after an earlier correction (%s)",
  async (correctFirst) => {
    const { editor, resize } = installVisibleEditor();
    if (correctFirst) editor.scrollTop += 291;
    await finishEditorMeasure();
    if (correctFirst) await finishEditorMeasure();
    expect(measures).toHaveLength(0);

    resize(474);
    editor.scrollTop += 291;
    await finishEditorMeasure();
    expect(editor.scrollTop).toBe(29_567);

    for (const measure of measures.splice(0)) measure();
    editor.scrollTop += 291;
    await Promise.resolve();
    expect(editor.scrollTop).toBe(29_567);
    expect(measures).toHaveLength(0);
  },
);
