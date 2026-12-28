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
