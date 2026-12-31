import path from "node:path";
import { expect, test } from "@playwright/test";
import { clickMenuItem, closeEditor, DOCUMENT_END, launchEditor, repositoryRoot } from "./helpers";

const largeFixturePath = path.join(repositoryRoot, "test/fixtures/big/large-50kb.md");

test("diagnostic: real wheel capture and restore ordering", async () => {
  const { application, page } = await launchEditor(largeFixturePath);
  try {
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="editor"] .cm-scroller');
    if (!scroller) throw new Error("missing scroller");
    const log: unknown[] = []; let dropped = 0; (globalThis as unknown as { __r201Trace: unknown[]; __r201Dropped: () => number }).__r201Trace = log; (globalThis as unknown as { __r201Dropped: () => number }).__r201Dropped = () => dropped;
    (globalThis as unknown as { __r201Hook: (event: object) => void }).__r201Hook = (event) => { if (log.length < 600) log.push(event); else dropped += 1; };
    const snap = (kind: string, extra: Record<string, unknown> = {}) => { if (log.length < 600) log.push({kind, t:performance.now(), top:scroller.scrollTop, max:scroller.scrollHeight-scroller.clientHeight, width:scroller.clientWidth, focus:document.activeElement?.className, mode:document.querySelector<HTMLElement>("#workspace")?.dataset["viewMode"], ...extra}); else dropped += 1; };
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    if (!descriptor?.get || !descriptor.set) throw new Error("missing native setter");
    Object.defineProperty(scroller, "scrollTop", { configurable:true, get() { return descriptor.get!.call(this); }, set(value: number) { const before=descriptor.get!.call(this) as number; descriptor.set!.call(this,value); snap("setter", {before, target:value, after:descriptor.get!.call(this), stack:new Error().stack?.split("\n").slice(2,5)}); } });
    for (const type of ["scroll", "wheel", "keydown", "keyup"]) document.addEventListener(type, (e) => snap(type, {trusted:e.isTrusted}), true);
    const workspace=document.querySelector<HTMLElement>("#workspace")!; new MutationObserver(() => snap("mode")).observe(workspace,{attributes:true,attributeFilter:["data-view-mode"]});
    snap("installed");
  });

    const editor = page.getByTestId("editor");
    const scroller = editor.locator(".cm-scroller");
    const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
    await editor.locator(".cm-content").click();
    await page.keyboard.press(DOCUMENT_END);
    await expect(editor.locator(".cm-activeLine")).toBeInViewport();
    await clickMenuItem(application, "view-editor");
    await expect(page.getByTestId("preview")).toBeHidden();
    await scroller.hover();
    const before = await scrollTop();
    await page.mouse.wheel(0, -1000);
    await expect.poll(scrollTop).toBeLessThan(before - 500);
    const afterSample = await scroller.evaluate((element) => ({ value:element.scrollTop, time:performance.now() }));
    const after = afterSample.value;
    console.log("R201_AFTER", JSON.stringify(afterSample));
    await clickMenuItem(application, "view-preview");
    await expect(editor).toBeHidden();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+1" : "Control+1");
    await expect(editor).toBeVisible();
    const expected = after + (process.env["R201_NEGATIVE"] === "1" ? 123 : 0);
    await expect.poll(() => scroller.evaluate((element, target) => {
      const top = element.scrollTop;
      if (top === target) (globalThis as unknown as { __r201Hook?: (event: object) => void }).__r201Hook?.({kind:"first-equality", t:performance.now(), top});
      return top;
    }, expected)).toBe(expected);
    await page.evaluate(async () => {
      const hook = (globalThis as unknown as { __r201Hook?: (event: object) => void }).__r201Hook;
      for (let frame = 1; frame <= 2; frame += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        hook?.({kind:`after-frame-${String(frame)}`, t:performance.now(), top:document.querySelector<HTMLElement>(".cm-scroller")?.scrollTop});
      }
    });
    await scroller.hover();
    await page.mouse.wheel(0, -700);
    await expect.poll(scrollTop).toBeLessThan(after - 350);
    const afterNewInput = await scrollTop();
    await clickMenuItem(application, "view-preview");
    await expect(editor).toBeHidden();
    await clickMenuItem(application, "view-split");
    await expect(editor).toBeVisible();
    await expect.poll(scrollTop).toBe(afterNewInput);
  } finally {
    try { console.log("R201_TRACE", JSON.stringify(await page.evaluate(() => ({events:(globalThis as unknown as { __r201Trace?: unknown[] }).__r201Trace ?? [],dropped:(globalThis as unknown as { __r201Dropped?: () => number }).__r201Dropped?.() ?? 0})))); } finally { await closeEditor(application, page); }
  }
});
