export type R3PreparationEvent =
  | [kind: 0 | 1 | 3]
  | [kind: 2, line: number, mode: 0 | 1 | 2, clearMs: number, preparationMs: number, anchorsMs: number];

export type R3PreparationTrace = (event: R3PreparationEvent) => void;

declare global {
  interface Window {
    beginR3PreparationTrace?: () => R3PreparationTrace;
  }
}
