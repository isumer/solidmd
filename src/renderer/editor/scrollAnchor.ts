import { EditorView } from "@codemirror/view";

type LayoutChange = "transaction" | "geometry";
const layoutObservers = new WeakMap<EditorView, (change: LayoutChange) => void>();

export const editorScrollAnchorUpdates = EditorView.updateListener.of((update) => {
  const notify = layoutObservers.get(update.view);
  if (update.transactions.length > 0) notify?.("transaction");
  else if (update.geometryChanged) notify?.("geometry");
});

export function observeEditorScrollAnchor(
  editor: EditorView,
  notify: (change: LayoutChange) => void,
): void {
  layoutObservers.set(editor, notify);
}

export function captureEditorAnchor(editor: EditorView): () => number | null {
  const doc = editor.state.doc;
  const { range, yMargin } = editor.scrollSnapshot().value;
  const from = range.head;
  const originalTop = editor.lineBlockAt(from).top;
  return () => {
    if (editor.state.doc !== doc) return null;
    const top = editor.lineBlockAt(from).top;
    return top === originalTop ? null : top - yMargin;
  };
}
