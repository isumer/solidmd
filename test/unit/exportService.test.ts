import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  showSaveDialog: vi.fn(),
  // Stubs so src/main/export/pdf (imported by the service module) evaluates
  // without a real Electron; its functions are never called here.
  app: { once: vi.fn(), removeListener: vi.fn() },
  protocol: { isProtocolHandled: vi.fn(() => false), handle: vi.fn() },
}));

vi.mock("electron", () => ({
  app: electron.app,
  dialog: { showSaveDialog: electron.showSaveDialog },
  protocol: electron.protocol,
}));

import { ExportService } from "../../src/main/export/service";
import { GrantTable } from "../../src/main/grants/grantTable";
import type { IoWorkerSupervisor } from "../../src/main/io/ioWorker";
import type { HandlerContext } from "../../src/main/ipc/handle";
import { serviceError } from "../../src/shared/ipc/result";

const ownerWindow = { id: 4 };
let ownerLive: boolean;
const context: HandlerContext = {
  windowId: 4,
  requireLiveWindow() {
    if (!ownerLive) throw serviceError("FORBIDDEN_SENDER", "sender.forbidden");
    return ownerWindow as ReturnType<HandlerContext["requireLiveWindow"]>;
  },
};

function worker() {
  return {
    registerGrant: vi.fn(async (_windowId: number, _grant: string, filePath: string) => ({
      ok: true as const,
      value: { canonicalPath: filePath, name: "export" },
    })),
    writeExport: vi.fn(async (
      _windowId: number,
      _grant: string,
      _bytes: Uint8Array,
      authorize: () => void,
    ) => {
      authorize();
      return { ok: true as const, value: undefined };
    }),
    revokeGrant: vi.fn(async (_windowId: number, _grant: string) => undefined),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  ownerLive = true;
});

describe("export service", () => {
  it("AC-R6-01: writes the chosen HTML file through a temporary grant", async () => {
    const io = worker();
    const grants = new GrantTable();
    const register = vi.spyOn(grants, "register");
    const service = new ExportService(grants, io as unknown as IoWorkerSupervisor);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/note.html" });

    await service.export(context, {
      format: "html", html: "<!doctype html><h1>Note</h1>", suggestedName: "note.html",
    });

    expect(io.registerGrant).toHaveBeenCalledWith(4, expect.any(String), "/tmp/note.html", false, expect.any(Function));
    const bytes = io.writeExport.mock.calls[0]?.[2] as Uint8Array;
    expect(new TextDecoder().decode(bytes)).toContain("<h1>Note</h1>");
    const handle = io.registerGrant.mock.calls[0]?.[1];
    expect(register).toHaveBeenCalledWith(4, handle, "/tmp/note.html", "export");
    expect(io.revokeGrant).toHaveBeenCalledWith(4, handle);
    expect(grants.entries(4)).toEqual([]);
  });

  it("AC-R6-03 AC-R6-04: prints PDF options and writes the returned bytes", async () => {
    const io = worker();
    const bytes = new Uint8Array([37, 80, 68, 70, 45]);
    const buildPdf = vi.fn(async (_value: unknown) => bytes);
    const service = new ExportService(
      new GrantTable(),
      io as unknown as IoWorkerSupervisor,
      buildPdf,
    );
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/note.pdf" });
    const options = {
      pageSize: "Letter" as const,
      margins: { top: 1, bottom: 1, left: 0.5, right: 0.5 },
      printBackground: false,
    };

    await service.export(context, {
      format: "pdf", html: "<p>PDF</p>", suggestedName: "note.pdf", options,
    });

    expect(buildPdf).toHaveBeenCalledWith({ html: "<p>PDF</p>", ...options });
    expect(io.writeExport).toHaveBeenCalledWith(4, expect.any(String), bytes, expect.any(Function));
  });

  it("AC-R6-01: cancellation does not register or write a file", async () => {
    const io = worker();
    const service = new ExportService(new GrantTable(), io as unknown as IoWorkerSupervisor);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: true });

    await service.export(context, { format: "html", html: "", suggestedName: "note.html" });

    expect(io.registerGrant).not.toHaveBeenCalled();
    expect(io.writeExport).not.toHaveBeenCalled();
  });

  it("AC-R6-01: a canceled dialog with no path does not write", async () => {
    const io = worker();
    const service = new ExportService(new GrantTable(), io as unknown as IoWorkerSupervisor);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "" });

    await service.export(context, { format: "html", html: "", suggestedName: "note.html" });

    expect(io.registerGrant).not.toHaveBeenCalled();
  });

  it("AC-R6-01: a rejected export path does not write bytes", async () => {
    const io = worker();
    io.registerGrant.mockResolvedValueOnce({
      ok: false,
      error: { code: "DENIED", messageKey: "file.permissionDenied", params: {}, retryable: false },
    } as never);
    const service = new ExportService(new GrantTable(), io as unknown as IoWorkerSupervisor);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/note.html" });

    await expect(service.export(context, {
      format: "html", html: "", suggestedName: "note.html",
    })).rejects.toMatchObject({ code: "DENIED" });
    expect(io.writeExport).not.toHaveBeenCalled();
  });

  it("AC-R6-01: attaches the save dialog to the live owning window", async () => {
    const io = worker();
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: true });
    const service = new ExportService(new GrantTable(), io as unknown as IoWorkerSupervisor);

    await service.export(context, { format: "html", html: "<p>Owned</p>", suggestedName: "note.html" });

    expect(electron.showSaveDialog).toHaveBeenCalledWith(
      ownerWindow,
      expect.objectContaining({
        defaultPath: "note.html",
        filters: [{ name: "HTML", extensions: ["html"] }],
      }),
    );
    expect(io.registerGrant).not.toHaveBeenCalled();
  });

  it("AC-R6-01: a failed atomic write still revokes the export grant", async () => {
    const io = worker();
    io.writeExport.mockResolvedValueOnce({
      ok: false,
      error: { code: "DISK_FULL", messageKey: "file.diskFull", params: {}, retryable: false },
    } as never);
    const service = new ExportService(new GrantTable(), io as unknown as IoWorkerSupervisor);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/note.html" });

    await expect(service.export(context, {
      format: "html", html: "", suggestedName: "note.html",
    })).rejects.toMatchObject({ code: "DISK_FULL" });
    expect(io.revokeGrant).toHaveBeenCalledOnce();
  });

  it("rejects an unavailable owner before opening a dialog", async () => {
    const io = worker();
    const service = new ExportService(new GrantTable(), io as unknown as IoWorkerSupervisor);
    ownerLive = false;
    await expect(service.export(context, {
      format: "html", html: "", suggestedName: "note.html",
    })).rejects.toMatchObject({ code: "FORBIDDEN_SENDER" });
    expect(electron.showSaveDialog).not.toHaveBeenCalled();
    expect(io.registerGrant).not.toHaveBeenCalled();
  });

  it("rejects a closed owner when PDF construction returns", async () => {
    const io = worker();
    const buildPdf = vi.fn(async () => {
      ownerLive = false;
      return new Uint8Array();
    });
    const service = new ExportService(new GrantTable(), io as unknown as IoWorkerSupervisor, buildPdf);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/note.pdf" });

    await expect(service.export(context, {
      format: "pdf", html: "", suggestedName: "note.pdf",
      options: { pageSize: "A4", margins: { top: 1, left: 1, bottom: 1, right: 1 }, printBackground: false },
    })).rejects.toMatchObject({ code: "FORBIDDEN_SENDER" });
    expect(buildPdf).toHaveBeenCalledOnce();
    expect(io.registerGrant).not.toHaveBeenCalled();
  });

  it("reclaims a late worker grant without registering it locally or writing", async () => {
    const io = worker();
    const grants = new GrantTable();
    const register = vi.spyOn(grants, "register");
    const service = new ExportService(grants, io as unknown as IoWorkerSupervisor);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/note.html" });
    io.registerGrant.mockImplementationOnce(async (_window, _grant, filePath) => {
      ownerLive = false;
      return { ok: true, value: { canonicalPath: filePath, name: "note.html" } };
    });

    await expect(service.export(context, {
      format: "html", html: "", suggestedName: "note.html",
    })).rejects.toMatchObject({ code: "FORBIDDEN_SENDER" });
    expect(register).not.toHaveBeenCalled();
    expect(io.writeExport).not.toHaveBeenCalled();
    expect(io.revokeGrant).toHaveBeenCalledWith(4, io.registerGrant.mock.calls[0]?.[1]);
    expect(grants.entries(4)).toEqual([]);
  });

  it("cleans local and worker grants when send authorization expires", async () => {
    const io = worker();
    const grants = new GrantTable();
    const service = new ExportService(grants, io as unknown as IoWorkerSupervisor);
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: "/tmp/note.html" });
    const denied = serviceError("FORBIDDEN_SENDER", "sender.forbidden");
    io.writeExport.mockImplementationOnce(async (_id, _grant, _bytes, authorize) => {
      await Promise.resolve();
      ownerLive = false;
      authorize();
      throw new Error("Unauthorized export sent");
    });
    io.revokeGrant.mockRejectedValueOnce(new Error("worker cleanup failed"));

    await expect(service.export(context, {
      format: "html", html: "", suggestedName: "note.html",
    })).rejects.toMatchObject(denied);
    expect(io.revokeGrant).toHaveBeenCalledOnce();
    expect(grants.entries(4)).toEqual([]);
  });
});
