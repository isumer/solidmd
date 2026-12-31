import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import {
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    // helpers.ts prewarms Electron on import; this test must remain a unit test.
    spawnSync: vi.fn(() => ({ error: new Error("prewarm suppressed") })),
  };
});

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  return {
    ...actual,
    createRequire: vi.fn(() => () => undefined),
  };
});

vi.mock("@playwright/test", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@playwright/test")>();
  return {
    ...actual,
    _electron: { ...actual._electron, launch: vi.fn() },
  };
});

import {
  closeEditor,
  launchEditor,
  removeProfileDirectory,
  runCleanupSteps,
  runWithCleanup,
} from "../e2e/helpers";

let temporaryRoot: string | undefined;

async function createProfile(name = "solidmd-userdata-unit"): Promise<string> {
  temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-profile-cleanup-unit-"));
  const profile = path.join(temporaryRoot, name);
  await fs.mkdir(profile);
  return profile;
}

function accessDenied(): NodeJS.ErrnoException {
  return Object.assign(new Error("controlled access denial"), { code: "EACCES" });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(electron.launch).mockReset();
  vi.useRealTimers();
  if (temporaryRoot !== undefined) {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
    temporaryRoot = undefined;
  }
});

it("launchEditor keeps the launch sentinel when real profile cleanup rejects", async () => {
  const profile = await createProfile();
  const primary = new Error("launch sentinel");
  const originalRm = fs.rm.bind(fs);
  let rmAttempts = 0;
  vi.mocked(electron.launch).mockRejectedValue(primary);
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === profile) {
      rmAttempts += 1;
      throw accessDenied();
    }
    return originalRm(target, options);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await expect(launchEditor(undefined, profile)).rejects.toBe(primary);

  expect(rmAttempts).toBe(20);
  expect(warn).toHaveBeenCalledWith(
    "E2E cleanup also failed while handling another error",
  );
});

it("firstWindow keeps its sentinel and attempts close and profile cleanup", async () => {
  const profile = await createProfile();
  const primary = new Error("firstWindow sentinel");
  const originalRm = fs.rm.bind(fs);
  let rmAttempts = 0;
  const application = {
    firstWindow: vi.fn().mockRejectedValue(primary),
    close: vi.fn().mockRejectedValue(new Error("secondary close error")),
  } as unknown as ElectronApplication;
  vi.mocked(electron.launch).mockResolvedValue(application);
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === profile) {
      rmAttempts += 1;
      throw accessDenied();
    }
    return originalRm(target, options);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await expect(launchEditor(undefined, profile)).rejects.toBe(primary);

  expect(application.close).toHaveBeenCalledOnce();
  expect(rmAttempts).toBe(20);
  expect(warn).toHaveBeenCalledWith(
    "E2E cleanup also failed while handling another error",
  );
});

it("closeEditor keeps its close sentinel and still attempts profile cleanup", async () => {
  const profile = await createProfile();
  const primary = new Error("close sentinel");
  const originalRm = fs.rm.bind(fs);
  let rmAttempts = 0;
  const application = {
    evaluate: vi.fn().mockResolvedValue(profile),
    process: vi.fn().mockReturnValue({ exitCode: 0, signalCode: null }),
    close: vi.fn().mockRejectedValue(primary),
  } as unknown as ElectronApplication;
  const page = {
    getByTestId: vi.fn().mockReturnValue({
      waitFor: vi.fn().mockRejectedValue(new Error("close prompt unavailable")),
    }),
  } as unknown as Page;
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === profile) {
      rmAttempts += 1;
      throw accessDenied();
    }
    return originalRm(target, options);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await expect(closeEditor(application, page)).rejects.toBe(primary);

  expect(rmAttempts).toBe(20);
  expect(warn).toHaveBeenCalledWith(
    "E2E cleanup also failed while handling another error",
  );
});

it("runWithCleanup preserves body identity and runs every cleanup in order", async () => {
  const primary = new Error("body sentinel");
  const order: string[] = [];

  await expect(runWithCleanup(async () => {
    order.push("body");
    throw primary;
  }, [
    async () => {
      order.push("first cleanup");
      throw accessDenied();
    },
    async () => {
      order.push("second cleanup");
    },
  ])).rejects.toBe(primary);

  expect(order).toEqual(["body", "first cleanup", "second cleanup"]);
});

it("keeps the primary error and runs later cleanup after another cleanup fails", async () => {
  const primary = new Error("launch sentinel");
  const cleanupError = accessDenied();
  const failedCleanup = vi.fn(async () => {
    throw cleanupError;
  });
  const laterCleanup = vi.fn(async () => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  await expect(runCleanupSteps([
    failedCleanup,
    laterCleanup,
  ], { error: primary })).rejects.toBe(primary);

  expect(failedCleanup).toHaveBeenCalledOnce();
  expect(laterCleanup).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(
    "E2E cleanup also failed while handling another error",
  );
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("EACCES"));
});

it("keeps cleanup-only failure visible without exposing the filesystem error", async () => {
  const failedCleanup = vi.fn(async () => {
    throw Object.assign(new Error("denied /private/profile"), { code: "EACCES" });
  });
  const laterCleanup = vi.fn(async () => undefined);

  await expect(runCleanupSteps([
    failedCleanup,
    laterCleanup,
  ])).rejects.toThrow("E2E cleanup did not complete");

  expect(failedCleanup).toHaveBeenCalledOnce();
  expect(laterCleanup).toHaveBeenCalledOnce();
});

it("rejects persistent profile removal failure directly", async () => {
  const profile = await createProfile();
  const originalRm = fs.rm.bind(fs);
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === profile) throw accessDenied();
    return originalRm(target, options);
  });

  await expect(removeProfileDirectory(profile)).rejects.toThrow(
    "E2E profile cleanup did not complete after retries",
  );
});

it("removes a profile after a successful recursive rm", async () => {
  const profile = await createProfile();
  const stat = fs.stat.bind(fs);

  await removeProfileDirectory(profile);

  await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
});

it("accepts ENOENT as proof that the profile is absent", async () => {
  const profile = await createProfile();
  const originalRm = fs.rm.bind(fs);
  const stat = fs.stat.bind(fs);
  await originalRm(profile, { recursive: true, force: true });

  await removeProfileDirectory(profile);

  await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retries a transient stat EACCES instead of treating it as absence", async () => {
  const profile = await createProfile();
  const originalStat = fs.stat.bind(fs);
  const denied = accessDenied();
  let statAttempts = 0;
  vi.spyOn(fs, "stat").mockImplementation(async (target, options) => {
    if (target === profile) {
      statAttempts += 1;
      if (statAttempts === 1) throw denied;
    }
    return originalStat(target, options);
  });

  await removeProfileDirectory(profile);

  expect(statAttempts).toBe(2);
  await expect(originalStat(profile)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects after all deletion attempts are denied", async () => {
  const profile = await createProfile();
  const originalRm = fs.rm.bind(fs);
  const denied = accessDenied();
  let rmAttempts = 0;
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === profile) {
      rmAttempts += 1;
      throw denied;
    }
    return originalRm(target, options);
  });

  await expect(removeProfileDirectory(profile)).rejects.toThrow(
    "E2E profile cleanup did not complete after retries",
  );

  expect(rmAttempts).toBe(20);
  await expect(fs.stat(profile)).resolves.toBeDefined();
});

it("rejects after all stat attempts are denied even if rm no longer finds the profile", async () => {
  const profile = await createProfile();
  const originalStat = fs.stat.bind(fs);
  const denied = accessDenied();
  let statAttempts = 0;
  vi.spyOn(fs, "stat").mockImplementation(async (target, options) => {
    if (target === profile) {
      statAttempts += 1;
      throw denied;
    }
    return originalStat(target, options);
  });

  await expect(removeProfileDirectory(profile)).rejects.toThrow(
    "E2E profile cleanup did not complete after retries",
  );

  expect(statAttempts).toBe(20);
  await vi.mocked(fs.stat).mockRestore();
  await expect(originalStat(profile)).rejects.toMatchObject({ code: "ENOENT" });
});

it("removes a profile recreated once after the first rm", async () => {
  const profile = await createProfile();
  const originalRm = fs.rm.bind(fs);
  let rmAttempts = 0;
  vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    if (target === profile) {
      rmAttempts += 1;
      await originalRm(target, options);
      if (rmAttempts === 1) await fs.mkdir(profile);
      return;
    }
    return originalRm(target, options);
  });
  const stat = fs.stat.bind(fs);

  await removeProfileDirectory(profile);

  expect(rmAttempts).toBe(2);
  await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not inspect or remove a basename outside the profile guard", async () => {
  const profile = await createProfile("out-of-scope-profile");
  const originalStat = fs.stat.bind(fs);
  const rm = vi.spyOn(fs, "rm");
  const stat = vi.spyOn(fs, "stat");

  await removeProfileDirectory(profile);

  expect(rm).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
  await expect(originalStat(profile)).resolves.toBeDefined();
});
