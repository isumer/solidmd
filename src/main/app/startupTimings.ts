import { performance } from "node:perf_hooks";

export interface MainStartupTimings {
  timeOrigin: number;
  milestones: Record<string, number>;
}

const state: MainStartupTimings = {
  timeOrigin: performance.timeOrigin,
  milestones: {},
};

(globalThis as typeof globalThis & { __solidmdMainTimings?: MainStartupTimings })
  .__solidmdMainTimings = state;

export function markMacStartupOnce(name: string): void {
  if (process.platform === "darwin" && state.milestones[name] === undefined) {
    markMainStartup(name);
  }
}

export function markMainStartup(name: string): void {
  state.milestones[name] = performance.now();
}
