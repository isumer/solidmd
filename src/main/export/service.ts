import { dialog } from "electron";

import type { ExportDocumentRequest } from "../../shared/ipc/export";
import type { Result } from "../../shared/ipc/result";
import type { GrantTable } from "../grants/grantTable";
import type { IoWorkerSupervisor } from "../io/ioWorker";
import type { HandlerContext } from "../ipc/handle";
import { createPdfBytes } from "./pdf";

// The PDF builder is a constructor seam so unit tests replace it without
// mocking a module of this repository.
export type PdfBuilder = (value: unknown) => Promise<Uint8Array>;

export class ExportService {
  constructor(
    private readonly grants: GrantTable,
    private readonly worker: IoWorkerSupervisor,
    private readonly buildPdf: PdfBuilder = createPdfBytes,
  ) {}

  async export(context: HandlerContext, request: ExportDocumentRequest): Promise<void> {
    const options: Electron.SaveDialogOptions = {
      defaultPath: request.suggestedName,
      filters: request.format === "html"
        ? [{ name: "HTML", extensions: ["html"] }]
        : [{ name: "PDF", extensions: ["pdf"] }],
    };
    const selected = await dialog.showSaveDialog(context.requireLiveWindow(), options);
    context.requireLiveWindow();
    if (selected.canceled || !selected.filePath) return;
    const bytes = request.format === "html"
      ? new TextEncoder().encode(request.html)
      : await this.buildPdf({ html: request.html, ...request.options });
    context.requireLiveWindow();
    await this.write(context, selected.filePath, bytes);
  }

  private async write(context: HandlerContext, filePath: string, bytes: Uint8Array): Promise<void> {
    const { windowId } = context;
    const grant = this.grants.createHandle(windowId);
    const assertAuthorized = (): void => { context.requireLiveWindow(); };
    let failed = false;
    try {
      const registered = await this.worker.registerGrant(windowId, grant, filePath, false, assertAuthorized);
      assertAuthorized();
      if (!registered.ok) throw registered.error;
      const { canonicalPath } = registered.value;
      const written: Result<void> = await this.worker.writeExport(windowId, grant, bytes, () => {
        assertAuthorized();
        // Publish the local grant only once the worker is ready to send.
        this.grants.register(windowId, grant, canonicalPath, "export");
      });
      if (!written.ok) throw written.error;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      this.grants.revokeExport(windowId, grant);
      try {
        await this.worker.revokeGrant(windowId, grant);
      } catch (error) {
        if (!failed) throw error;
      }
    }
  }
}
