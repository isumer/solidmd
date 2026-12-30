import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import {
  clickMenuItem,
  closeEditor,
  launchEditor,
  PRIMARY_MODIFIER,
  stubOpenDialog,
} from "./helpers";

const original = "south\nshared\ngreen";
const source = "north\nshared\nblue";

for (const scenario of ["tab switch", "closed target", "equal text", "second view", "history"]) {
  test(`Compare keeps the original right document as its write target (${scenario})`, async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-compare-target-"));
    const left = path.join(directory, "left.txt");
    const right = path.join(directory, "right.txt");
    const twin = path.join(directory, "twin.txt");
    await Promise.all([fs.writeFile(left, source), fs.writeFile(right, original), fs.writeFile(twin, original)]);
    const { application, page } = await launchEditor(scenario === "equal text" ? twin : left);
    try {
      const tab = (name: string) => page.getByTestId("tabs").locator(`[data-name="${name}.txt"]`);
      const editor = page.getByTestId("editor").locator(".cm-content");
      const open = async (file: string, name: string, content: string): Promise<void> => {
        await stubOpenDialog(application, file);
        await clickMenuItem(application, "file-open");
        await expect(tab(name)).toHaveAttribute("aria-selected", "true");
        await expect(editor.locator(".cm-line")).toHaveText(content.split("\n"));
      };
      if (scenario === "equal text") await open(left, "left", source);
      await open(right, "right", original);
      if (scenario === "second view") {
        await tab("right").click({ button: "right" });
        await page.getByRole("button", { name: "Clone to Other View" }).click();
        await expect(page.getByTestId("editor-two")).toBeVisible();
      }
      await clickMenuItem(application, "file-compare-open");
      const compare = page.getByTestId("compare-view");
      await expect(compare.getByTestId("compare-left-heading")).toHaveText("left.txt");
      await expect(compare.getByTestId("compare-right-heading")).toHaveText("right.txt");
      const apply = compare.getByTestId("compare-apply-1");
      await expect(apply).toBeVisible();
      if (scenario === "closed target") await tab("right").getByTestId("tab-close").click();
      if (scenario === "tab switch" || scenario === "second view") await tab("left").click();
      if (scenario === "equal text") {
        await tab("twin").click();
        await expect(tab("twin")).toHaveAttribute("aria-selected", "true");
        await expect(editor.locator(".cm-line")).toHaveText(original.split("\n"));
      }

      if (scenario === "history") {
        await apply.click();
        await expect(compare.locator(".compare-overview-marker")).toHaveCount(1);
        await compare.getByRole("button", { name: "Close compare" }).click();
        await expect(editor.locator(".cm-line")).toHaveText(["south", "shared", "blue"]);
        await editor.focus();
        await page.keyboard.press(`${PRIMARY_MODIFIER}+z`);
        await expect(editor.locator(".cm-line")).toHaveText(original.split("\n"));
        await page.keyboard.press(`${PRIMARY_MODIFIER}+Shift+z`);
        await expect(editor.locator(".cm-line")).toHaveText(["south", "shared", "blue"]);
        await page.keyboard.press(`${PRIMARY_MODIFIER}+z`);
      } else {
        if (await apply.isVisible()) await apply.click();
        await expect(compare).toBeHidden();
        const expected = scenario === "equal text" ? original : source;
        await expect(editor.locator(".cm-line")).toHaveText(expected.split("\n"));
        if (scenario === "second view") {
          await expect(page.getByTestId("editor-two").locator(".cm-line")).toHaveText(original.split("\n"));
        }
      }
    } finally {
      await closeEditor(application, page);
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
}
