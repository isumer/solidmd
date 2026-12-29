import { beforeEach, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  return {
    fromId: vi.fn(),
    fromWebContents: vi.fn(),
    handlers,
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    }),
  };
});

vi.mock("electron", () => ({
  BrowserWindow: {
    fromId: electron.fromId,
    fromWebContents: electron.fromWebContents,
  },
  ipcMain: { handle: electron.handle },
}));

import { registerWindowIpcHandler } from "../../src/main/ipc/window";
import {
  registerTrustedWindow,
  unregisterTrustedWindow,
} from "../../src/main/ipc/handle";
import { windowContracts } from "../../src/shared/ipc/window";

const APP_URL = "app://bundle/index.html";

beforeEach(() => {
  electron.handlers.clear();
  vi.clearAllMocks();
});

it("AC-R2-03: toggles full screen through a validated top-frame request", async () => {
  const mainFrame = { url: APP_URL };
  const webContents = { mainFrame };
  const trustedWindow = { id: 23, webContents };
  const setFullScreen = vi.fn();
  const targetWindow = {
    isDestroyed: () => false,
    isFullScreen: () => false,
    setFullScreen,
  };
  electron.fromWebContents.mockReturnValue(trustedWindow);
  electron.fromId.mockReturnValue(targetWindow);
  registerTrustedWindow(trustedWindow as never, APP_URL);
  registerWindowIpcHandler();

  const handler = electron.handlers.get("window:toggle-full-screen");
  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, {}))
    .resolves.toEqual({ ok: true, value: undefined });
  expect(setFullScreen).toHaveBeenCalledWith(true);

  targetWindow.isFullScreen = () => true;
  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, {}))
    .resolves.toEqual({ ok: true, value: undefined });
  expect(setFullScreen).toHaveBeenLastCalledWith(false);

  electron.fromId.mockReturnValueOnce(null);
  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, {}))
    .resolves.toEqual({ ok: true, value: undefined });
  electron.fromId.mockReturnValueOnce({ isDestroyed: () => true });
  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, {}))
    .resolves.toEqual({ ok: true, value: undefined });

  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, { extra: true }))
    .resolves.toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
  unregisterTrustedWindow(trustedWindow as never);
});

it("AC-R2-03: accepts only an exact empty full-screen request", () => {
  const validate = windowContracts.toggleFullScreen.validate;
  const hostile = new Proxy({}, {
    ownKeys: () => {
      throw new Error("hostile proxy");
    },
  });

  expect(validate({})).toBe(true);
  expect([null, [], "", { extra: true }, hostile].map(validate))
    .toEqual([false, false, false, false, false]);
});

it("AC-R2-04: sets native full screen only when state changes", async () => {
  const mainFrame = { url: APP_URL };
  const webContents = { mainFrame };
  const trustedWindow = { id: 24, webContents };
  let fullScreen = false;
  const setFullScreen = vi.fn((next: boolean) => {
    fullScreen = next;
  });
  const targetWindow = {
    isDestroyed: () => false,
    isFullScreen: () => fullScreen,
    setFullScreen,
  };
  electron.fromWebContents.mockReturnValue(trustedWindow);
  electron.fromId.mockReturnValue(targetWindow);
  registerTrustedWindow(trustedWindow as never, APP_URL);
  registerWindowIpcHandler();

  const handler = electron.handlers.get("window:set-full-screen");
  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true }))
    .resolves.toEqual({ ok: true, value: undefined });
  expect(setFullScreen).toHaveBeenCalledTimes(1);
  expect(setFullScreen).toHaveBeenLastCalledWith(true);

  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true }))
    .resolves.toEqual({ ok: true, value: undefined });
  expect(setFullScreen).toHaveBeenCalledTimes(1);

  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: false }))
    .resolves.toEqual({ ok: true, value: undefined });
  expect(setFullScreen).toHaveBeenCalledTimes(2);
  expect(setFullScreen).toHaveBeenLastCalledWith(false);

  electron.fromId.mockReturnValueOnce(null);
  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true }))
    .resolves.toEqual({ ok: true, value: undefined });
  electron.fromId.mockReturnValueOnce({ isDestroyed: () => true });
  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: false }))
    .resolves.toEqual({ ok: true, value: undefined });

  await expect(handler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: "yes" }))
    .resolves.toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
  unregisterTrustedWindow(trustedWindow as never);
});

it("AC-R2-04: accepts only an exact boolean set-full-screen request", () => {
  const validate = windowContracts.setFullScreen.validate;
  const getterRequest = {} as Record<string, unknown>;
  Object.defineProperty(getterRequest, "fullScreen", {
    enumerable: true,
    get: () => {
      throw new Error("getter must not run");
    },
  });
  const ownProto = { fullScreen: true };
  Object.defineProperty(ownProto, "__proto__", {
    enumerable: true,
    value: { polluted: true },
  });
  const hostile = new Proxy({}, {
    ownKeys: () => {
      throw new Error("hostile proxy");
    },
  });

  expect(validate({ fullScreen: true })).toBe(true);
  expect(validate({ fullScreen: false })).toBe(true);
  expect([
    null,
    [],
    "",
    {},
    { fullScreen: "true" },
    { fullScreen: true, extra: true },
    getterRequest,
    ownProto,
    hostile,
  ].map(validate)).toEqual([false, false, false, false, false, false, false, false, false]);
});

function createMacFullScreenWindow() {
  let fullScreen = false;
  let destroyed = false;
  const listeners = new Map<string, Array<() => void>>();
  const setFullScreen = vi.fn((next: boolean) => {
    fullScreen = next;
  });
  const win = {
    isDestroyed: () => destroyed,
    isFullScreen: () => fullScreen,
    on: vi.fn((event: string, listener: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return win;
    }),
    setFullScreen,
  };
  const emit = (event: string): void => {
    for (const listener of listeners.get(event) ?? []) {
      listener();
    }
  };
  const destroy = (): void => {
    destroyed = true;
  };
  return { destroy, emit, setFullScreen, win };
}

it("AC-R2-04: serializes darwin full-screen enter then fast Escape and re-entry", async () => {
  vi.useFakeTimers();
  const mainFrame = { url: APP_URL };
  const webContents = { mainFrame };
  const trustedWindow = { id: 25, webContents };
  const mac = createMacFullScreenWindow();
  electron.fromWebContents.mockReturnValue(trustedWindow);
  electron.fromId.mockReturnValue(mac.win);
  registerTrustedWindow(trustedWindow as never, APP_URL);
  registerWindowIpcHandler("darwin");

  const setHandler = electron.handlers.get("window:set-full-screen");
  const toggleHandler = electron.handlers.get("window:toggle-full-screen");
  try {
    // No-op when already in requested state and idle.
    await expect(setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: false }))
      .resolves.toEqual({ ok: true, value: undefined });
    expect(mac.setFullScreen).not.toHaveBeenCalled();

    // Fast enter -> Escape while enter transition is still in flight.
    let enterResolved = false;
    let escapeResolved = false;
    const entering = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true })
      .then((result) => {
        enterResolved = true;
        return result;
      });
    expect(mac.setFullScreen).toHaveBeenCalledTimes(1);
    expect(mac.setFullScreen).toHaveBeenLastCalledWith(true);

    const escaping = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: false })
      .then((result) => {
        escapeResolved = true;
        return result;
      });
    // Must not call setFullScreen(false) into AppKit while enter is in flight.
    expect(mac.setFullScreen).toHaveBeenCalledTimes(1);

    mac.emit("enter-full-screen");
    expect(mac.setFullScreen).toHaveBeenCalledTimes(1);
    expect(enterResolved).toBe(false);
    expect(escapeResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(0);
    expect(mac.setFullScreen).toHaveBeenCalledTimes(2);
    expect(mac.setFullScreen).toHaveBeenLastCalledWith(false);

    mac.emit("leave-full-screen");
    await expect(entering).resolves.toEqual({ ok: true, value: undefined });
    await expect(escaping).resolves.toEqual({ ok: true, value: undefined });
    expect(enterResolved).toBe(true);
    expect(escapeResolved).toBe(true);

    // Re-entry: enter -> Escape -> enter before enter completes settles cleanly without exiting.
    const reEnter1 = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true });
    const reEscape = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: false });
    const reEnter2 = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true });
    expect(mac.setFullScreen).toHaveBeenCalledTimes(3);
    mac.emit("enter-full-screen");
    await expect(reEnter1).resolves.toEqual({ ok: true, value: undefined });
    await expect(reEscape).resolves.toEqual({ ok: true, value: undefined });
    await expect(reEnter2).resolves.toEqual({ ok: true, value: undefined });

    // Toggle out, then re-enter before the deferred next-tick exit fires.
    const leavingViaToggle = toggleHandler?.({ sender: webContents, senderFrame: mainFrame }, {});
    expect(mac.setFullScreen).toHaveBeenCalledTimes(4);
    expect(mac.setFullScreen).toHaveBeenLastCalledWith(false);
    const toggleBackIn = toggleHandler?.({ sender: webContents, senderFrame: mainFrame }, {});
    mac.emit("leave-full-screen");
    // Queued re-entry scheduled on next tick; cancel it back to false before timer fires.
    const stayOut = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(mac.setFullScreen).toHaveBeenCalledTimes(4);
    await expect(leavingViaToggle).resolves.toEqual({ ok: true, value: undefined });
    await expect(toggleBackIn).resolves.toEqual({ ok: true, value: undefined });
    await expect(stayOut).resolves.toEqual({ ok: true, value: undefined });
  } finally {
    vi.useRealTimers();
    unregisterTrustedWindow(trustedWindow as never);
  }
});

it("AC-R2-04: resolves pending darwin full-screen waiters when the window closes or is destroyed", async () => {
  vi.useFakeTimers();
  const mainFrame = { url: APP_URL };
  const webContents = { mainFrame };
  const trustedWindow = { id: 26, webContents };
  electron.fromWebContents.mockReturnValue(trustedWindow);
  registerTrustedWindow(trustedWindow as never, APP_URL);
  registerWindowIpcHandler("darwin");

  const setHandler = electron.handlers.get("window:set-full-screen");
  try {
    // Case 1: closed event mid-transition.
    const macClosed = createMacFullScreenWindow();
    electron.fromId.mockReturnValue(macClosed.win);
    const pendingClose = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true });
    macClosed.emit("closed");
    await expect(pendingClose).resolves.toEqual({ ok: true, value: undefined });

    // Case 2: destroyed before settle runs.
    const macDestroyedBeforeSettle = createMacFullScreenWindow();
    electron.fromId.mockReturnValue(macDestroyedBeforeSettle.win);
    const pendingSettle = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true });
    macDestroyedBeforeSettle.destroy();
    macDestroyedBeforeSettle.emit("enter-full-screen");
    await expect(pendingSettle).resolves.toEqual({ ok: true, value: undefined });

    // Case 3: destroyed between settle and deferred next-tick follow-up.
    const macDestroyedBeforeTick = createMacFullScreenWindow();
    electron.fromId.mockReturnValue(macDestroyedBeforeTick.win);
    const pendingEnter = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: true });
    const pendingEscape = setHandler?.({ sender: webContents, senderFrame: mainFrame }, { fullScreen: false });
    macDestroyedBeforeTick.emit("enter-full-screen");
    macDestroyedBeforeTick.destroy();
    await vi.advanceTimersByTimeAsync(0);
    await expect(pendingEnter).resolves.toEqual({ ok: true, value: undefined });
    await expect(pendingEscape).resolves.toEqual({ ok: true, value: undefined });
    expect(macDestroyedBeforeTick.setFullScreen).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    unregisterTrustedWindow(trustedWindow as never);
  }
});
