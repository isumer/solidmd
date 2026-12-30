import { promises as fs } from "node:fs";
import { execFile as execFileCallback } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import {
  closeEditor,
  launchEditor,
  repositoryRoot,
  PRIMARY_MODIFIER,
  stubOpenDialog,
} from "./helpers";

const workspaceFixture = path.join(repositoryRoot, "test/fixtures/workspace");
const execFile = promisify(execFileCallback);

async function denyDirectoryWrites(directory: string): Promise<() => Promise<void>> {
  if (process.platform === "win32") {
    const user = process.env["USERNAME"];
    if (!user) throw new Error("USERNAME is required for the permission test");
    await execFile("icacls", [directory, "/deny", `${user}:(OI)(CI)(W,D)`]);
    return async () => {
      await execFile("icacls", [directory, "/remove:d", user]);
    };
  }
  await fs.chmod(directory, 0o555);
  return async () => fs.chmod(directory, 0o700);
}

async function writeNumberedFiles(
  directory: string,
  count: number,
  contents: (index: number) => string,
): Promise<void> {
  for (let start = 0; start < count; start += 250) {
    const end = Math.min(start + 250, count);
    await Promise.all(Array.from({ length: end - start }, (_, offset) => {
      const index = start + offset;
      const name = `file-${String(index).padStart(4, "0")}.md`;
      return fs.writeFile(path.join(directory, name), contents(index), "utf8");
    }));
  }
}

function percentile95(values: readonly number[]): number {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.ceil(ordered.length * 0.95) - 1] ?? Number.POSITIVE_INFINITY;
}

async function openWorkspace(
  application: Awaited<ReturnType<typeof launchEditor>>["application"],
  page: Awaited<ReturnType<typeof launchEditor>>["page"],
  directory: string,
): Promise<void> {
  await stubOpenDialog(application, directory);
  await page.getByRole("button", { name: "Open Folder" }).click();
  await expect(page.getByTestId("workspace-tree")).toBeVisible();
}

test("Open Folder shows a lazy Markdown tree", {
  tag: "@AC-R11-01",
  annotation: { type: "AC-R11-01" },
}, async () => {
  const { application, page } = await launchEditor();
  try {
    await openWorkspace(application, page, workspaceFixture);
    const rows = page.getByTestId("workspace-row");
    await expect(rows).toHaveText([
      "empty",
      "notes",
      "about.md",
      "getting-started.md",
      "README.md",
    ]);
    await expect(page.getByText("data.json", { exact: true })).toHaveCount(0);
    await expect(page.getByText(".hidden.md", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "notes" }).click();
    await expect(page.getByRole("button", { name: "daily.md" })).toBeVisible();
  } finally {
    await closeEditor(application, page);
  }
});

test.describe("a 5,000-file folder", () => {
  // Writing and removing 5,000 files takes seconds on a Windows runner; the
  // hooks keep that time outside the test's own timeout.
  let root = "";

  test.beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-workspace-large-"));
    const bulk = path.join(root, "bulk");
    await fs.mkdir(bulk);
    await writeNumberedFiles(bulk, 5_000, () => "# Entry\n");
  });

  test.afterAll(async () => {
    if (root !== "") {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("a second expand reuses loaded children and keeps editing responsive", {
    tag: "@AC-R11-02",
    annotation: { type: "AC-R11-02" },
  }, async () => {
    const { application, page } = await launchEditor();
    try {
      await openWorkspace(application, page, root);
      const folder = page.getByRole("button", { name: "bulk" });
      await folder.click();
      const editor = page.getByTestId("editor").locator(".cm-content");
      await editor.click();
      await page.keyboard.type("responsive");
      await expect(editor).toContainText("responsive");
      await expect(page.getByTestId("workspace-row")).toHaveCount(5_001);
      const durations = await page.evaluate(async () => {
        const button = document.querySelector<HTMLButtonElement>('button[data-path="bulk"]');
        const samples: number[] = [];
        for (let index = 0; index < 30; index += 1) {
          button?.click();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const started = performance.now();
          button?.click();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          samples.push(performance.now() - started);
        }
        return samples;
      });
      await expect(page.locator('[data-testid="workspace-row"]:visible')).toHaveCount(5_001);
      console.log(`AC-R11-02 expand p95 ${percentile95(durations).toFixed(1)} ms`);
      expect(durations).toHaveLength(30);
      expect(percentile95(durations)).toBeLessThan(500);
    } finally {
      await closeEditor(application, page);
    }
  });
});

test("the workspace filter keeps matching file ancestors", {
  tag: "@AC-R11-03",
  annotation: { type: "AC-R11-03" },
}, async () => {
  const { application, page } = await launchEditor();
  try {
    await openWorkspace(application, page, workspaceFixture);
    await page.getByRole("button", { name: "notes" }).click();
    await expect(page.getByRole("button", { name: "daily.md" })).toBeVisible();

    const filter = page.getByRole("searchbox", { name: "Filter workspace" });
    await filter.fill("DAILY");
    await expect(page.getByTestId("workspace-row")).toHaveText(["notes", "daily.md"]);
    await filter.fill("missing");
    await expect(page.getByText("No matching files.", { exact: true })).toBeVisible();
  } finally {
    await closeEditor(application, page);
  }
});

test("clicking a workspace file opens and reuses its tab", {
  tag: "@AC-R11-04",
  annotation: { type: "AC-R11-04" },
}, async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-workspace-"));
  await writeNumberedFiles(temporaryDirectory, 31, (index) => {
    const heading = `# Workspace note ${String(index)}\n`;
    return (heading + "workspace text\n".repeat(8_000)).slice(0, 100 * 1024);
  });
  const { application, page } = await launchEditor();
  try {
    await openWorkspace(application, page, temporaryDirectory);
    const durations: number[] = [];
    for (let index = 0; index < 31; index += 1) {
      const name = `file-${String(index).padStart(4, "0")}.md`;
      const duration = await page.evaluate(({ fileName, marker }) =>
        new Promise<number>((resolve) => {
          const editor = document.querySelector("[data-testid=editor] .cm-content");
          const button = document.querySelector<HTMLButtonElement>(
            `button[data-path="${fileName}"]`,
          );
          const started = performance.now();
          const observer = new MutationObserver(() => {
            if (editor?.textContent?.includes(marker)) {
              observer.disconnect();
              requestAnimationFrame(() => resolve(performance.now() - started));
            }
          });
          observer.observe(editor ?? document.body, { childList: true, subtree: true });
          button?.click();
        }), { fileName: name, marker: `Workspace note ${String(index)}` });
      if (index > 0) {
        durations.push(duration);
      }
      if (index < 30) {
        await page.getByRole("button", { name: `Close ${name}` }).click();
        await expect(page.getByTestId("tab")).toHaveCount(0);
      }
    }
    console.log(`AC-R11-04 open p95 ${percentile95(durations).toFixed(1)} ms`);
    expect(durations).toHaveLength(30);
    expect(percentile95(durations)).toBeLessThan(100);
    await expect(page.getByTestId("tab")).toHaveCount(1);

    const tree = page.getByTestId("workspace-tree");
    await tree.getByRole("button", { name: "file-0029.md" }).click();
    await expect(page.getByTestId("editor")).toContainText("Workspace note 29");
    await expect(page.getByTestId("tab")).toHaveCount(2);
    await tree.getByRole("button", { name: "file-0030.md" }).click();
    await expect(page.getByTestId("editor")).toContainText("Workspace note 30");
    await expect(page.getByTestId("tab")).toHaveCount(2);
  } finally {
    await closeEditor(application, page);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("the workspace tree follows disk changes and preserves a dirty deleted file", {
  tag: "@AC-R11-05",
  annotation: { type: "AC-R11-05" },
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-workspace-watch-"));
  const cleanPath = path.join(root, "clean.md");
  const dirtyPath = path.join(root, "dirty.md");
  await fs.writeFile(cleanPath, "# Clean\n");
  await fs.writeFile(dirtyPath, "# Dirty\n");
  const traceFlag = process.env["SOLIDMD_WORKSPACE_WATCH_TRACE"];
  const trace = traceFlag === undefined ? process.platform === "darwin" : traceFlag === "1";
  const { application, page } = await launchEditor(undefined, {
    environment: { SOLIDMD_WORKSPACE_WATCH_TRACE: trace ? "1" : "0" },
  });
  const workerOutput: string[] = [];
  const stderr = application.process().stderr;
  const collectWorker = (chunk: Buffer): void => {
    if (workerOutput.length < 64) workerOutput.push(chunk.toString().slice(0, 2_048));
  };
  try {
    if (trace) {
      stderr?.on("data", collectWorker);
      await page.evaluate(() => {
        const events: { kind: string; fixture: string }[] = [];
        const stop = window.api.onWorkspaceChange(({ kind, path }) => {
          if (events.length === 48) return;
          const fixture = ["created.md", "dirty.md", "another.md", "clean.md"].includes(path)
            ? path : "other";
          events.push({ kind, fixture });
        });
        Object.assign(window, { readWorkspaceWatchTrace: () => { stop(); return events; } });
      });
    }
    await openWorkspace(application, page, root);
    await fs.writeFile(path.join(root, "created.md"), "# Created\n");
    await expect(page.getByRole("button", { name: "created.md" })).toBeVisible({ timeout: 1_000 });
    await fs.writeFile(dirtyPath, "# Changed\n");
    const changedFile = page.getByRole("button", { name: "dirty.md" });
    await expect(changedFile).toHaveAttribute("title", "Changed on disk", { timeout: 1_000 });
    await fs.writeFile(path.join(root, "another.md"), "# Another\n");
    await expect(page.getByRole("button", { name: "another.md" })).toBeVisible({ timeout: 1_000 });
    await expect(changedFile).toHaveAttribute("title", "Changed on disk", { timeout: 1_000 });

    await page.getByRole("button", { name: "clean.md" }).click();
    await expect(page.locator('[data-testid="tab"][data-name="clean.md"]')).toBeVisible();
    await fs.unlink(cleanPath);
    await expect(page.getByTestId("tab")).toHaveCount(0, { timeout: 1_000 });

    await page.getByRole("button", { name: "dirty.md" }).click();
    await expect(page.locator('[data-testid="tab"][data-name="dirty.md"]')).toBeVisible();
    await page.getByTestId("editor").locator(".cm-content").press("End");
    await page.keyboard.type("unsaved");
    await expect(page.getByTestId("tab-dirty")).toBeVisible();
    await fs.unlink(dirtyPath);
    await expect(page.getByTestId("tab")).toHaveCount(1, { timeout: 1_000 });
    await expect(page.getByTestId("tab-dirty")).toBeVisible();
  } finally {
    if (trace) {
      stderr?.off("data", collectWorker);
      const worker = workerOutput.join("").split("\n")
        .filter((line) => line.startsWith("[workspace-watch] "));
      console.log("Workspace watch worker:", worker.join("\n"));
      const renderer = await page.evaluate(() =>
        (window as Window & { readWorkspaceWatchTrace?: () => unknown })
          .readWorkspaceWatchTrace?.()).catch(() => undefined);
      console.log("Workspace watch renderer:", JSON.stringify(renderer));
    }
    await closeEditor(application, page);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("CmdOrCtrl+B persists the closed sidebar across a restart", {
  tag: "@AC-R11-06",
  annotation: { type: "AC-R11-06" },
}, async () => {
  const first = await launchEditor();
  await expect.poll(() => first.page.evaluate(() =>
    document.documentElement.dataset["sidebarShortcutReady"],
  )).toBe("true");
  await first.page.keyboard.press(`${PRIMARY_MODIFIER}+b`);
  await expect(first.page.getByRole("complementary", { name: "Workspace" })).toBeHidden();
  // Verify the single persisted toggle before the timing loop queues alternating writes.
  const settingsPath = path.join(first.userDataDir, "settings.json");
  const readSidebarPreference = async (): Promise<unknown> => {
    const settings = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, unknown>;
    return settings["workspaceSidebarOpen"];
  };
  await expect.poll(() => readSidebarPreference().catch(() => undefined)).toBe(false);
  await first.application.close();
  expect(await readSidebarPreference()).toBe(false);

  const second = await launchEditor(undefined, first.userDataDir);
  try {
    const sidebar = second.page.getByRole("complementary", { name: "Workspace" });
    await expect(sidebar).toBeHidden();
    const samples = await second.page.evaluate((useMeta) => {
      const sidebar = document.querySelector<HTMLElement>("#workspace-sidebar");
      const durations: number[] = [];
      let toggles = 0;
      for (let index = 0; index < 30; index += 1) {
        const before = sidebar?.hidden;
        const started = performance.now();
        document.dispatchEvent(new KeyboardEvent("keydown", {
          bubbles: true,
          code: "KeyB",
          key: "b",
          ctrlKey: !useMeta,
          metaKey: useMeta,
        }));
        durations.push(sidebar ? performance.now() - started : Number.POSITIVE_INFINITY);
        if (sidebar && sidebar.hidden !== before) toggles += 1;
      }
      return { durations, toggles };
    }, process.platform === "darwin");
    console.log(`AC-R11-06 toggle p95 ${percentile95(samples.durations).toFixed(1)} ms`);
    expect(samples.durations).toHaveLength(30);
    expect(samples.toggles).toBe(30);
    expect(percentile95(samples.durations)).toBeLessThan(50);
    await expect(sidebar).toBeHidden();
  } finally {
    await closeEditor(second.application, second.page);
  }
});

test("workspace file actions stay inside the root and keep state after failure", {
  tag: ["@AC-R11-07", "@AC-R11-08"],
  annotation: [{ type: "AC-R11-07" }, { type: "AC-R11-08" }],
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-workspace-actions-"));
  await fs.writeFile(path.join(root, "existing.md"), "existing");
  const outsideName = `outside-${path.basename(root)}.md`;
  const { application, page } = await launchEditor();
  try {
    await openWorkspace(application, page, root);
    const tree = page.getByTestId("workspace-tree");
    await tree.click({ button: "right" });
    await page.getByRole("button", { name: "New File" }).click();
    const create = page.getByRole("dialog", { name: "New file name" });
    await create.getByRole("textbox").fill(`../${outsideName}`);
    await create.getByRole("button", { name: "Create" }).click();
    await expect(page.getByTestId("status")).toContainText("request was not valid");
    await expect(fs.stat(path.join(root, "..", outsideName))).rejects.toMatchObject({
      code: "ENOENT",
    });

    await tree.click({ button: "right" });
    await page.getByRole("button", { name: "New File" }).click();
    await create.getByRole("textbox").fill("created.md");
    await create.getByRole("button", { name: "Create" }).click();
    await expect(tree.getByRole("button", { name: "created.md" })).toBeVisible();

    await tree.getByRole("button", { name: "created.md" }).click({ button: "right" });
    await page.getByRole("button", { name: "Rename" }).click();
    const rename = page.getByRole("dialog", { name: "Rename file" });
    await rename.getByRole("textbox").fill("existing.md");
    await rename.getByRole("button", { name: "Rename" }).click();
    await expect(page.getByTestId("status")).toHaveText(
      "Could not rename “created.md”: “existing.md” already exists.",
    );
    await expect(tree.getByRole("button", { name: "created.md" })).toBeVisible();
    await expect(tree.getByRole("button", { name: "existing.md" })).toBeVisible();
    await expect(fs.readFile(path.join(root, "created.md"), "utf8")).resolves.toBe("");
    await expect(fs.readFile(path.join(root, "existing.md"), "utf8")).resolves.toBe("existing");

    await tree.getByRole("button", { name: "created.md" }).click({ button: "right" });
    await page.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("dialog", { name: "Delete created.md?" })
      .getByRole("button", { name: "Delete" }).click();
    await expect(tree.getByRole("button", { name: "created.md" })).toHaveCount(0);
  } finally {
    await closeEditor(application, page);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a missing file failure names the entry and keeps disk and tree state", {
  tag: "@AC-R11-08",
  annotation: { type: "AC-R11-08" },
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-workspace-missing-"));
  const missing = path.join(root, "missing.md");
  await fs.writeFile(missing, "missing");
  await fs.writeFile(path.join(root, "kept.md"), "kept");
  const { application, page } = await launchEditor();
  try {
    await openWorkspace(application, page, root);
    const tree = page.getByTestId("workspace-tree");
    await tree.getByRole("button", { name: "missing.md" }).click({ button: "right" });
    await page.getByRole("button", { name: "Delete" }).click();
    const dialog = page.getByRole("dialog", { name: "Delete missing.md?" });
    await fs.unlink(missing);
    await expect(tree.getByRole("button", { name: "missing.md" })).toHaveCount(0);
    const treeBefore = await tree.getByTestId("workspace-row").allTextContents();

    await dialog.getByRole("button", { name: "Delete" }).click();

    await expect(page.getByTestId("status")).toHaveText(
      "Could not access “missing.md”: it was not found.",
    );
    await expect(tree.getByTestId("workspace-row")).toHaveText(treeBefore);
    await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(root, "kept.md"), "utf8")).resolves.toBe("kept");
  } finally {
    await closeEditor(application, page);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a permission failure names the entry and keeps disk and tree state", {
  tag: "@AC-R11-08",
  annotation: { type: "AC-R11-08" },
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-workspace-denied-"));
  const source = path.join(root, "protected.md");
  const target = path.join(root, "renamed.md");
  await fs.writeFile(source, "protected");
  const { application, page } = await launchEditor();
  let restore: (() => Promise<void>) | undefined;
  try {
    await openWorkspace(application, page, root);
    const tree = page.getByTestId("workspace-tree");
    await tree.getByRole("button", { name: "protected.md" }).click({ button: "right" });
    await page.getByRole("button", { name: "Rename" }).click();
    const dialog = page.getByRole("dialog", { name: "Rename file" });
    await dialog.getByRole("textbox").fill("renamed.md");
    restore = await denyDirectoryWrites(root);

    await dialog.getByRole("button", { name: "Rename" }).click();

    await expect(page.getByTestId("status")).toHaveText(
      "Could not access “protected.md”: permission was denied.",
    );
    await expect(tree.getByRole("button", { name: "protected.md" })).toBeVisible();
    await expect(tree.getByRole("button", { name: "renamed.md" })).toHaveCount(0);
    // The inherited Windows deny rule may also block the test from reopening the file.
    await restore();
    restore = undefined;
    await expect(fs.readFile(source, "utf8")).resolves.toBe("protected");
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await restore?.();
    await closeEditor(application, page);
    await fs.rm(root, { recursive: true, force: true });
  }
});
