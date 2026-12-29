/* eslint-disable max-lines -- Application composition stays in one entry module. */
import { Text, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

import type { Result } from "../shared/ipc/result";
import { parseHexColor, relativeLuminance } from "../shared/settings/appearance";
import { formatMessage } from "./core/messages";
import { DraftScheduler } from "./core/draftScheduler";
import {
  createDocumentRecord,
  createDocumentState,
  documentTitle,
  isDocumentDirty,
  messageParams,
  type DocumentRecord,
} from "./core/document";
import { DocumentRegistry } from "./core/documentRegistry";
import { FrameCoalescer } from "./core/frameCoalescer";
import {
  DocumentReplication,
} from "./core/replication";
import {
  createEditor,
  createEditorState,
  setEditorDarkTheme,
  type EditorCallbacks,
} from "./editor/editor";
import type {
  FeatureContext,
  FeatureHooks,
  FeatureRegistration,
  InstalledFeatures,
} from "./editor/featureWiring";
import { markerMergeExtension } from "./editor/markerMergeState";
import {
  applyBackgrounds,
  resetToThemeDefaults,
  resolveSystemTheme,
  watchSystemTheme,
  type ResolvedTheme,
} from "./features/background/background";
import { beginStartup } from "./features/background/startup";
import {
  installFeatureRegistrations,
  rewriteFeatureHtmlWith,
} from "./features/installer";
import { previewFeature } from "./features/preview/wiring";
import { viewsFeature } from "./features/views/wiring";
import renderWorkerUrl from "./workers/render/render.worker.ts?worker&url";
import {
  attachDocument,
  clearDraft,
  detachDocument,
  loadSettings,
  onOpenRequest,
  onSessionCloseRequest,
  readyForOpenRequests,
  sendChanges,
  toggleFullScreen,
} from "./platform/api";
import { DocumentClosePrompt } from "./tabs/closePrompt";
import { DocumentCommands } from "./tabs/documentCommands";
import { DocumentLifecycle } from "./tabs/documentLifecycle";
import { RenderController } from "./tabs/renderController";
import { TabStrip } from "./tabs/tabStrip";
import "./styles.css";

const startupMarks = new Set<string>();

function markStartup(name: string): void {
  if (startupMarks.has(name)) return;
  startupMarks.add(name);
  performance.mark(name);
}

markStartup("renderer-script-start");

function requiredElement<T extends HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Missing required element: ${selector}`);
  }
  return element;
}

const editorHost = requiredElement<HTMLElement>("#editor");
const workspace = requiredElement<HTMLElement>("#workspace");
const preview = requiredElement<HTMLElement>("#preview");
const previewError = requiredElement<HTMLElement>("#preview-error");
const status = requiredElement<HTMLElement>("#status");
const tabsHost = requiredElement<HTMLElement>("#tabs");
const closePrompt = requiredElement<HTMLElement>("#close-prompt");
const closePromptMessage = requiredElement<HTMLElement>("#close-prompt-message");
const documentState = createDocumentState();
const registry = new DocumentRegistry();
let activeDocument: DocumentRecord | null = null;
let windowId: number | null = null;
let statusFromPreview = false;
let editor: EditorView;
let lifecycle: DocumentLifecycle;
let documentCommands: DocumentCommands | null = null;
let installedFeatures: InstalledFeatures;
let firstEditQueued = false;

function showStatus(message = ""): void {
  statusFromPreview = false;
  status.textContent = message;
}

// A successful render clears only the preview's own error, never a file failure.
function showPreviewStatus(message = ""): void {
  if (message || statusFromPreview) {
    status.textContent = message;
    statusFromPreview = message !== "";
  }
}

function showPreviewError(message = ""): void {
  previewError.textContent = message;
  previewError.hidden = message === "";
}

function updateTitle(): void {
  document.title = documentTitle(documentState);
}

function syncDocumentState(document: DocumentRecord): void {
  documentState.currentGrant = document.grant;
  documentState.currentName = document.name;
  documentState.saved = document.saved.text;
  documentState.dirty = document.dirty;
}

function syncDirty(document: DocumentRecord): void {
  tabStrip.update(document);
  if (document !== activeDocument) {
    return;
  }
  syncDocumentState(document);
  updateTitle();
}

const coreRegistrations: readonly FeatureRegistration[] = [
  previewFeature,
  viewsFeature,
];
const featureEditorExtensions = [markerMergeExtension];
let renderStarted = false;

interface DeferredFeature {
  load(): Promise<FeatureHooks | null>;
  readonly hooks: FeatureHooks | null;
}

function createDeferredFeature(
  loadRegistration: () => Promise<FeatureRegistration>,
  context: FeatureContext,
): DeferredFeature {
  let hooks: FeatureHooks | null = null;
  let pending: Promise<FeatureHooks | null> | null = null;
  const load = (): Promise<FeatureHooks | null> => {
    if (hooks !== null) {
      return Promise.resolve(hooks);
    }
    if (pending === null) {
      pending = loadRegistration()
        .then((registration) => {
          const created = registration.create(context);
          created.start?.();
          hooks = created;
          return created;
        })
        .catch((error: unknown) => {
          pending = null;
          throw error;
        });
    }
    return pending;
  };
  return {
    load,
    get hooks() {
      return hooks;
    },
  };
}

function wireWorkspaceTrigger(workspaceLoader: DeferredFeature): void {
  const openButton = document.querySelector<HTMLButtonElement>("#workspace-open");
  openButton?.addEventListener("click", (event) => {
    if (workspaceLoader.hooks !== null) {
      return;
    }
    event.stopImmediatePropagation();
    void workspaceLoader.load()
      .then(() => openButton.click())
      .catch(showUnexpectedError);
  }, true);
}

function replayMergeDocument(
  merge: DeferredFeature,
  context: FeatureContext,
  document: DocumentRecord,
  source: string,
): void {
  void merge.load().then((hooks) => {
    if (hooks !== null && context.hasDocument(document.id)) {
      hooks.documentCreated?.(document, source);
      if (context.isActive(document)) {
        hooks.documentActivated?.(document);
      }
    }
  }).catch(showUnexpectedError);
}

function installRendererFeatures(context: FeatureContext): InstalledFeatures {
  const core = installFeatureRegistrations(coreRegistrations, context);
  const compare = createDeferredFeature(
    () => import("./features/compare/wiring").then((module) => module.compareFeature),
    context,
  );
  const merge = createDeferredFeature(
    () => import("./features/merge/wiring").then((module) => module.mergeFeature),
    context,
  );
  const workspaceLoader = createDeferredFeature(
    () => import("./features/workspace/workspaceSidebar").then((module) => module.workspaceFeature),
    context,
  );
  const deferredList = [compare, merge, workspaceLoader] as const;
  const deferredCommands: Readonly<Record<string, DeferredFeature>> = {
    "file.compareOpen": compare,
    "file.mergeOpen": merge,
  };
  wireWorkspaceTrigger(workspaceLoader);

  return {
    start: () => {
      core.start();
    },
    documentActivated: (document) => {
      core.documentActivated(document);
      for (const deferred of deferredList) deferred.hooks?.documentActivated?.(document);
    },
    documentCreated: (document, source) => {
      core.documentCreated(document, source);
      for (const deferred of deferredList) deferred.hooks?.documentCreated?.(document, source);
      if (merge.hooks === null && source.includes("<<<<<<<")) {
        replayMergeDocument(merge, context, document, source);
      }
    },
    documentRemoved: (documentId) => {
      core.documentRemoved(documentId);
      for (const deferred of deferredList) deferred.hooks?.documentRemoved?.(documentId);
    },
    documentStateChanged: (documentId, state) => {
      core.documentStateChanged(documentId, state);
      for (const deferred of deferredList) deferred.hooks?.documentStateChanged?.(documentId, state);
    },
    runCommand: (commandId) => {
      const deferred = deferredCommands[commandId];
      if (deferred === undefined) {
        core.runCommand(commandId);
        return;
      }
      if (deferred.hooks !== null) {
        deferred.hooks.commands?.[commandId]?.();
        return;
      }
      void deferred.load()
        .then((hooks) => hooks?.commands?.[commandId]?.())
        .catch(showUnexpectedError);
    },
  };
}

function ensureRenderStarted(): void {
  if (renderStarted) {
    return;
  }
  renderStarted = true;
  renderController.start();
  markStartup("render-started");
}

const renderController = new RenderController({
  current: () => activeDocument,
  preview,
  restartMessage: formatMessage("preview.workerRestarted", {}),
  rewriteHtml: (html) => rewriteFeatureHtmlWith(coreRegistrations, html, {
    windowId,
    grant: activeDocument?.grant ?? null,
  }),
  showError: showPreviewError,
  showStatus: showPreviewStatus,
  workerUrl: new URL(renderWorkerUrl, window.location.href),
});

let renderFrame = 0;
let renderPending = false;

function scheduleRender(): void {
  if (renderFrame !== 0) {
    renderPending = true;
    return;
  }
  renderController.schedule();
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    if (renderPending) {
      renderPending = false;
      scheduleRender();
    }
  });
}

const callbacks: EditorCallbacks = {
  onDocumentChanged: () => {
    const document = activeDocument;
    if (document) {
      // Every update, including a selection change, is the tab's view state.
      document.state = editor.state;
      document.scrollTop = editor.scrollDOM.scrollTop;
    }
    scheduleRender();
    if (document) {
      dirtyFrame.changed(document);
    }
  },
  onChanges: (changes, state) => {
    const document = activeDocument;
    if (!document) {
      return;
    }
    document.state = state;
    const message = document.replication.changed(changes);
    sendChanges(message);
    renderController.change(message);
    if (!firstEditQueued) {
      firstEditQueued = true;
      markStartup("first-edit-start");
      requestAnimationFrame(() => {
        window.setTimeout(() => {
          markStartup("first-edit-painted");
        }, 0);
      });
    }
  },
  onStateChanged: (state) => {
    documentCommands?.refresh();
    installedFeatures.documentStateChanged(activeDocument?.id ?? null, state);
  },
};

editor = createEditor(editorHost, documentState, callbacks);
markStartup("editor-mounted");
installedFeatures = installRendererFeatures({
  documents: () => registry.all(),
  editorHost,
  preview,
  workspace,
  editor,
  hasDocument: (documentId) => registry.get(documentId) !== undefined,
  isActive: (document) => activeDocument === document,
  openDocument: (reference) => lifecycle.openReference(reference),
  showStatus,
});
markStartup("features-installed");

const drafts = new DraftScheduler({
  onDraft: (docId) => lifecycle.sendDraft(docId),
});

// Dirty state runs after paint when the renderer has idle time.
const dirtyFrame = new FrameCoalescer<DocumentRecord>({
  requestFrame: (callback) => {
    requestAnimationFrame(() => window.requestIdleCallback(() => callback(), {
      timeout: 32,
    }));
  },
  apply: (document) => {
    performance.mark("dirty-state-start");
    if (registry.get(document.id)) {
      document.dirty = isDocumentDirty(document);
      if (document.dirty) {
        drafts.documentChanged(document.id, document.state.doc.length);
      } else {
        drafts.documentSaved(document.id);
      }
      syncDirty(document);
    }
    performance.mark("dirty-state-end");
  },
});

const prompt = new DocumentClosePrompt(closePrompt, closePromptMessage);
const tabStrip = new TabStrip({
  active: () => activeDocument,
  close: (document) => {
    void lifecycle.closeTab(document).catch(showUnexpectedError);
  },
  documents: () => registry.all(),
  host: tabsHost,
  select: (document) => activateDocument(document),
});

function activateDocument(document: DocumentRecord): void {
  if (activeDocument === document) {
    editor.focus();
    return;
  }
  if (activeDocument) {
    activeDocument.state = editor.state;
    activeDocument.scrollTop = editor.scrollDOM.scrollTop;
  }
  activeDocument = document;
  documentState.applyingDocument = true;
  editor.setState(document.state);
  documentState.applyingDocument = false;
  if (document.grant !== null) {
    markStartup("file-text-shown");
  }
  syncDocumentState(document);
  editor.scrollDOM.scrollTop = document.scrollTop;
  requestAnimationFrame(() => {
    if (activeDocument === document) {
      editor.scrollDOM.scrollTop = document.scrollTop;
    }
  });
  updateTitle();
  tabStrip.render();
  showPreviewError();
  ensureRenderStarted();
  renderController.activate(document);
  installedFeatures.documentActivated(document);
  editor.focus();
  if (document.grant !== null) {
    markStartup("editor-editable");
  }
}

function newDocument(input: {
  canonicalPath: string | null;
  grant: string | null;
  name: string | null;
  savedText: string;
  text: string;
}): DocumentRecord {
  const replication = new DocumentReplication();
  const version = replication.current();
  // Without "\r" the editor splits lines like split("\n") and its text equals
  // the input. The render worker then gets the text before the editor state
  // exists and splits its copy while this thread builds the state.
  const isLineFeedOnly = !input.text.includes("\r");
  if (isLineFeedOnly) {
    renderController.attachVersion(version, input.text);
  }
  const state = createEditorState(
    input.text,
    documentState,
    callbacks,
    featureEditorExtensions,
  );
  const document = createDocumentRecord({
    canonicalPath: input.canonicalPath,
    grant: input.grant,
    name: input.name,
    replication,
    // A freshly opened file shares the editor's Text: no second split, and
    // the dirty check compares one object instead of every line.
    savedText: isLineFeedOnly && input.savedText === input.text
      ? state.doc
      : Text.of(input.savedText.split("\n")),
    state,
  });
  registry.add(document);
  const text = isLineFeedOnly ? input.text : state.doc.toString();
  if (!isLineFeedOnly) {
    renderController.attach(document, text);
  }
  window.setTimeout(() => installedFeatures?.documentCreated(document, text), 0);
  void attachDocument({ ...version, text }).then((result) => {
    valueOrStatus(result, document.name);
  }).catch(showUnexpectedError);
  return document;
}

function createUntitled(): DocumentRecord {
  return newDocument({
    canonicalPath: null,
    grant: null,
    name: null,
    savedText: "",
    text: "",
  });
}

function removePristineUntitled(): void {
  if (registry.size <= 1) {
    return;
  }
  const untouched = registry.all().find((document) =>
    document.grant === null && !document.dirty && document.state.doc.length === 0);
  if (untouched) {
    removeDocument(untouched);
  }
}

function valueOrStatus<T>(
  result: Result<T>,
  fileName: string | null = null,
): T | undefined {
  if (!result.ok) {
    showStatus(formatMessage(
      result.error.messageKey,
      messageParams(result.error.params, fileName),
    ));
    return undefined;
  }
  return result.value;
}

function showUnexpectedError(error: unknown): void {
  showStatus(error instanceof Error ? error.message : String(error));
}

function removeDocument(document: DocumentRecord): void {
  if (!registry.get(document.id)) {
    return;
  }
  const ordered = registry.all();
  const index = ordered.indexOf(document);
  registry.remove(document.id);
  installedFeatures.documentRemoved(document.id);
  dirtyFrame.forget(document.id);
  detachDocument({ docId: document.id });
  renderController.detach(document.id);
  drafts.documentSaved(document.id);
  clearDraft({ docId: document.id });
  if (document.grant) {
    void lifecycle.releaseGrant(document.grant);
  }
  if (document === activeDocument) {
    activeDocument = null;
    const remaining = registry.all();
    const next = remaining[Math.max(0, index - 1)] ?? remaining[0] ?? null;
    if (next) {
      activateDocument(next);
    } else {
      preview.replaceChildren();
      documentState.applyingDocument = true;
      editor.setState(createEditorState(
        "",
        documentState,
        callbacks,
        featureEditorExtensions,
      ));
      documentState.applyingDocument = false;
      documentState.currentGrant = null;
      documentState.currentName = null;
      documentState.saved = Text.empty;
      documentState.dirty = false;
      updateTitle();
      tabStrip.render();
    }
  } else {
    tabStrip.render();
  }
}

lifecycle = new DocumentLifecycle({
  active: () => activeDocument,
  activate: activateDocument,
  drafts,
  flushDirty: () => dirtyFrame.flush(),
  newDocument,
  prompt,
  registry,
  remove: removeDocument,
  removePristineUntitled,
  showStatus,
  syncDirty,
});
documentCommands = new DocumentCommands({
  compare: () => installedFeatures.runCommand("file.compareOpen"),
  editor,
  featureCommand: (commandId) => installedFeatures.runCommand(commandId),
  onError: showUnexpectedError,
  onResult: (result) => {
    valueOrStatus(result);
  },
  open: () => lifecycle.open(),
  merge: () => installedFeatures.runCommand("file.mergeOpen"),
  save: (saveAs) => lifecycle.saveActive(saveAs),
  toggleFullScreen: async () => {
    valueOrStatus(await toggleFullScreen());
  },
});

let startupOpenPromise: Promise<void> | null = null;
let startupOpenCompleted = false;

onOpenRequest((request) => {
  if (!startupOpenCompleted && request.ok) {
    const opening = lifecycle.openReference(request.value).catch(showUnexpectedError);
    startupOpenPromise = startupOpenPromise
      ? startupOpenPromise.then(() => opening)
      : opening;
    return;
  }
  lifecycle.handleOpenRequest(request);
});
onSessionCloseRequest((request) => {
  void lifecycle.handleSessionClose(request).catch(showUnexpectedError);
});

window.addEventListener("dragover", (event) => {
  event.preventDefault();
});
window.addEventListener("drop", (event) => {
  event.preventDefault();
});

async function loadBackgroundSettings(): Promise<void> {
  const settingsResult = await loadSettings();
  const applyTheme = (theme: ResolvedTheme): void => {
    const editorText = settingsResult.ok
      ? applyBackgrounds(
        { editor: settingsResult.value.editor.background, preview: settingsResult.value.preview.background },
        theme,
      )
      : resetToThemeDefaults(theme);
    const colour = parseHexColor(editorText);
    setEditorDarkTheme(editor, colour !== null && relativeLuminance(colour) > 0.5);
  };
  applyTheme(resolveSystemTheme());
  watchSystemTheme(applyTheme);
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

async function initialize(): Promise<void> {
  for (const action of ["cancel", "discard", "save"] as const) {
    const button = closePrompt.querySelector<HTMLButtonElement>(
      `[data-action="${action}"]`,
    );
    if (button) {
      button.textContent = formatMessage(`close.${action}`, {});
    }
  }
  installedFeatures.start();
  markStartup("features-started");
  let startupSettled: Promise<unknown> = Promise.resolve();
  const readyRequest = beginStartup({
    openInitialDocument: () => undefined,
    requestOpenRequests: readyForOpenRequests,
    loadSettings: async () => {
      await startupSettled.catch(() => undefined);
      if (startupOpenPromise === null) {
        await nextMacrotask();
      }
      if (startupOpenPromise !== null) {
        await startupOpenPromise;
      }
      await loadBackgroundSettings();
      markStartup("settings-done");
    },
    showError: showUnexpectedError,
  });
  startupSettled = readyRequest;
  try {
    const ready = valueOrStatus(await readyRequest);
    markStartup("open-requests-ready-resolved");
    if (ready) {
      windowId = ready.windowId;
      documentState.productName = ready.productName;
      updateTitle();
      if (startupOpenPromise === null) {
        // Yield one macrotask so any open-request event queued alongside the ready reply lands first.
        await nextMacrotask();
      }
      if (startupOpenPromise !== null) {
        await startupOpenPromise;
        startupOpenCompleted = true;
        await nextMacrotask();
      } else {
        startupOpenCompleted = true;
      }
      const recovered = await lifecycle.recover();
      markStartup("recover-done");
      if (!recovered) {
        await lifecycle.restoreSession();
        markStartup("restore-session-done");
      }
      if (registry.size === 0) {
        const untitled = createUntitled();
        activateDocument(untitled);
        updateTitle();
      }
      if (ready.notice) {
        showStatus(ready.notice);
      }
    }
  } catch (error) {
    showStatus(error instanceof Error ? error.message : String(error));
  }
}

void initialize().catch(showUnexpectedError);
