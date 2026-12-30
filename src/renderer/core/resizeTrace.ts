export type ResizeTraceDetail = number | {
  readonly epoch?: string | undefined;
  readonly line?: number;
  readonly block?: string;
  readonly target?: number;
  readonly trusted?: boolean;
  readonly inputType?: string;
};

declare global {
  interface Window {
    recordResizeTrace?: (event: string, detail?: ResizeTraceDetail) => void;
  }
}
