import { BrowserWindow } from "electron";

import { windowContracts } from "../../shared/ipc/window";
import { handle } from "./handle";

interface FullScreenTransitionState {
  desired: boolean | null;
  inFlight: boolean;
  waiters: Array<() => void>;
}

const fullScreenStates = new WeakMap<BrowserWindow, FullScreenTransitionState>();

function resolveWaiters(state: FullScreenTransitionState): void {
  const pending = state.waiters.splice(0, state.waiters.length);
  for (const resolve of pending) {
    resolve();
  }
}

function isMacFullScreenWindow(
  window: BrowserWindow,
  platform: NodeJS.Platform,
): boolean {
  return platform === "darwin" && typeof window.on === "function";
}

function getFullScreenState(window: BrowserWindow): FullScreenTransitionState {
  const existing = fullScreenStates.get(window);
  if (existing !== undefined) {
    return existing;
  }
  const state: FullScreenTransitionState = {
    desired: null,
    inFlight: false,
    waiters: [],
  };
  fullScreenStates.set(window, state);
  const settle = (): void => {
    state.inFlight = false;
    if (window.isDestroyed()) {
      state.desired = null;
      resolveWaiters(state);
      return;
    }
    const desired = state.desired;
    if (desired !== null && window.isFullScreen() !== desired) {
      // Defer past AppKit's notification unwind so macOS does not drop the follow-up toggle.
      state.inFlight = true;
      setTimeout(() => {
        if (window.isDestroyed()) {
          state.inFlight = false;
          state.desired = null;
          resolveWaiters(state);
          return;
        }
        const latest = state.desired;
        if (latest !== null && window.isFullScreen() !== latest) {
          window.setFullScreen(latest);
        } else {
          state.inFlight = false;
          state.desired = null;
          resolveWaiters(state);
        }
      }, 0);
      return;
    }
    state.desired = null;
    resolveWaiters(state);
  };
  window.on("enter-full-screen", settle);
  window.on("leave-full-screen", settle);
  window.on("closed", () => {
    state.inFlight = false;
    state.desired = null;
    resolveWaiters(state);
  });
  return state;
}

function applyFullScreen(
  window: BrowserWindow,
  target: boolean,
  platform: NodeJS.Platform,
): Promise<void> {
  if (!isMacFullScreenWindow(window, platform)) {
    if (window.isFullScreen() !== target) {
      window.setFullScreen(target);
    }
    return Promise.resolve();
  }
  const state = getFullScreenState(window);
  if (!state.inFlight && window.isFullScreen() === target) {
    return Promise.resolve();
  }
  state.desired = target;
  return new Promise<void>((resolve) => {
    state.waiters.push(resolve);
    if (!state.inFlight) {
      state.inFlight = true;
      window.setFullScreen(target);
    }
  });
}

export function registerWindowIpcHandler(
  platform: NodeJS.Platform = process.platform,
): void {
  handle(windowContracts.toggleFullScreen, async (_request, context) => {
    const window = BrowserWindow.fromId(context.windowId);
    if (window === null || window.isDestroyed()) {
      return;
    }
    const state = isMacFullScreenWindow(window, platform)
      ? fullScreenStates.get(window)
      : undefined;
    const current = state?.desired ?? window.isFullScreen();
    await applyFullScreen(window, !current, platform);
  });
  handle(windowContracts.setFullScreen, async (request, context) => {
    const window = BrowserWindow.fromId(context.windowId);
    if (window === null || window.isDestroyed()) {
      return;
    }
    await applyFullScreen(window, request.fullScreen, platform);
  });
}
