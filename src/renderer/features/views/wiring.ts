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
      afterEditorMeasure: (restore) => {
        const { outerWidth, outerHeight } = window;
        context.editor.requestMeasure({
          key: restoreMeasureKey,
          read: () => undefined,
          // CodeMirror adjusts its scroll anchor after the measure write callbacks.
          write: () => queueMicrotask(() => {
            // A native resize can land after the width observer queues this measure.
            const allowed = window.outerWidth === outerWidth && window.outerHeight === outerHeight;
            (globalThis as unknown as { __r201Hook?: (code: number, a: number, b: number, c: number, d: number) => void })
              .__r201Hook?.(6, Number(allowed), outerWidth, 0, 0);
            if (allowed) restore();
          }),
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
