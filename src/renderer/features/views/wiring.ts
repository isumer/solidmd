import { formatMessage } from "../../core/messages";
import type { FeatureRegistration } from "../../editor/featureWiring";
import {
  hasWindowFullScreenApi,
  onFullScreenChange,
  setFullScreen,
} from "../../platform/api";
import { traceWheelRestore, ViewController } from "./viewController";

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
      afterEditorMeasure: (restore) => {
        const { outerWidth, outerHeight } = window;
        context.editor.requestMeasure({
          key: restoreMeasureKey,
          read: () => undefined,
          // CodeMirror adjusts its scroll anchor after the measure write callbacks.
          write: () => {
            traceWheelRestore(12);
            queueMicrotask(() => {
              // A native resize can land after the width observer queues this measure.
              const sameSize = window.outerWidth === outerWidth && window.outerHeight === outerHeight;
              traceWheelRestore(13, Number(sameSize));
              if (sameSize) restore();
            });
          },
        });
      },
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
      watchEditorWidth: (changed) => {
        const scroller = context.editor.scrollDOM;
        const width = scroller.clientWidth;
        if (width === 0 || typeof ResizeObserver === "undefined") return () => undefined;
        const { outerWidth, outerHeight } = window;
        const observer = new ResizeObserver(() => {
          if (window.outerWidth !== outerWidth || window.outerHeight !== outerHeight) {
            observer.disconnect();
            return;
          }
          if (scroller.clientWidth === width || scroller.clientWidth === 0) return;
          // The revealed split can receive its final width after the first measure.
          observer.disconnect();
          changed();
        });
        observer.observe(scroller);
        return () => observer.disconnect();
      },
      workspace: context.workspace,
    });
    const editor = context.editor;
    editor.scrollDOM.addEventListener("r201-snapshot", (event) => {
      const reply = (event as CustomEvent<(read: () => number[]) => void>).detail;
      reply(() => {
        const top = editor.scrollDOM.scrollTop;
        const bounds = editor.scrollDOM.getBoundingClientRect();
        const viewportTop = bounds.top + editor.scrollDOM.clientTop;
        const viewportBottom = viewportTop + editor.scrollDOM.clientHeight;
        let geometric = 0;
        for (const line of editor.contentDOM.querySelectorAll(".cm-line")) {
          const rect = line.getBoundingClientRect();
          if (viewportBottom <= viewportTop || rect.height <= 0 ||
            rect.bottom <= viewportTop || rect.top >= viewportBottom) continue;
          geometric = editor.state.doc.lineAt(editor.posAtDOM(line, 0)).number;
          break;
        }
        const model = editor.state.doc.lineAt(
          editor.lineBlockAtHeight(viewportTop - editor.documentTop).from,
        ).number;
        return [top, geometric, model];
      });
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
