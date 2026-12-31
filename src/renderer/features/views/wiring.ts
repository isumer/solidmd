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

function watchRevealWidth(
  scroller: HTMLElement,
  changed: (expectedTop?: number) => void,
): () => void {
  let width = scroller.clientWidth;
  if (width === 0 || typeof ResizeObserver === "undefined") return () => undefined;
  const revealTop = scroller.scrollTop;
  const { outerWidth, outerHeight } = window;
  let closeFrames = 0;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    observer.disconnect();
  };
  const closeAfterFrame = (): void => {
    if (closed) return;
    closeFrames -= 1;
    if (closeFrames === 0) close();
    else requestAnimationFrame(closeAfterFrame);
  };
  const observer = new ResizeObserver(() => {
    if (closed) return;
    if (window.outerWidth !== outerWidth || window.outerHeight !== outerHeight) {
      close();
      return;
    }
    const nextWidth = scroller.clientWidth;
    if (nextWidth === width || nextWidth === 0) return;
    width = nextWidth;
    if (closeFrames > 0) {
      close();
      changed(revealTop);
      return;
    }
    // Allow one more width during the two-frame reveal and its trailing measure.
    closeFrames = 3;
    requestAnimationFrame(closeAfterFrame);
    changed();
  });
  observer.observe(scroller);
  return close;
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
    let pendingUnconditionalRestore: (() => void) | undefined;
    const controller = new ViewController({
      afterEditorMeasure: (restore, expectedTop) => {
        // CodeMirror replaces a pending request with the same key.
        if (expectedTop !== undefined && pendingUnconditionalRestore === restore) return;
        pendingUnconditionalRestore = expectedTop === undefined ? restore : undefined;
        const { outerWidth, outerHeight } = window;
        context.editor.requestMeasure({
          key: restoreMeasureKey,
          read: () => {
            pendingUnconditionalRestore = undefined;
            return expectedTop === undefined || context.editor.scrollDOM.scrollTop === expectedTop;
          },
          // CodeMirror adjusts its scroll anchor after the measure write callbacks.
          write: (positionUnchanged) => queueMicrotask(() => {
            // A native resize can land after the width observer queues this measure.
            if (positionUnchanged && window.outerWidth === outerWidth && window.outerHeight === outerHeight) restore();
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
      watchEditorWidth: (changed) => watchRevealWidth(context.editor.scrollDOM, changed),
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
