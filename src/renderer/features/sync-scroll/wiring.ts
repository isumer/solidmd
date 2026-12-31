import type { FeatureRegistration } from "../../editor/featureWiring";
import {
  captureEditorAnchor,
  editorScrollAnchorUpdates,
  observeEditorScrollAnchor,
} from "../../editor/scrollAnchor";
import { SyncScrollController } from "./controller";

const secondDocumentClass = "has-document-view-two";

function watchPreviewVisibility(workspace: HTMLElement, changed: () => void) {
  const deliver = (records: readonly MutationRecord[]): void => {
    if (records.length === 0) return;
    const hidden = workspace.classList.contains(secondDocumentClass);
    // An intermediate hide still invalidates pending work if split returns
    // before the attribute observer delivers the batch.
    if (records.some(({ oldValue }) => (oldValue?.split(/\s+/u).includes(secondDocumentClass) ?? false) !== hidden)) {
      changed();
    }
  };
  const observer = new MutationObserver(deliver);
  observer.observe(workspace, { attributes: true, attributeFilter: ["class"], attributeOldValue: true });
  return {
    flush: () => deliver(observer.takeRecords()),
    disconnect: () => observer.disconnect(),
  };
}

export const syncScrollFeature: FeatureRegistration = {
  editorExtensions: [editorScrollAnchorUpdates],
  create(context) {
    const controller = new SyncScrollController({
      blockLine: context.previewBlockLine ?? ((element) => Number(element.dataset["line"] ?? "0")),
      editorScroll: context.editor.scrollDOM,
      captureEditorAnchor: () => captureEditorAnchor(context.editor),
      getResizeEpoch: () => context.workspace.dataset["resizeEpoch"],
      isActive: () => context.workspace.dataset["viewMode"] === "split",
      preview: context.preview,
      previewVisibility: {
        isHidden: () => context.workspace.classList.contains(secondDocumentClass),
        observe: (changed) => watchPreviewVisibility(context.workspace, changed),
      },
      isBlankSourceLine: (line) => context.editor.state.doc.line(line).text.trim() === "",
      sourceLineAtEditorTop: () => {
        const { editor } = context;
        const { doc } = editor.state;
        const height = Math.max(0, editor.scrollDOM.scrollTop * editor.scaleY - editor.documentPadding.top);
        const block = editor.lineBlockAtHeight(height);
        // CodeMirror includes the bottom edge of the preceding line in its lookup.
        const from = height === block.bottom && block.to < doc.length ? block.to + 1 : block.from;
        return doc.lineAt(from).number;
      },
      scrollEditorToLine: (line) => {
        const safeLine = Math.min(context.editor.state.doc.lines, Math.max(1, line));
        const block = context.editor.lineBlockAt(context.editor.state.doc.line(safeLine).from);
        context.editor.scrollDOM.scrollTop = block.top + context.editor.documentPadding.top;
      },
    });
    observeEditorScrollAnchor(context.editor, (change) => {
      if (change === "transaction") controller.invalidateEditorAnchor();
      else controller.editorLayoutChanged();
    });
    return {
      commands: {
        "view.syncScroll": () => controller.toggle(),
      },
    };
  },
};
