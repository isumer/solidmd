export type ResizeTraceDetail = number | {
  readonly epoch?: string;
  readonly line?: number;
  readonly block?: string;
  readonly target: number;
};

declare global {
  interface Window {
    recordResizeTrace?: (event: string, detail?: ResizeTraceDetail) => void;
  }
}
