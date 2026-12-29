import path from "node:path";

import { app, BrowserWindow } from "electron";

import {
  registerTrustedWindow,
  unregisterTrustedWindow,
} from "../ipc/handle";
import { WINDOW_CHANNELS } from "../../shared/ipc/window";
import { APP_ENTRY_URL } from "./appProtocol";
import { markMacStartupOnce, markMainStartup } from "./startupTimings";

let mainWindow: BrowserWindow | null = null;

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

export function setMainWindow(window: BrowserWindow | null): void {
  mainWindow = window;
}

interface WindowDependencies {
  logProcessEvent(event: string, value: unknown): void;
  openExternalBackstop(url: string): void;
  attachIoPort(window: BrowserWindow): Promise<void>;
  closeWindow(windowId: number): Promise<void>;
  requestClose(window: BrowserWindow): Promise<boolean>;
}

function getWindowIconPath(): string | undefined {
  if (process.platform !== "linux" && process.platform !== "win32") {
    return undefined;
  }
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "window-icon.png");
  }
  return path.join(app.getAppPath(), "build", "icons", "512x512.png");
}

function wireWindowSecurity(
  window: BrowserWindow,
  logProcessEvent: (event: string, value: unknown) => void,
  openExternalBackstop: (url: string) => void,
): void {
  window.webContents.on("render-process-gone", (_event, details) => {
    logProcessEvent("render-process-gone", details.reason);
    // Drafts in the io-worker outlive the renderer; reloading restores them.
    if (details.reason !== "clean-exit" && !window.isDestroyed()) {
      window.webContents.reload();
    }
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url === APP_ENTRY_URL) {
      return;
    }
    event.preventDefault();
    openExternalBackstop(url);
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalBackstop(url);
    return { action: "deny" };
  });
  window.on("unresponsive", () => {
    logProcessEvent("unresponsive", "Renderer window is unresponsive");
  });
}

export function createWindow(
  preloadPath: string,
  dependencies: WindowDependencies,
): BrowserWindow {
  markMacStartupOnce("windowSetupStart");
  const icon = getWindowIconPath();
  markMacStartupOnce("windowConstructorStart");
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    title: app.getName(),
    show: false,
    backgroundColor: "#ffffff",
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  markMacStartupOnce("windowConstructorEnd");
  registerTrustedWindow(window, APP_ENTRY_URL);
  wireWindowSecurity(
    window,
    dependencies.logProcessEvent,
    dependencies.openExternalBackstop,
  );
  markMacStartupOnce("windowSecurityWired");
  let domReadyAttached = false;
  const attachPort = (): void => {
    void dependencies.attachIoPort(window).catch((error) => {
      dependencies.logProcessEvent("io-port", error);
    });
  };
  window.webContents.on("dom-ready", () => {
    markMainStartup("webDomReady");
    domReadyAttached = true;
    attachPort();
  });
  window.webContents.on("did-finish-load", () => {
    markMainStartup("webDidFinishLoad");
    if (domReadyAttached) {
      domReadyAttached = false;
      return;
    }
    attachPort();
  });
  window.once("ready-to-show", () => {
    markMainStartup("windowReadyToShow");
    if (!window.isDestroyed()) {
      window.show();
    }
  });
  const sendFullScreenChanged = (fullScreen: boolean): void => {
    if (window.isDestroyed() || window.webContents.mainFrame.url !== APP_ENTRY_URL) {
      return;
    }
    window.webContents.send(WINDOW_CHANNELS.fullScreenChanged, { fullScreen });
  };
  window.on("enter-full-screen", () => {
    sendFullScreenChanged(true);
  });
  window.on("leave-full-screen", () => {
    sendFullScreenChanged(false);
  });
  let closeAllowed = false;
  window.on("close", (event) => {
    if (closeAllowed) {
      return;
    }
    event.preventDefault();
    void dependencies.requestClose(window).then((allow) => {
      if (allow && !window.isDestroyed()) {
        closeAllowed = true;
        window.close();
      }
    }).catch((error: unknown) => {
      dependencies.logProcessEvent("close-request", error);
      if (!window.isDestroyed()) {
        closeAllowed = true;
        window.close();
      }
    });
  });
  window.on("closed", () => {
    unregisterTrustedWindow(window);
    void dependencies.closeWindow(window.id).catch((error) => {
      dependencies.logProcessEvent("close-window", error);
    });
    if (mainWindow === window) {
      mainWindow = null;
    }
  });
  markMainStartup("loadUrlStart");
  void window.loadURL(APP_ENTRY_URL);
  markMainStartup("loadUrlCalled");
  return window;
}
