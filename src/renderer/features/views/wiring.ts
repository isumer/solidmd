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
    traceWheelRestore(35, closeFrames);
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
      traceWheelRestore(36);
      close();
      return;
    }
    const nextWidth = scroller.clientWidth;
    traceWheelRestore(30, width, nextWidth, closeFrames, revealTop);
    if (nextWidth === width || nextWidth === 0) return;
    width = nextWidth;
    if (closeFrames > 0) {
      traceWheelRestore(37, revealTop);
      close();
      changed(revealTop);
      return;
    }
    // Allow one more width during the two-frame reveal and its trailing measure.
    closeFrames = 3;
    requestAnimationFrame(closeAfterFrame);
    traceWheelRestore(38);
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
        if (expectedTop !== undefined && pendingUnconditionalRestore === restore) {
          traceWheelRestore(31, expectedTop);
          return;
        }
        traceWheelRestore(32, expectedTop ?? -1);
        pendingUnconditionalRestore = expectedTop === undefined ? restore : undefined;
        const { outerWidth, outerHeight } = window;
        context.editor.requestMeasure({
          key: restoreMeasureKey,
          read: () => {
            pendingUnconditionalRestore = undefined;
            const unchanged = expectedTop === undefined || context.editor.scrollDOM.scrollTop === expectedTop;
            traceWheelRestore(33, expectedTop ?? -1, Number(unchanged));
            return unchanged;
          },
          // CodeMirror adjusts its scroll anchor after the measure write callbacks.
          write: (positionUnchanged) => {
            traceWheelRestore(12, Number(positionUnchanged));
            queueMicrotask(() => {
              // A native resize can land after the width observer queues this measure.
              const sameSize = positionUnchanged && window.outerWidth === outerWidth && window.outerHeight === outerHeight;
              traceWheelRestore(34, Number(positionUnchanged), Number(sameSize));
              if (positionUnchanged && sameSize) restore();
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
