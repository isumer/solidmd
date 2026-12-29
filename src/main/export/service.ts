import { BrowserWindow, dialog } from "electron";

import type { ExportDocumentRequest } from "../../shared/ipc/export";
import type { Result } from "../../shared/ipc/result";
import type { GrantTable } from "../grants/grantTable";
import type { IoWorkerSupervisor } from "../io/ioWorker";
import { createPdfBytes } from "./pdf";

function windowFor(windowId: number): BrowserWindow | undefined {
  return BrowserWindow.fromId(windowId) ?? undefined;
}

// The PDF builder is a constructor seam so unit tests replace it without
// mocking a module of this repository.
export type PdfBuilder = (value: unknown) => Promise<Uint8Array>;

interface MainExportTrace {
  inFlight: boolean;
  startedAt: number;
  saveDialogMs: number | null;
  buildBytesMs: number | null;
  registerGrantMs: number | null;
  writeExportMs: number | null;
  revokeGrantMs: number | null;
  completedAt: number | null;
  error: string | null;
}

const mainTraceGlobal = globalThis as typeof globalThis & {
  __exportMainTrace?: MainExportTrace;
};

export class ExportService {
  constructor(
    private readonly grants: GrantTable,
    private readonly worker: IoWorkerSupervisor,
    private readonly buildPdf: PdfBuilder = createPdfBytes,
  ) {}

  async export(windowId: number, request: ExportDocumentRequest): Promise<void> {
    const trace: MainExportTrace = {
      inFlight: true,
      startedAt: performance.now(),
      saveDialogMs: null,
      buildBytesMs: null,
      registerGrantMs: null,
      writeExportMs: null,
      revokeGrantMs: null,
      completedAt: null,
      error: null,
    };
    mainTraceGlobal.__exportMainTrace = trace;
    try {
      const options: Electron.SaveDialogOptions = {
        defaultPath: request.suggestedName,
        filters: request.format === "html"
          ? [{ name: "HTML", extensions: ["html"] }]
          : [{ name: "PDF", extensions: ["pdf"] }],
      };
      const owner = windowFor(windowId);
      const dialogStart = performance.now();
      const selected = owner
        ? await dialog.showSaveDialog(owner, options)
        : await dialog.showSaveDialog(options);
      trace.saveDialogMs = performance.now() - dialogStart;
      if (selected.canceled || !selected.filePath) return;
      const buildStart = performance.now();
      const bytes = request.format === "html"
        ? new TextEncoder().encode(request.html)
        : await this.buildPdf({ html: request.html, ...request.options });
      trace.buildBytesMs = performance.now() - buildStart;
      await this.write(windowId, selected.filePath, bytes, trace);
    } catch (error: unknown) {
      trace.error = String(error);
      throw error;
    } finally {
      trace.inFlight = false;
      trace.completedAt = performance.now();
    }
  }

  private async write(
    windowId: number,
    filePath: string,
    bytes: Uint8Array,
    trace: MainExportTrace,
  ): Promise<void> {
    const grant = this.grants.createHandle(windowId);
    const registerStart = performance.now();
    const registered = await this.worker.registerGrant(windowId, grant, filePath, false);
    trace.registerGrantMs = performance.now() - registerStart;
    if (!registered.ok) throw registered.error;
    this.grants.register(windowId, grant, registered.value.canonicalPath, "export");
    try {
      const writeStart = performance.now();
      const written: Result<void> = await this.worker.writeExport(windowId, grant, bytes);
      trace.writeExportMs = performance.now() - writeStart;
      if (!written.ok) throw written.error;
    } finally {
      this.grants.revokeExport(windowId, grant);
      const revokeStart = performance.now();
      await this.worker.revokeGrant(windowId, grant);
      trace.revokeGrantMs = performance.now() - revokeStart;
    }
  }
}
