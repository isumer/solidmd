export type ResizeTraceDetail = number | {
  readonly epoch?: string | undefined;
  readonly line?: number;
  readonly block?: string;
  readonly target?: number;
  readonly trusted?: boolean;
  readonly inputType?: string;
  readonly editorTop?: number;
  readonly previewTop?: number;
  readonly anchorOffset?: number;
  readonly blockTop?: number;
  readonly viewportTop?: number;
  readonly width?: number;
};

declare global {
  interface Window {
    recordScrollPositionTrace?: (event: string, detail?: ResizeTraceDetail) => void;
    recordResizeTrace?: (event: string, detail?: ResizeTraceDetail) => void;
  }
}
