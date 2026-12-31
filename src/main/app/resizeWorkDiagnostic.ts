import type { BrowserWindow } from "electron";

import { installResizeWorkDiagnostic } from "../../shared/diagnostics/resizeWork";

export async function loadWithResizeWorkDiagnostic(
  window: BrowserWindow,
  url: string,
  reportFailure: (code: number) => void,
): Promise<void> {
  const debuggerSession = window.webContents.debugger;
  let attached = false;
  try {
    debuggerSession.attach("1.3");
    attached = true;
    await debuggerSession.sendCommand("Page.enable");
    await debuggerSession.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${installResizeWorkDiagnostic.toString()})();`,
    });
  } catch {
    reportFailure(1);
  }
  try {
    await window.loadURL(url);
  } finally {
    if (attached) {
      try {
        if (debuggerSession.isAttached()) debuggerSession.detach();
      } catch {
        reportFailure(2);
      }
    }
  }
}
