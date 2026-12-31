import type { FeatureRegistration } from "../../editor/featureWiring";
import {
  captureEditorAnchor,
  editorScrollAnchorUpdates,
  observeEditorScrollAnchor,
} from "../../editor/scrollAnchor";
import { SyncScrollController } from "./controller";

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
      sourceLineAtEditorTop: () => context.editor.state.doc.lineAt(
        context.editor.lineBlockAtHeight(Math.max(0, -context.editor.documentTop)).from,
      ).number,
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
