import type { FeatureRegistration } from "../../editor/featureWiring";
import { readDocument } from "../../platform/api";
import compareWorkerUrl from "./compare.worker.ts?worker&url";
import { CompareController } from "./controller";

export const compareFeature: FeatureRegistration = {
  editorExtensions: [],
  create(context) {
    const editor = context.editor;
    let controller: CompareController | null = null;
    const open = (): void => {
      controller ??= new CompareController({
        applyRight: (target, text) => {
          if (!context.isActive(target) || editor !== context.editor ||
            editor.state.doc !== target.state.doc) return false;
          editor.dispatch({
            changes: { from: 0, to: editor.state.doc.length, insert: text },
            userEvent: "input.compare",
          });
          return true;
        },
        documents: context.documents,
        editor: context.editorHost,
        isActive: context.isActive,
        preview: context.preview,
        readSaved: readDocument,
        showStatus: context.showStatus,
        workspace: context.workspace,
        workerUrl: new URL(compareWorkerUrl, window.location.href),
      });
      controller.open();
    };
    return {
      commands: {
        "file.compareOpen": open,
      },
    };
  },
};
