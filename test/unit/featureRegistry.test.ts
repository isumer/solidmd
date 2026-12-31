// @vitest-environment jsdom
/// <reference types="vite/client" />

import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createDocumentRecord } from "../../src/renderer/core/document";
import { DocumentReplication } from "../../src/renderer/core/replication";
import type { FeatureRegistration } from "../../src/renderer/editor/featureWiring";
import { deferDocumentCommand, deferFeature } from "../../src/renderer/features/deferFeature";

const markedText = [
  "<<<<<<< left",
  "left",
  "=======",
  "right",
  ">>>>>>> right",
  "",
].join("\n");

const chooseWorkspaceRoot = vi.fn<Window["api"]["chooseWorkspaceRoot"]>(
  async () => ({ ok: true, value: null }),
);

beforeAll(() => {
  Object.defineProperty(window, "api", {
    configurable: true,
    value: { chooseWorkspaceRoot } as unknown as Window["api"],
  });
});

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  chooseWorkspaceRoot.mockClear();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

class FeatureWorker {
  static readonly instances: FeatureWorker[] = [];
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor() {
    FeatureWorker.instances.push(this);
  }

  postMessage = vi.fn();

  terminate(): void {}
}

function createElements() {
  const workspace = document.createElement("main");
  const editorHost = document.createElement("div");
  editorHost.id = "editor";
  const preview = document.createElement("div");
  preview.id = "preview";
  const sidebarIds = [
    ["workspace-empty", "p"],
    ["workspace-filter", "input"],
    ["workspace-open", "button"],
    ["workspace-title", "h2"],
    ["workspace-tree", "div"],
  ] as const;
  workspace.append(editorHost, preview);
  for (const [id, tag] of sidebarIds) {
    const element = document.createElement(tag);
    element.id = id;
    workspace.append(element);
  }
  document.body.append(workspace);
  return { editorHost, preview, workspace };
}

async function createHarness(active = true, present = true, missingTree = false, installMerge = true) {
  const { featureEditorExtensions, installFeatures } = await import(
    "../../src/renderer/features/registry"
  );
  const elements = createElements();
  if (missingTree) {
    globalThis.document.querySelector("#workspace-tree")?.remove();
  }
  const editor = new EditorView({
    parent: elements.editorHost,
    state: EditorState.create({ doc: markedText, extensions: featureEditorExtensions }),
  });
  views.push(editor);
  const showStatus = vi.fn();
  const document = createDocumentRecord({
    replication: new DocumentReplication(),
    savedText: Text.of(markedText.split("\n")),
    state: editor.state,
  });
  const documents: (typeof document)[] = [];
  const installed = installFeatures({
    ...elements,
    documents: () => documents,
    editor,
    hasDocument: (documentId) => present && documentId === document.id,
    isActive: (candidate) => active && candidate === document,
    openDocument: vi.fn(async () => undefined),
    showStatus,
  });
  const { mergeFeature } = await import("../../src/renderer/features/merge/wiring");
  if (installMerge) installed.installDeferred(mergeFeature);
  documents.push(document);
  const compare = deferFeature(
    () => import("../../src/renderer/features/compare/wiring").then(({ compareFeature }) => compareFeature),
    installed,
  );
  return { compare, document, documents, editor, installed, showStatus, ...elements };
}

function secondDocument() {
  return createDocumentRecord({
    replication: new DocumentReplication(),
    savedText: Text.of(["right"]),
    state: EditorState.create({ doc: "right" }),
  });
}

function pendingFeature() {
  let resolve: ((value: FeatureRegistration) => void) | undefined;
  const promise = new Promise<FeatureRegistration>((done) => { resolve = done; });
  if (!resolve) throw new Error("Missing import resolver");
  return { promise, resolve };
}

describe("renderer feature registry", () => {
  it("composes each feature extension and HTML rewrite", async () => {
    const { featureEditorExtensions, rewriteFeatureHtml } = await import(
      "../../src/renderer/features/registry"
    );
    expect(featureEditorExtensions.length).toBeGreaterThan(0);
    expect(rewriteFeatureHtml('<img src="asset.png">', {
      grant: "Grant_1",
      windowId: 7,
    })).toBe('<img src="doc-asset://7/Grant_1/asset.png">');
  });

  it("forwards lifecycle events to each registered feature", async () => {
    const harness = await createHarness();
    harness.installed.start();
    harness.installed.documentCreated(harness.document, markedText);
    harness.document.state = harness.editor.state;
    harness.installed.documentActivated(harness.document);
    harness.installed.documentStateChanged(harness.document.id, harness.editor.state);

    expect(document.querySelector('[data-testid="merge-view"]')).not.toBeNull();
    const open = document.querySelector<HTMLButtonElement>("#workspace-open");
    expect(open).not.toBeNull();
    open?.click();
    await vi.waitFor(() => expect(chooseWorkspaceRoot).toHaveBeenCalledOnce());

    harness.installed.documentRemoved(harness.document.id);
    expect(document.querySelector('[data-testid="merge-view"]')).toBeNull();
  });

  it("dispatches a registered feature command", async () => {
    vi.stubGlobal("Worker", FeatureWorker);
    const harness = await createHarness();

    await harness.compare.run("file.compareOpen");

    expect(harness.showStatus).toHaveBeenCalledWith(
      "Open two files before you compare them.",
    );
  });

  it("loads one compare controller for repeated commands", async () => {
    vi.stubGlobal("Worker", FeatureWorker);
    FeatureWorker.instances.length = 0;
    const harness = await createHarness();
    harness.documents.push(createDocumentRecord({
      replication: new DocumentReplication(),
      savedText: Text.of(["right"]),
      state: EditorState.create({ doc: "right" }),
    }));

    await harness.compare.run("file.compareOpen");
    await harness.compare.run("file.compareOpen");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="compare-view"]')).not.toBeNull();
    });
    await harness.compare.run("file.compareOpen");

    expect(FeatureWorker.instances).toHaveLength(1);
  });

  it.each(["file.compareOpen", "file.mergeOpen"] as const)(
    "%s reports missing documents even if another tab opens immediately",
    async (command) => {
      const harness = await createHarness();
      const run = vi.fn(async () => undefined);
      const open = deferDocumentCommand({ run }, command, {
        active: () => harness.document,
        documents: () => harness.documents,
        showStatus: harness.showStatus,
      });
      const first = open();
      harness.documents.push(secondDocument());
      await first;
      expect(run).not.toHaveBeenCalled();
      expect(harness.showStatus).toHaveBeenCalledExactlyOnceWith(command === "file.compareOpen"
        ? "Open two files before you compare them."
        : "Open two files. Select the left file, then start merge.");
      expect(harness.workspace.classList.contains("compare-open")).toBe(false);
    },
  );

  it.each([
    ["file.compareOpen", "close"],
    ["file.compareOpen", "switch"],
    ["file.mergeOpen", "close"],
    ["file.mergeOpen", "switch"],
  ] as const)("%s discards the first command after a tab %s during import", async (command, change) => {
    const harness = await createHarness();
    const right = secondDocument();
    harness.documents.push(right);
    let active = harness.document;
    const invoked = vi.fn();
    const pending = pendingFeature();
    const feature = deferFeature(() => pending.promise, harness.installed);
    const open = deferDocumentCommand(feature, command, {
      active: () => active,
      documents: () => harness.documents,
      showStatus: harness.showStatus,
    });

    const first = open();
    if (change === "switch") active = right;
    else harness.documents.pop();
    pending.resolve({ editorExtensions: [], create: () => ({ commands: { [command]: invoked } }) });

    await first;
    expect(invoked).not.toHaveBeenCalled();
  });

  it("waits for the first Compare command and opens the unchanged pair once", async () => {
    vi.stubGlobal("Worker", FeatureWorker);
    FeatureWorker.instances.length = 0;
    const harness = await createHarness();
    harness.documents.push(secondDocument());
    const { compareFeature } = await import("../../src/renderer/features/compare/wiring");
    const pending = pendingFeature();
    const importer = vi.fn(() => pending.promise);
    const feature = deferFeature(importer, harness.installed);
    const open = deferDocumentCommand(feature, "file.compareOpen", {
      active: () => harness.document,
      documents: () => harness.documents,
      showStatus: harness.showStatus,
    });
    const first = open();
    const second = feature.load();

    expect(harness.workspace.classList.contains("compare-open")).toBe(false);
    expect(importer).toHaveBeenCalledOnce();
    pending.resolve(compareFeature);
    await Promise.all([first, second]);
    expect(harness.workspace.classList.contains("compare-open")).toBe(true);
    expect(FeatureWorker.instances).toHaveLength(1);
    expect(FeatureWorker.instances[0]?.postMessage).toHaveBeenCalledOnce();
  });

  it("reports a failed Compare import without dispatch and permits a later load", async () => {
    vi.stubGlobal("Worker", FeatureWorker);
    FeatureWorker.instances.length = 0;
    const harness = await createHarness();
    harness.documents.push(secondDocument());
    const { compareFeature } = await import("../../src/renderer/features/compare/wiring");
    const error = new Error("Compare chunk unavailable");
    const importer = vi.fn<() => Promise<typeof compareFeature>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(compareFeature);
    const feature = deferFeature(importer, harness.installed);
    const open = deferDocumentCommand(feature, "file.compareOpen", {
      active: () => harness.document,
      documents: () => harness.documents,
      showStatus: harness.showStatus,
    });

    await expect(open()).rejects.toBe(error);
    expect(FeatureWorker.instances).toHaveLength(0);
    expect(harness.workspace.classList.contains("compare-open")).toBe(false);

    await open();
    expect(importer).toHaveBeenCalledTimes(2);
    expect(harness.workspace.classList.contains("compare-open")).toBe(true);
    expect(FeatureWorker.instances[0]?.postMessage).toHaveBeenCalledOnce();
  });

  it("ignores an unknown feature command", async () => {
    const harness = await createHarness();

    harness.installed.runCommand("unknown");

    expect(harness.showStatus).not.toHaveBeenCalled();
  });

  it("updates an inactive document without changing the active editor", async () => {
    const harness = await createHarness(false);
    const activeState = harness.editor.state;

    harness.installed.documentCreated(harness.document, markedText);

    expect(harness.editor.state).toBe(activeState);
    expect(harness.document.state.doc.toString()).toBe("left\n");
  });

  it("ignores merge detection after the document is removed", async () => {
    const harness = await createHarness(true, false);
    const documentState = harness.document.state;

    harness.installed.documentCreated(harness.document, markedText);

    expect(harness.document.state).toBe(documentState);
    expect(document.querySelector('[data-testid="merge-view"]')).toBeNull();
  });

  it("does not install stale merge detection after the source changes", async () => {
    const harness = await createHarness();
    harness.document.state = harness.document.state.update({
      changes: { from: 0, to: harness.document.state.doc.length, insert: "changed" },
    }).state;

    harness.installed.documentCreated(harness.document, markedText);

    expect(harness.document.state.doc.toString()).toBe("changed");
    expect(document.querySelector('[data-testid="merge-view"]')).toBeNull();
  });

  it("names a missing workspace element during feature installation", async () => {
    await expect(createHarness(true, true, true)).rejects.toThrow(
      "Missing required element: #workspace-tree",
    );
  });
});

describe("deferred Merge detection", () => {
  it.each(["unchanged", "plain-at-open", "changed", "closed"] as const)(
    "uses opening markers only for a live, unchanged document (%s)",
    async (scenario) => {
      const harness = await createHarness(false, true, false, false);
      const { mergeFeature } = await import("../../src/renderer/features/merge/wiring");
      const pending = pendingFeature();
      const feature = deferFeature(() => pending.promise, harness.installed);
      const source = scenario === "plain-at-open" ? "plain" : markedText;
      const replaceText = (text: string) => {
        const { state } = harness.document;
        harness.document.state = state.update({
          changes: { from: 0, to: state.doc.length, insert: text },
        }).state;
      };
      replaceText(source);
      harness.installed.documentCreated(harness.document, source);
      const load = feature.load();
      if (scenario === "plain-at-open") replaceText(markedText);
      if (scenario === "changed") replaceText(markedText.replace("left\n", "changed\n"));
      const before = harness.document.state;
      if (scenario === "closed") {
        harness.documents.pop();
        harness.installed.documentRemoved(harness.document.id);
      }
      pending.resolve(mergeFeature);

      await load;
      if (scenario === "unchanged") {
        expect(harness.document.state.doc.toString()).toBe("left\n");
        const detected = harness.document.state;
        harness.installed.installDeferred(mergeFeature);
        expect(harness.document.state).toBe(detected);
      } else {
        expect(harness.document.state).toBe(before);
      }
    },
  );

  it("retains opening markers across a failed import and processes them on retry", async () => {
    const harness = await createHarness(false, true, false, false);
    const { mergeFeature } = await import("../../src/renderer/features/merge/wiring");
    const error = new Error("Merge chunk unavailable");
    const importer = vi.fn<() => Promise<FeatureRegistration>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(mergeFeature);
    const feature = deferFeature(importer, harness.installed);
    harness.installed.documentCreated(harness.document, markedText);

    await expect(feature.load()).rejects.toBe(error);
    expect(harness.document.state.doc.toString()).toBe(markedText);
    await feature.load();
    expect(importer).toHaveBeenCalledTimes(2);
    expect(harness.document.state.doc.toString()).toBe("left\n");
  });
});
