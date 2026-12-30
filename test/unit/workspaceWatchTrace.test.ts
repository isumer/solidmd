import { afterEach, describe, expect, it, vi } from "vitest";

describe("workspace watcher diagnostics", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each([undefined, "0"])("stays silent when the opt-in is %s", async (setting) => {
    vi.stubEnv("SOLIDMD_WORKSPACE_WATCH_TRACE", setting);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { traceWorkspaceWatch } = await import("../../src/io-worker/services/workspaceWatchTrace");

    traceWorkspaceWatch("raw", "rename", "dirty.md");

    expect(log).not.toHaveBeenCalled();
  });

  it("reports registration and fixture events, masks other names and caps output", async () => {
    vi.stubEnv("SOLIDMD_WORKSPACE_WATCH_TRACE", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { traceWorkspaceWatch } = await import("../../src/io-worker/services/workspaceWatchTrace");

    traceWorkspaceWatch("watch-registered");
    traceWorkspaceWatch("raw", "rename", "dirty.md");
    traceWorkspaceWatch("raw", "change", "personal-notes.md");
    for (let i = 0; i < 46; i += 1) traceWorkspaceWatch("worker-send", "changed", "dirty.md");

    expect(log).toHaveBeenNthCalledWith(1, "[workspace-watch]", JSON.stringify({
      stage: "watch-registered",
    }));
    expect(log).toHaveBeenNthCalledWith(2, "[workspace-watch]", JSON.stringify({
      stage: "raw", event: "rename", fixture: "dirty.md",
    }));
    expect(log).toHaveBeenNthCalledWith(3, "[workspace-watch]", JSON.stringify({
      stage: "raw", event: "change", fixture: "other",
    }));
    expect(log).toHaveBeenCalledTimes(48);
  });
});
