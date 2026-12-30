import { formatMessage } from "../../core/messages";
import type { FeatureRegistration } from "../../editor/featureWiring";
import {
  hasWindowFullScreenApi,
  onFullScreenChange,
  setFullScreen,
} from "../../platform/api";
import { ViewController } from "./viewController";

async function setNativeFullScreen(fullScreen: boolean): Promise<void> {
  const result = await setFullScreen({ fullScreen });
  if (!result.ok) {
    throw new Error(formatMessage(result.error.messageKey, result.error.params));
  }
}

export const viewsFeature: FeatureRegistration = {
  editorExtensions: [],
  create(context) {
    const divider = document.querySelector<HTMLElement>("#divider");
    if (divider === null) return {};
    const nativeOptions = hasWindowFullScreenApi()
      ? {
        enterFullScreen: () => setNativeFullScreen(true),
        leaveFullScreen: () => setNativeFullScreen(false),
        onFullScreenChange: (listener: (fullScreen: boolean) => void) =>
          onFullScreenChange((message) => listener(message.fullScreen)),
      }
      : {};
    const restoreMeasureKey = {};
    const controller = new ViewController({
      afterEditorMeasure: (restore) => context.editor.requestMeasure({
        key: restoreMeasureKey,
        read: () => undefined,
        // CodeMirror adjusts its scroll anchor after the measure write callbacks.
        write: () => queueMicrotask(restore),
      }),
      divider,
      editorScroll: context.editor.scrollDOM,
      focusEditor: () => {
        context.editor.contentDOM?.focus({ preventScroll: true });
      },
      getEditorState: () => context.editor.state,
      isEditorFocused: () => context.editor.hasFocus === true,
      ...nativeOptions,
      preview: context.preview,
      saveEditorScrollBeforeHide: (scrollTop) => context.saveEditorScrollBeforeHide?.(scrollTop),
      skipInitialMeasurement: true,
      workspace: context.workspace,
    });
    const focusMode = (): void => {
      void controller.toggleFocusMode().catch((error: unknown) => {
        context.showStatus(error instanceof Error ? error.message : String(error));
      });
    };
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !controller.focusMode) return;
      event.preventDefault();
      focusMode();
    }, true);
    return {
      documentActivated: (document, scrollTop) =>
        controller.editorDocumentActivated(scrollTop ?? document.scrollTop),
      commands: {
        "view.split": () => controller.setMode("split"),
        "view.editor": () => controller.setMode("editor"),
        "view.preview": () => controller.setMode("preview"),
        "view.focusMode": focusMode,
      },
    };
  },
};
