import type { FeatureRegistration } from "../../editor/featureWiring";
import { SyncScrollController } from "./controller";

export const syncScrollFeature: FeatureRegistration = {
  editorExtensions: [],
  create(context) {
    const measureKey = {};
    const controller = new SyncScrollController({
      afterEditorMeasure: (expected, measured) => {
        const { state, scrollDOM } = context.editor;
        context.editor.requestMeasure({
          key: measureKey,
          read: () => scrollDOM.scrollTop === expected,
          // CodeMirror adjusts its anchor after measure writes, before the scroll event.
          write: (unchanged) => {
            if (unchanged) queueMicrotask(() => {
              if (context.editor.state === state) measured();
            });
          },
        });
      },
      blockLine: context.previewBlockLine ?? ((element) => Number(element.dataset["line"] ?? "0")),
      editorScroll: context.editor.scrollDOM,
      getResizeEpoch: () => context.workspace.dataset["resizeEpoch"],
      isActive: () => context.workspace.dataset["viewMode"] === "split",
      preview: context.preview,
      sourceLineAtEditorTop: () => context.editor.state.doc.lineAt(
        context.editor.lineBlockAtHeight(Math.max(0,
          context.editor.scrollDOM.scrollTop - context.editor.documentPadding.top,
        )).from,
      ).number,
      scrollEditorToLine: (line) => {
        const safeLine = Math.min(context.editor.state.doc.lines, Math.max(1, line));
        const block = context.editor.lineBlockAt(context.editor.state.doc.line(safeLine).from);
        context.editor.scrollDOM.scrollTop = block.top + context.editor.documentPadding.top;
      },
    });
    return {
      commands: {
        "view.syncScroll": () => controller.toggle(),
      },
    };
  },
};
