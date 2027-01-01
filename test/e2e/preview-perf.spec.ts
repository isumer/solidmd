/* eslint-disable max-lines -- Performance criteria share one generated fixture and reporting helpers. */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test, type Page } from "@playwright/test";

import { traceScroll } from "./scrollTimeline";
import { expectWithinBudget } from "./budget";
import { correlateKeystroke, type ApplyStamp, type KeystrokeMeasure, type RenderStamp } from "./keystrokeCorrelation";
import {
  installScrollProbe,
  isScrollProbeDone,
  readScrollProbe,
  runSmoothScrollWithinBudget,
  startFlingScroll,
  stopScrollProbe,
  type LongAnimationFrame,
  type LongAnimationScript,
  type ScrollProbe,
  type ScrollProbeSnapshot,
} from "./scrollProbe";
import {
  clickMenuItem,
  closeEditor,
  DOCUMENT_START,
  repositoryRoot,
  launchEditor,
  stubOpenDialog,
} from "./helpers";

const run = promisify(execFile);
const SAMPLES = 30;
const TWENTY_MEGABYTES = "20971520";
const large50 = path.join(repositoryRoot, "test/fixtures/big/large-50kb.md");
const large500 = path.join(repositoryRoot, "test/fixtures/big/large-500kb.md");

let temporaryDirectory = "";
let large20 = "";

test.describe.configure({ timeout: 420_000 });

test.beforeAll(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-big-"));
  large20 = path.join(temporaryDirectory, "large-20mb.md");
  await run("node", [
    path.join(repositoryRoot, "test/fixtures/big/generate.mjs"),
    TWENTY_MEGABYTES,
    large20,
  ], { cwd: repositoryRoot });
});

test.afterAll(async () => {
  if (temporaryDirectory) {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(fraction * sorted.length) - 1),
  );
  return sorted[index] ?? 0;
}

function distribution(values: readonly number[]): string {
  return values.map((value) => value.toFixed(1)).join(", ");
}

function overKeystrokeBudget(samples: readonly number[], limitMs: number): string | null {
  const p95 = percentile(samples, 0.95);
  return p95 < limitMs ? null : `p95 ${p95.toFixed(1)} ms, limit ${String(limitMs)} ms`;
}

function report(label: string, values: readonly number[]): void {
  console.log(
    `${label}: n=${String(values.length)} min=${percentile(values, 0).toFixed(1)} ` +
    `p50=${percentile(values, 0.5).toFixed(1)} p95=${percentile(values, 0.95).toFixed(1)} ` +
    `max=${percentile(values, 1).toFixed(1)} ms`,
  );
  console.log(`${label} distribution: ${distribution(values)}`);
}

async function openPreview(
  page: Page,
  expectedHeading: string,
): Promise<void> {
  await expect(page.getByTestId("editor").locator(".cm-content")).toContainText(
    expectedHeading,
    { timeout: 10_000 },
  );
  await expect(page.getByTestId("preview").locator("h1").first()).toHaveText(
    expectedHeading.replace(/^#+\s*/u, ""),
    { timeout: 10_000 },
  );
}

interface PreviewApplySample {
  start: number;
  end: number;
  id: number;
  mode: string;
  complete: boolean;
  before: number;
  received: number;
  applied: number;
  flush?: { chapters: number; milliseconds: number };
}

interface LongTaskProbe {
  applies: PreviewApplySample[];
  longtasks: { start: number; duration: number }[];
  marks: { name: string; start: number }[];
  frames: LongAnimationFrame[];
}

const KEYSTROKE_MARKS = [
  "keystroke-start",
  "editor-update-start",
  "editor-state-hooks-start",
  "editor-state-hooks-end",
  "editor-change-hooks-start",
  "editor-change-hooks-end",
  "editor-document-hooks-start",
  "editor-document-hooks-end",
  "editor-update-end",
  "dirty-state-start",
  "dirty-state-end",
  "preview-scheduled",
  "preview-dispatch",
  "preview-response",
  "preview-apply-start",
  "preview-apply-end",
] as const;

type KeystrokeMark = typeof KEYSTROKE_MARKS[number];
type KeystrokeTimeline = Partial<Record<KeystrokeMark, number>>;

interface KeystrokeDiagnostics {
  readonly frames: LongAnimationFrame[];
  readonly timelines: KeystrokeTimeline[];
}

async function installKeystrokeMarkProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.addEventListener("keydown", () => {
      performance.mark("keystroke-start");
    }, { capture: true });
  });
}

function phaseDurations(
  timelines: readonly KeystrokeTimeline[],
  start: KeystrokeMark,
  end: KeystrokeMark,
): number[] {
  return timelines.flatMap((timeline) => {
    const phaseStart = timeline[start];
    const phaseEnd = timeline[end];
    return phaseStart === undefined || phaseEnd === undefined
      ? []
      : [Math.max(0, phaseEnd - phaseStart)];
  });
}

function reportKeystrokeDiagnostics(diagnostics: KeystrokeDiagnostics): void {
  const phases = [
    ["editor-transaction", "keystroke-start", "editor-update-start"],
    ["state-hooks", "editor-state-hooks-start", "editor-state-hooks-end"],
    ["change-hooks", "editor-change-hooks-start", "editor-change-hooks-end"],
    ["document-hooks", "editor-document-hooks-start", "editor-document-hooks-end"],
    ["deferred-dirty-state", "dirty-state-start", "dirty-state-end"],
    ["preview-schedule", "preview-scheduled", "preview-dispatch"],
    ["render-worker", "preview-dispatch", "preview-response"],
    ["preview-apply", "preview-apply-start", "preview-apply-end"],
  ] as const;
  for (const [label, start, end] of phases) {
    report(`AC-PERF-02 phase ${label}`, phaseDurations(diagnostics.timelines, start, end));
  }
  const windows = diagnostics.timelines.flatMap((timeline) => {
    const start = timeline["keystroke-start"];
    const end = timeline["preview-apply-end"];
    return start === undefined || end === undefined ? [] : [{ start, duration: end - start }];
  });
  const frames = diagnostics.frames.filter((frame) => windows.some((window) =>
    frame.start < window.start + window.duration &&
    frame.start + frame.duration > window.start));
  const frameText = frames.map((frame) => frameDiagnostics(frame, [frame])).join("; ");
  console.log(`AC-PERF-02 LoAF: n=${String(frames.length)} frames=[${frameText}]`);
}

interface KeystrokeProbe {
  installed: boolean;
  flush(): void;
  renders: { id: number; start: number }[];
  responses: { id: number; start: number }[];
  measures: KeystrokeMeasure[];
  applies: ApplyStamp[];
  longtasks: { start: number; duration: number }[];
  frames: LongAnimationFrame[];
}

interface KeystrokeTiming {
  id: number;
  start: number;
  duration: number;
  applyStart: number | null;
  applyEnd: number | null;
}

interface MacProcess {
  pid: number;
  parentPid: number;
  cpu: number;
  memory: number;
  state: string;
  command: string;
}

let previousMacProcesses: MacProcess[] = [];

function processLine(line: string): MacProcess | null {
  const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(.+)$/u.exec(line);
  if (match === null) {
    return null;
  }
  const [, pid = "", parentPid = "", cpu = "", memory = "", state = "", command = ""] = match;
  return {
    pid: Number(pid),
    parentPid: Number(parentPid),
    cpu: Number(cpu),
    memory: Number(memory),
    state,
    command,
  };
}

async function macProcesses(): Promise<MacProcess[]> {
  if (process.platform !== "darwin") {
    return [];
  }
  const { stdout } = await run("ps", [
    "-axo", "pid=,ppid=,%cpu=,%mem=,state=,comm=",
  ]);
  return stdout.split("\n").map(processLine).filter(
    (process): process is MacProcess => process !== null,
  );
}

async function rememberMacProcessTree(rootPid: number | undefined): Promise<void> {
  if (rootPid === undefined || process.platform !== "darwin") {
    return;
  }
  const processes = await macProcesses();
  const processIds = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of processes) {
      if (processIds.has(candidate.parentPid) && !processIds.has(candidate.pid)) {
        processIds.add(candidate.pid);
        changed = true;
      }
    }
  }
  previousMacProcesses = processes.filter((candidate) => processIds.has(candidate.pid));
}

async function reportMacProcessLoad(): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  const current = await macProcesses();
  const previousByPid = new Map(previousMacProcesses.map((entry) => [entry.pid, entry]));
  const survivors = current.filter((entry) =>
    previousByPid.get(entry.pid)?.command === entry.command);
  const summary = survivors.map((entry) =>
    `${String(entry.pid)}:${entry.command} cpu=${entry.cpu.toFixed(1)}% ` +
    `mem=${entry.memory.toFixed(1)}% state=${entry.state}`).join("; ");
  console.log(
    `AC-PERF-02 macOS start: previous=${String(previousMacProcesses.length)} ` +
    `survivors=${String(survivors.length)} load=${os.loadavg().map((load) =>
      load.toFixed(2)).join(",")} cores=${String(os.cpus().length)} ` +
    `processes=[${summary}]`,
  );
}

// Keep the browser patch together because page.evaluate serializes one closed function.
async function installKeystrokeProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const probe: KeystrokeProbe = {
      installed: false,
      flush: () => undefined,
      renders: [],
      responses: [],
      measures: [],
      applies: [],
      longtasks: [],
      frames: [],
    };
    (window as unknown as { __keystrokeProbe?: KeystrokeProbe }).__keystrokeProbe = probe;
    const instrumentedWorkers = new WeakSet<Worker>();
    let applyStart: RenderStamp | undefined;
    const nativeMark = performance.mark;
    const nativeMeasure = performance.measure;
    const nativePostMessage = Worker.prototype.postMessage;

    Object.defineProperty(performance, "mark", {
      configurable: true,
      value: function(
        name: string,
        options?: PerformanceMarkOptions,
      ): PerformanceMark {
        const mark = nativeMark.call(performance, name, options);
        const detail: unknown = mark.detail;
        const id = typeof detail === "object" && detail !== null && "id" in detail
          ? detail.id : detail;
        if (typeof id !== "number") return mark;
        if (name === "preview-apply-start") {
          applyStart = { id, start: mark.startTime };
        } else if (name === "preview-apply-end" && applyStart?.id === id) {
          probe.applies.push({ ...applyStart, end: mark.startTime });
          applyStart = undefined;
        }
        return mark;
      },
    });
    Object.defineProperty(performance, "measure", {
      configurable: true,
      value: function(...args: unknown[]): PerformanceMeasure {
        const measure = Reflect.apply(nativeMeasure, performance, args) as PerformanceMeasure;
        // An apply can run in a later task after the worker callback returns.
        const id: unknown = measure.detail;
        if (measure.name === "preview-latency" && typeof id === "number") {
          probe.measures.push({
            id, start: measure.startTime, duration: measure.duration,
          });
        }
        return measure;
      },
    });
    Object.defineProperty(Worker.prototype, "postMessage", {
      configurable: true,
      writable: true,
      value: function(this: Worker, ...argumentsList: unknown[]): void {
        const message = argumentsList[0] as { id?: unknown; op?: unknown } | undefined;
        if (message?.op === "render" && typeof message.id === "number") {
          if (!instrumentedWorkers.has(this)) {
            const handler = this.onmessage;
            if (handler !== null) {
              this.onmessage = (event: MessageEvent<unknown>): void => {
                const response = event.data as { id?: unknown; op?: unknown } | null;
                if (response !== null && typeof response === "object" &&
                  response.op !== "pong" && typeof response.id === "number") {
                  probe.responses.push({ id: response.id, start: performance.now() });
                }
                handler.call(this, event);
              };
            }
            instrumentedWorkers.add(this);
          }
          probe.renders.push({ id: message.id, start: performance.now() });
        }
        Reflect.apply(nativePostMessage, this, argumentsList);
      },
    });
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType === "longtask") {
          probe.longtasks.push({ start: entry.startTime, duration: entry.duration });
        } else if (entry.entryType === "long-animation-frame") {
          const frame = entry as PerformanceEntry & {
            blockingDuration: number;
            renderStart: number;
            styleAndLayoutStart: number;
            scripts: LongAnimationScript[];
          };
          probe.frames.push({
            start: frame.startTime,
            duration: frame.duration,
            blockingDuration: frame.blockingDuration,
            renderStart: frame.renderStart,
            styleAndLayoutStart: frame.styleAndLayoutStart,
            scripts: frame.scripts.map((script) => ({
              duration: script.duration,
              forcedStyleAndLayoutDuration: script.forcedStyleAndLayoutDuration,
              invoker: script.invoker,
              sourceFunctionName: script.sourceFunctionName,
              sourceURL: script.sourceURL,
            })),
          });
        }
      }
    });
    observer.observe({ entryTypes: ["longtask", "long-animation-frame"] });
    probe.flush = () => {
      observer.takeRecords();
    };
    probe.installed = true;
  });
}

function beginLongTaskProbe(measurePreviewApply: boolean): void {
  const probe: LongTaskProbe = { longtasks: [], marks: [], frames: [], applies: [] };
  const scope = window as Window & {
    __longTaskProbe?: LongTaskProbe;
    measurePreviewApply?: boolean;
  };
  scope.__longTaskProbe = probe;
  if (measurePreviewApply) scope.measurePreviewApply = true;
  const isApplySample = (detail: unknown): detail is Omit<PreviewApplySample, "end"> => {
    if (typeof detail !== "object" || detail === null) return false;
    const { id, start, mode, complete, before, received, applied, flush } =
      detail as Partial<Omit<PreviewApplySample, "end">>;
    return typeof id === "number" && typeof start === "number" &&
      typeof mode === "string" && typeof complete === "boolean" &&
      typeof before === "number" && typeof received === "number" && typeof applied === "number" &&
      (flush === undefined || (typeof flush === "object" && flush !== null &&
        typeof flush.chapters === "number" && typeof flush.milliseconds === "number"));
  };
  let nextApply = 0;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.entryType === "longtask") {
        probe.longtasks.push({ start: entry.startTime, duration: entry.duration });
      } else if (entry.entryType === "mark") {
        probe.marks.push({ name: entry.name, start: entry.startTime });
        if (measurePreviewApply && entry.name === "preview-apply-end") {
          const detail: unknown = (entry as PerformanceMark).detail;
          if (isApplySample(detail)) {
            probe.applies[nextApply] = { ...detail, end: entry.startTime };
            nextApply = (nextApply + 1) % 512;
          }
        }
      } else if (entry.entryType === "long-animation-frame") {
        const frame = entry as PerformanceEntry & LongAnimationFrame;
        probe.frames.push({
          start: frame.startTime,
          duration: frame.duration,
          blockingDuration: frame.blockingDuration,
          renderStart: frame.renderStart,
          styleAndLayoutStart: frame.styleAndLayoutStart,
          scripts: frame.scripts.map((script) => ({
            duration: script.duration,
            forcedStyleAndLayoutDuration: script.forcedStyleAndLayoutDuration,
            invoker: script.invoker,
            sourceFunctionName: script.sourceFunctionName,
            sourceURL: script.sourceURL,
          })),
        });
      }
    }
  }).observe({ entryTypes: ["longtask", "mark", "long-animation-frame"] });
}

async function startLongTaskProbe(page: Page, measurePreviewApply = false): Promise<void> {
  await page.evaluate(beginLongTaskProbe, measurePreviewApply);
}

test("the long-task probe keeps structured apply samples when numeric IDs fill the mark stream", async () => {
  const { application, page } = await launchEditor();
  try {
    await startLongTaskProbe(page, true);
    const sample = {
      start: 1, id: 42, mode: "append", complete: true, before: 12, received: 3, applied: 3,
      flush: { chapters: 1, milliseconds: 2 },
    };
    await page.evaluate((detail) => {
      performance.mark("preview-apply-end", { detail });
      for (let id = 100; id < 613; id += 1) {
        performance.mark("preview-apply-end", { detail: id });
      }
      performance.mark("apply-sample-test-complete");
    }, sample);
    await expect.poll(() => page.evaluate(() => {
      const probe = (window as unknown as { __longTaskProbe: LongTaskProbe }).__longTaskProbe;
      return probe.marks.some(({ name }) => name === "apply-sample-test-complete");
    })).toBe(true);
    const applies = await page.evaluate(() =>
      (window as unknown as { __longTaskProbe: LongTaskProbe }).__longTaskProbe.applies);
    expect(applies).toContainEqual({ ...sample, end: expect.any(Number) });
    expect(applies.every(({ id }) => typeof id === "number")).toBe(true);
  } finally {
    await closeEditor(application, page);
  }
});

function failingApplyDiagnostics(
  tasks: readonly { start: number; duration: number }[],
  applies: readonly PreviewApplySample[],
): string {
  if (tasks.length === 0) return "";
  const overlaps = applies.filter(({ start, end }) =>
    tasks.some((task) => start < task.start + task.duration && end > task.start)
  );
  overlaps.sort((left, right) => left.start - right.start);
  return ` preview applies=${JSON.stringify(overlaps)}`;
}

function frameDiagnostics(
  task: { start: number; duration: number },
  frames: readonly LongAnimationFrame[],
): string {
  const taskEnd = task.start + task.duration;
  const overlapping = frames.filter((frame) =>
    frame.start < taskEnd && frame.start + frame.duration > task.start);
  return overlapping.map((frame) => {
    const renderDelay = frame.renderStart > 0
      ? frame.renderStart - frame.start
      : frame.duration;
    const preLayout = frame.styleAndLayoutStart > 0
      ? frame.styleAndLayoutStart - frame.renderStart
      : 0;
    const styleLayoutPaint = frame.styleAndLayoutStart > 0
      ? frame.start + frame.duration - frame.styleAndLayoutStart
      : 0;
    const scripts = frame.scripts.map((script) => {
      const source = script.sourceURL.split("/").at(-1) ?? script.sourceURL;
      return `${script.sourceFunctionName || script.invoker || "anonymous"} ` +
        `${script.duration.toFixed(1)} ms forcedStyle=` +
        `${script.forcedStyleAndLayoutDuration.toFixed(1)} ms source=${source}`;
    }).join("; ");
    return `start ${frame.start.toFixed(1)} ms duration ${frame.duration.toFixed(1)} ms ` +
      `blocking=${frame.blockingDuration.toFixed(1)} ms ` +
      `renderDelay=${renderDelay.toFixed(1)} ms ` +
      `preLayout=${preLayout.toFixed(1)} ms ` +
      `styleLayoutPaint=${styleLayoutPaint.toFixed(1)} ms scripts=[${scripts}]`;
  }).join("; ");
}

function openTaskDiagnostics(
  tasks: readonly { start: number; duration: number }[],
  marks: readonly { name: string; start: number }[],
  frames: readonly LongAnimationFrame[],
): string {
  const largest = tasks.reduce<typeof tasks[number] | undefined>(
    (current, task) => current === undefined || task.duration > current.duration
      ? task
      : current,
    undefined,
  );
  if (largest === undefined) {
    return "largest=none marks=[] frames=[]";
  }
  const taskEnd = largest.start + largest.duration;
  const nearby = marks.filter((mark) =>
    mark.start >= largest.start - 50 && mark.start <= taskEnd + 50);
  const markSummary = nearby.map((mark) =>
    `${mark.name}@${mark.start.toFixed(1)}`).join(", ");
  return `largest=start ${largest.start.toFixed(1)} ms duration ` +
    `${largest.duration.toFixed(1)} ms marks=[${markSummary}] ` +
    `frames=[${frameDiagnostics(largest, frames)}]`;
}

function phaseDuration(
  marks: readonly { name: string; start: number }[],
  startName: string,
  endName: string,
): number | undefined {
  const start = marks.find((mark) => mark.name === startName)?.start;
  const end = marks.find((mark) => mark.name === endName)?.start;
  return start === undefined || end === undefined ? undefined : end - start;
}

function phaseSummary(
  marks: readonly { name: string; start: number }[],
): string {
  const openStart = marks.find((mark) => mark.name === "open-20mb-start")?.start;
  const openMarks = openStart === undefined
    ? marks
    : marks.filter((mark) => mark.start >= openStart);
  const phases = [
    ["editable", "open-20mb-start", "open-20mb-editable"],
    ["firstPreview", "open-20mb-start", "open-20mb-first-preview"],
    ["warm", "preview-sanitize-warm-start", "preview-sanitize-warm-end"],
    ["sanitize", "preview-sanitize-start", "preview-sanitize-end"],
    ["rewrite", "preview-rewrite-start", "preview-rewrite-end"],
    ["dom", "preview-dom-start", "preview-dom-end"],
    ["apply", "preview-apply-start", "preview-apply-end"],
  ] as const;
  return phases.map(([label, start, end]) => {
    const duration = phaseDuration(openMarks, start, end);
    return `${label}=${duration === undefined ? "missing" : duration.toFixed(1)}ms`;
  }).join(" ");
}

function markedFrameDiagnostics(
  marks: readonly { name: string; start: number }[],
  frames: readonly LongAnimationFrame[],
  startName: string,
  endName: string,
): string {
  const start = marks.find((mark) => mark.name === startName)?.start;
  const end = marks.find((mark) => mark.name === endName)?.start;
  if (start === undefined || end === undefined) {
    return "window-missing";
  }
  return frameDiagnostics({ start, duration: end - start }, frames) || "none";
}

async function openLargeThroughMenu(
  application: Awaited<ReturnType<typeof launchEditor>>["application"],
  page: Page,
  filePath: string,
): Promise<void> {
  await stubOpenDialog(application, filePath);
  await expect.poll(() => application.evaluate(({ Menu }) =>
    Boolean(Menu.getApplicationMenu()?.getMenuItemById("file-open"))),
  { timeout: 5_000 }).toBe(true);
  const clicked = await application.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById("file-open");
    if (!item) {
      return false;
    }
    item.click();
    return true;
  });
  expect(clicked).toBe(true);
}

test("AC-PERF-10: opening a 20 MB document keeps every main-thread task under 100 ms", {
  tag: "@AC-PERF-10",
  annotation: { type: "AC-PERF-10" },
}, async () => {
  const firstLine = (await fs.readFile(large20, "utf8")).split("\n")[0] ?? "";
  await expectWithinBudget("AC-PERF-10 open", async () => {
    const { application, page } = await launchEditor();
    try {
      await startLongTaskProbe(page, true);
      await expect(page.getByTestId("editor").locator(".cm-content")).toBeVisible();
      await openLargeThroughMenu(application, page, large20);
      await expect(page.getByTestId("editor").locator(".cm-content")).toContainText(
        firstLine,
        { timeout: 30_000 },
      );
      const shownAt = await page.evaluate(() => performance.now());
      await expect(page.getByTestId("preview").locator("h1").first()).toHaveText(
        firstLine.replace(/^#+\s*/u, ""),
        { timeout: 30_000 },
      );
      // Observe the fill pass for a bounded performance window.
      await page.waitForTimeout(5_000);
      const probe = await page.evaluate(() => {
        const scope = window as unknown as { __longTaskProbe?: LongTaskProbe };
        return {
          longtasks: scope.__longTaskProbe?.longtasks ?? [],
          marks: scope.__longTaskProbe?.marks ?? [],
          frames: scope.__longTaskProbe?.frames ?? [],
          applies: scope.__longTaskProbe?.applies ?? [],
          blocks: document.querySelectorAll("#preview .preview-block").length,
        };
      });
      const afterOpen = probe.longtasks
        .filter((entry) => entry.start >= shownAt);
      const diagnostics = openTaskDiagnostics(afterOpen, probe.marks, probe.frames);
      console.log(
        `AC-PERF-10 open longtasks: n=${String(afterOpen.length)} ` +
        `max=${Math.max(...afterOpen.map((entry) => entry.duration), 0).toFixed(1)} ms ` +
        `blocks=${String(probe.blocks)}`,
      );
      console.log(`AC-PERF-10 open attribution: ${diagnostics}`);
      expect(probe.blocks).toBeGreaterThan(1);
      const failures = afterOpen.filter((entry) => entry.duration >= 100);
      return failures.length > 0
        ? `${diagnostics}${failingApplyDiagnostics(failures, probe.applies)}`
        : null;
    } finally {
      await rememberMacProcessTree(application.process().pid);
      await closeEditor(application, page);
    }
  });
});

async function placeCaretInFirstLine(page: Page): Promise<void> {
  const editor = page.getByTestId("editor").locator(".cm-content");
  await editor.click();
  await page.keyboard.press(DOCUMENT_START);
  // The editor wraps lines, so End targets the visual end of the heading's first line.
  await page.keyboard.press("End");
}

async function measureKeystrokes(
  page: Page,
  measureName: "preview-latency" | "preview-patch",
  diagnostics?: KeystrokeDiagnostics,
  diagnoseSlowSamples = false,
): Promise<number[]> {
  const heading = page.getByTestId("preview").locator("h1").first();
  await placeCaretInFirstLine(page);
  let suffix = "";
  for (let index = 0; index < 5; index += 1) {
    const character = String(index % 10);
    suffix += character;
    await page.keyboard.type(character);
    await expect(heading).toContainText(suffix, { timeout: 10_000 });
  }
  await page.evaluate(({ name, names }) => {
    performance.clearMeasures(name);
    for (const markName of names) performance.clearMarks(markName);
  }, { name: measureName, names: KEYSTROKE_MARKS });
  if (diagnoseSlowSamples) {
    await resetKeystrokeProbe(page);
  }

  const samples: number[] = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const character = String.fromCharCode(97 + (index % 26));
    suffix += character;
    await page.evaluate(({ name, names }) => {
      performance.clearMeasures(name);
      for (const markName of names) performance.clearMarks(markName);
    }, { name: measureName, names: KEYSTROKE_MARKS });
    await page.keyboard.type(character);
    await expect(heading).toContainText(suffix, { timeout: 10_000 });
    const result = await page.evaluate(({ collect, name, names }) => ({
      durations: performance.getEntriesByName(name, "measure")
        .map((entry) => entry.duration),
      timeline: collect ? Object.fromEntries(names.flatMap((markName) => {
        const entry = performance.getEntriesByName(markName, "mark").at(-1);
        return entry === undefined ? [] : [[markName, entry.startTime]];
      })) : {},
    }), {
      collect: diagnostics !== undefined,
      name: measureName,
      names: KEYSTROKE_MARKS,
    });
    const { durations } = result;
    expect(durations.length).toBeGreaterThanOrEqual(1);
    const duration = durations.at(-1) ?? 0;
    samples.push(duration);
    if (diagnostics !== undefined) {
      diagnostics.timelines.push(result.timeline);
    }
  }
  if (diagnoseSlowSamples) {
    const timings = await waitForKeystrokeTimings(page, samples.length);
    timings.forEach((timing, index) => {
      expect(timing.duration).toBeCloseTo(samples[index] ?? -1, 5);
      if (timing.duration >= 50) {
        reportSlowKeystroke(timing, index + 1);
      }
    });
  }
  if (diagnostics !== undefined) {
    diagnostics.frames.push(...await page.evaluate(() =>
      performance.getEntriesByType("long-animation-frame").map((entry) => {
        const frame = entry as PerformanceEntry & {
          blockingDuration: number;
          renderStart: number;
          styleAndLayoutStart: number;
          scripts: LongAnimationScript[];
        };
        return {
          start: frame.startTime,
          duration: frame.duration,
          blockingDuration: frame.blockingDuration,
          renderStart: frame.renderStart,
          styleAndLayoutStart: frame.styleAndLayoutStart,
          scripts: frame.scripts.map((script) => ({
            duration: script.duration,
            forcedStyleAndLayoutDuration: script.forcedStyleAndLayoutDuration,
            invoker: script.invoker,
            sourceFunctionName: script.sourceFunctionName,
            sourceURL: script.sourceURL,
          })),
        };
      })));
  }
  return samples;
}

async function resetKeystrokeProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const probe = (window as unknown as { __keystrokeProbe?: KeystrokeProbe })
      .__keystrokeProbe;
    if (probe !== undefined) {
      probe.flush();
      probe.renders.length = 0;
      probe.responses.length = 0;
      probe.measures.length = 0;
      probe.applies.length = 0;
      probe.longtasks.length = 0;
      probe.frames.length = 0;
    }
  });
}

interface SlowKeystrokeTiming extends KeystrokeTiming {
  renderStart: number;
  responseStart: number;
  longtasks: { start: number; duration: number }[];
  frames: LongAnimationFrame[];
}

async function readKeystrokeTimings(page: Page): Promise<SlowKeystrokeTiming[]> {
  const probe = await page.evaluate(() => {
    const active = (window as unknown as { __keystrokeProbe?: KeystrokeProbe }).__keystrokeProbe;
    if (active?.installed !== true) {
      throw new Error("AC-PERF-02 keystroke probe installation failed");
    }
    if (active.measures.length === 0) {
      throw new Error("AC-PERF-02 keystroke probe missed the latency measure");
    }
    const { renders, responses, applies, measures, longtasks, frames } = active;
    return { renders, responses, applies, measures, longtasks, frames };
  });
  return probe.measures.map((measure, index) => {
    const end = measure.start + measure.duration;
    try {
      const { render, response, apply } = correlateKeystroke(measure, probe);
      return {
        ...measure,
        applyStart: apply.start,
        applyEnd: apply.end,
        renderStart: render.start,
        responseStart: response.start,
        longtasks: probe.longtasks.filter((entry) =>
          entry.start < end && entry.start + entry.duration > measure.start),
        frames: probe.frames.filter((entry) =>
          entry.start < end && entry.start + entry.duration > measure.start),
      };
    } catch (error) {
      const distance = (time: number): number => Math.max(measure.start - time, time - end, 0);
      const nearby = <T extends { start: number }>(entries: readonly T[]): T[] =>
        entries.slice().sort((left, right) => distance(left.start) - distance(right.start)).slice(0, 4);
      throw new Error(`AC-PERF-02 keystroke probe ${(error as Error).message}: ${JSON.stringify({
        sample: index + 1, measure, end,
        renders: nearby(probe.renders),
        responses: nearby(probe.responses),
        applies: nearby(probe.applies),
      })}`);
    }
  });
}

async function readKeystrokeTiming(page: Page): Promise<SlowKeystrokeTiming> {
  const timing = (await readKeystrokeTimings(page)).at(-1);
  if (timing === undefined) {
    throw new Error("AC-PERF-02 keystroke probe missed the latency measure");
  }
  return timing;
}

async function waitForKeystrokeTimings(
  page: Page,
  count: number,
): Promise<SlowKeystrokeTiming[]> {
  await expect.poll(async () => {
    try {
      return (await readKeystrokeTimings(page)).length;
    } catch (error: unknown) {
      return error instanceof Error ? error.message : String(error);
    }
  }, { timeout: 10_000 }).toBe(count);
  return readKeystrokeTimings(page);
}

function reportSlowKeystroke(timing: SlowKeystrokeTiming, sample: number): void {
  const scheduler = timing.renderStart - timing.start;
  const worker = timing.responseStart - timing.renderStart;
  const apply = (timing.applyEnd ?? 0) - (timing.applyStart ?? 0);
  const known = scheduler + worker + apply;
  console.log(
    `AC-PERF-02 slow sample ${String(sample)}: request=${String(timing.id)} ` +
    `total=${timing.duration.toFixed(1)}ms ` +
    `scheduler=${scheduler.toFixed(1)}ms worker=${worker.toFixed(1)}ms ` +
    `rendererApply=${apply.toFixed(1)}ms unattributed=${Math.max(0, timing.duration - known).toFixed(1)}ms ` +
    `longtasks=[${distribution(timing.longtasks.map((entry) => entry.duration))}] ` +
    `loaf=[${frameDiagnostics(timing, timing.frames)}]`,
  );
}

async function captureSingleKeystroke(page: Page): Promise<SlowKeystrokeTiming> {
  const heading = page.getByTestId("preview").locator("h1").first();
  await placeCaretInFirstLine(page);
  const before = await heading.textContent();
  if (before === null) {
    throw new Error("AC-PERF-02 preview heading is missing");
  }
  await page.evaluate(() => performance.clearMeasures("preview-latency"));
  await resetKeystrokeProbe(page);
  await page.keyboard.type("z");
  await expect(heading).toHaveText(`${before}z`, { timeout: 10_000 });
  return (await waitForKeystrokeTimings(page, 1))[0] ?? readKeystrokeTiming(page);
}

test("keystroke diagnostic rejects a missing probe installation", async () => {
  const { application, page } = await launchEditor();
  try {
    await expect(readKeystrokeTiming(page)).rejects.toThrow(
      "keystroke probe installation failed",
    );
  } finally {
    await closeEditor(application, page);
  }
});

test("keystroke diagnostic captures the live render worker", async () => {
  const { application, page } = await launchEditor(large50);
  try {
    await installKeystrokeProbe(page);
    const timing = await captureSingleKeystroke(page);
    expect(timing.id).toBeGreaterThan(0);
    expect(timing.responseStart).toBeGreaterThanOrEqual(timing.renderStart);
  } finally {
    await closeEditor(application, page);
  }
});

test("keystroke diagnostic keeps apply timing after later fill marks", async () => {
  const { application, page } = await launchEditor(large50);
  try {
    await installKeystrokeProbe(page);
    const measured = await captureSingleKeystroke(page);
    const unrelated = await page.evaluate((requestId) => {
      const probe = (window as unknown as { __keystrokeProbe: KeystrokeProbe }).__keystrokeProbe;
      const before = probe.applies.length;
      performance.mark("preview-apply-start", { detail: requestId + 1 });
      performance.mark("preview-apply-end", { detail: { id: requestId } });
      const rejected = probe.applies.length === before;
      performance.mark("preview-apply-end", { detail: { id: requestId + 1 } });
      return { rejected, id: probe.applies.at(-1)?.id };
    }, measured.id);
    expect(unrelated).toEqual({ rejected: true, id: measured.id + 1 });
    const afterFill = await readKeystrokeTiming(page);
    expect(afterFill.applyStart).toBe(measured.applyStart);
    expect(afterFill.applyEnd).toBe(measured.applyEnd);
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-PERF-02: 50 KB document keystroke latency p95 stays under 50 ms", {
  tag: "@AC-PERF-02",
  annotation: { type: "AC-PERF-02" },
}, async () => {
  await reportMacProcessLoad();
  await expectWithinBudget("AC-PERF-02 keystroke", async () => {
    let probeInstalled: Promise<void> | undefined;
    const { application, page } = await launchEditor(large50, {
      // The probe must exist before the argv open creates the render worker.
      onPage: ({ page: startupPage }) => {
        probeInstalled = installKeystrokeProbe(startupPage);
      },
    });
    try {
      if (probeInstalled === undefined) {
        throw new Error("AC-PERF-02 keystroke probe hook did not run");
      }
      await probeInstalled;
      await installKeystrokeMarkProbe(page);
      await openPreview(page, await fs.readFile(large50, "utf8").then((text) =>
        text.split("\n")[0] ?? ""));
      const diagnostics: KeystrokeDiagnostics = { frames: [], timelines: [] };
      const samples = await measureKeystrokes(
        page,
        "preview-latency",
        diagnostics,
        true,
      );
      report("AC-PERF-02 preview-latency", samples);
      reportKeystrokeDiagnostics(diagnostics);
      expect(samples).toHaveLength(SAMPLES);
      return overKeystrokeBudget(samples, 50);
    } finally {
      await closeEditor(application, page);
    }
  });
});

test("AC-PERF-07: 500 KB document keystroke latency p95 stays under 150 ms", {
  tag: "@AC-PERF-07",
  annotation: { type: "AC-PERF-07" },
}, async () => {
  await expectWithinBudget("AC-PERF-07 keystroke", async () => {
    const { application, page } = await launchEditor(large500);
    try {
      await openPreview(page, await fs.readFile(large500, "utf8").then((text) =>
        text.split("\n")[0] ?? ""));
      const samples = await measureKeystrokes(page, "preview-latency");
      report("AC-PERF-07 preview-latency", samples);
      expect(samples).toHaveLength(SAMPLES);
      return overKeystrokeBudget(samples, 150);
    } finally {
      await closeEditor(application, page);
    }
  });
});

test("AC-PERF-10: 20 MB document keystroke latency p95 stays under 100 ms", {
  tag: "@AC-PERF-10",
  annotation: { type: "AC-PERF-10" },
}, async () => {
  const firstLine = (await fs.readFile(large20, "utf8")).split("\n")[0] ?? "";
  await expectWithinBudget("AC-PERF-10 keystroke", async () => {
    const { application, page } = await launchEditor(large20);
    try {
      await openPreview(page, firstLine);
      const samples = await measureKeystrokes(page, "preview-latency");
      report("AC-PERF-10 preview-latency", samples);
      expect(samples).toHaveLength(SAMPLES);
      return overKeystrokeBudget(samples, 100);
    } finally {
      await closeEditor(application, page);
    }
  });
});

test("AC-PERF-08: one keystroke patches only the changed block under 8 ms p95", {
  tag: "@AC-PERF-08",
  annotation: { type: "AC-PERF-08" },
}, async () => {
  await expectWithinBudget("AC-PERF-08 patch", async () => {
    const { application, page } = await launchEditor(large500);
    try {
      await openPreview(page, await fs.readFile(large500, "utf8").then((text) =>
        text.split("\n")[0] ?? ""));
      const preview = page.getByTestId("preview");
      // Compare the same set of blocks: the lazy fill adds blocks after the first screen.
      await expect.poll(() => preview.evaluate(
        (element) => (element as HTMLElement).dataset["renderComplete"],
      ), { timeout: 30_000 }).toBe("true");
      const before = await preview.locator(".preview-block").allTextContents();
      const samples = await measureKeystrokes(page, "preview-patch");
      report("AC-PERF-08 preview-patch", samples);
      const after = await preview.locator(".preview-block").allTextContents();
      const changed = after.map((text, index) => text === before[index]);

      expect(samples).toHaveLength(SAMPLES);
      expect(changed.filter((unchanged) => !unchanged)).toHaveLength(1);
      return overKeystrokeBudget(samples, 8);
    } finally {
      await closeEditor(application, page);
    }
  });
});

async function startScrollProbe(page: Page): Promise<void> {
  await page.evaluate(installScrollProbe);
}

async function flingPreview(page: Page): Promise<ScrollProbeSnapshot> {
  // Drive the fling entirely inside the renderer so protocol round-trips do not
  // show up as missed frames.
  await page.evaluate(startFlingScroll);
  await expect.poll(() => page.evaluate(isScrollProbeDone), { timeout: 15_000 }).toBe(true);
  return page.evaluate(readScrollProbe);
}

function scrollFrameIntervals(frameTimes: readonly number[]) {
  return frameTimes.slice(1).flatMap((end, index) => {
    const start = frameTimes[index] as number;
    return start > 0 ? [{ start, duration: end - start }] : [];
  });
}

function slowScrollDiagnostics(
  slow: readonly { start: number; duration: number }[],
  probe: Pick<ScrollProbe, "flingStart" | "flingEnd" | "loafs"> & {
    lastApplyMarks: readonly (number | null)[];
  },
): string {
  const limit = 5;
  const intervals = slow.slice(0, limit).map(({ start, duration }) => {
    const end = start + duration;
    const loafs = probe.loafs.filter((frame) =>
      frame.start < end && frame.start + frame.duration > start
    );
    const details = frameDiagnostics({ start, duration }, loafs.slice(0, 2).map((frame) => ({
      ...frame,
      scripts: frame.scripts.slice(0, 3),
    }))) || "none";
    const omitted = loafs.length > 2 ? ` (+${String(loafs.length - 2)} more)` : "";
    return `rAF=[${start.toFixed(1)},${end.toFixed(1)}] ` +
      `duration=${duration.toFixed(1)}ms LoAF=[${details}]${omitted}`;
  });
  const timestamp = (value: number | null): string => value?.toFixed(1) ?? "missing";
  return `fling=[${timestamp(probe.flingStart)},${timestamp(probe.flingEnd)}] ` +
    `latestApply=[${probe.lastApplyMarks.map(timestamp).join(",")}]; ` +
    intervals.join("; ") +
    (slow.length > limit ? ` (+${String(slow.length - limit)} more intervals)` : "");
}

async function expectSmoothScroll(page: Page, label: string): Promise<void> {
  await traceScroll(page, label, (probes) => runSmoothScrollWithinBudget(
    label,
    {
      resetScroll: () => page.getByTestId("preview").evaluate((element) => { element.scrollTop = 0; }),
      startProbe: () => startScrollProbe(page),
      runFling: () => flingPreview(page),
      stopProbe: () => page.evaluate(stopScrollProbe),
    },
    (probe) => {
      probes.push(probe);
      const frames = scrollFrameIntervals(probe.frameTimes);
      const slow = frames.filter(({ duration }) => duration > 32);
      const slowFrames = slow.map(({ duration }) => duration);
      console.log(
        `${label}: frames=${String(frames.length)} ` +
        `maxFrame=${Math.max(...frames.map(({ duration }) => duration), 0).toFixed(1)}ms ` +
        `frames>32ms=${String(slowFrames.length)} ` +
        `longtasks=${String(probe.longtasks.length)} ` +
        `longtaskDurations=[${distribution(probe.longtasks)}] ` +
        `maxScrollStep=${Math.max(...probe.scrollSteps, 0).toFixed(1)}ms`,
      );
      console.log(
        `${label} LoAF attribution: ` +
        `${frameDiagnostics({ start: 0, duration: Number.MAX_SAFE_INTEGER }, probe.loafs) || "none"}`,
      );
      if (slow.length > 0) {
        console.log(`${label} slow frame attribution: ${slowScrollDiagnostics(slow, probe)}`);
      }
      return slowFrames.length === 0 && probe.longtasks.length === 0
        ? null
        : `slow frames [${distribution(slowFrames)}] long tasks [${distribution(probe.longtasks)}]`;
    },
  ));
}

// The virtual GPU of the hosted macOS VM stalls the first scroll after a launch.
// Software drawing, which the measurement in PERF-response-time.md compares,
// leaves the frames of the application itself.
const SCROLL_LAUNCH = process.platform === "darwin" ? { switches: ["--disable-gpu"] } : {};

test("AC-PERF-09: fling-scrolling the 500 KB preview has no frame over 32 ms", {
  tag: "@AC-PERF-09",
  annotation: { type: "AC-PERF-09" },
}, async () => {
  const { application, page } = await launchEditor(large500, SCROLL_LAUNCH);
  try {
    await openPreview(page, await fs.readFile(large500, "utf8").then((text) =>
      text.split("\n")[0] ?? ""));
    await expect.poll(() => page.getByTestId("preview").evaluate(
      (element) => (element as HTMLElement).dataset["renderComplete"],
    ), { timeout: 30_000 }).toBe("true");
    await expectSmoothScroll(page, "AC-PERF-09 500KB scroll");
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-PERF-09: fling-scrolling the 20 MB preview has no frame over 32 ms", {
  tag: "@AC-PERF-09",
  annotation: { type: "AC-PERF-09" },
}, async () => {
  const firstLine = (await fs.readFile(large20, "utf8")).split("\n")[0] ?? "";
  const { application, page } = await launchEditor(large20, SCROLL_LAUNCH);
  try {
    const started = Date.now();
    await openPreview(page, firstLine);
    await expect.poll(() => page.getByTestId("preview").evaluate(
      (element) => (element as HTMLElement).dataset["renderComplete"],
    ), { timeout: 360_000 }).toBe("true");
    console.log(`AC-PERF-09 20MB render complete after ${String(Date.now() - started)}ms`);
    await expectSmoothScroll(page, "AC-PERF-09 20MB scroll");
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-PERF-11: a 20 MB document is editable and shows its first screen in time", {
  tag: "@AC-PERF-11",
  annotation: { type: "AC-PERF-11" },
}, async () => {
  const firstLine = (await fs.readFile(large20, "utf8")).split("\n")[0] ?? "";
  await expectWithinBudget("AC-PERF-11 open", async () => {
    const { application, page } = await launchEditor();
    try {
      await startLongTaskProbe(page);
      await expect(page.getByTestId("editor").locator(".cm-content")).toBeVisible();
      await stubOpenDialog(application, large20);
      await expect.poll(() => application.evaluate(({ Menu }) =>
        Boolean(Menu.getApplicationMenu()?.getMenuItemById("file-open"))),
      { timeout: 5_000 }).toBe(true);
      // The clock starts at the open request, not at launch.
      await page.evaluate(() => performance.mark("open-20mb-start"));
      const started = Date.now();
      const clicked = await application.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("file-open");
        if (!item) {
          return false;
        }
        item.click();
        return true;
      });
      expect(clicked).toBe(true);
      const editor = page.getByTestId("editor").locator(".cm-content");
      await expect(editor).toContainText(firstLine, { timeout: 10_000 });
      await page.evaluate(() => performance.mark("open-20mb-editable"));
      const editableAfter = Date.now() - started;
      await expect(page.getByTestId("preview").locator("h1").first()).toHaveText(
        firstLine.replace(/^#+\s*/u, ""),
        { timeout: 10_000 },
      );
      await page.evaluate(() => performance.mark("open-20mb-first-preview"));
      const previewAfter = Date.now() - started;
      const probe = await page.evaluate(() => {
        const value = (window as unknown as { __longTaskProbe?: LongTaskProbe })
          .__longTaskProbe;
        const retainedMarks = performance.getEntriesByType("mark").map((entry) => ({
          name: entry.name,
          start: entry.startTime,
        }));
        return {
          longtasks: value?.longtasks ?? [],
          marks: [...(value?.marks ?? []), ...retainedMarks],
          frames: value?.frames ?? [],
        };
      });
      console.log(
        `AC-PERF-11 20MB open: editable=${String(editableAfter)}ms ` +
        `firstPreview=${String(previewAfter)}ms`,
      );
      console.log(`AC-PERF-11 phases: ${phaseSummary(probe.marks)}`);
      console.log(
        `AC-PERF-11 LoAF attribution: ` +
        markedFrameDiagnostics(
          probe.marks,
          probe.frames,
          "open-20mb-start",
          "open-20mb-first-preview",
        ),
      );
      return editableAfter < 1_500 && previewAfter < 1_000
        ? null
        : `editable ${String(editableAfter)} ms, first preview ${String(previewAfter)} ms`;
    } finally {
      await closeEditor(application, page);
    }
  });
});

// Independent observations only. The two budget tests above still decide AC-PERF-09.
for (const size of ["500KB", "20MB"]) {
  test(`Compare preview and editor motion in one window (${size})`, async () => {
    const file = size === "500KB" ? large500 : large20;
    const heading = (await fs.readFile(file, "utf8")).split("\n")[0] ?? "";
    const { application, page } = await launchEditor(file, SCROLL_LAUNCH);
    try {
      await openPreview(page, heading);
      const preview = page.getByTestId("preview");
      await expect.poll(() => preview.evaluate(
        (element) => (element as HTMLElement).dataset["renderComplete"],
      ), { timeout: 360_000 }).toBe("true");
      const position = () => page.evaluate(() => ({
        editor: document.querySelector<HTMLElement>(".cm-scroller")!.scrollTop,
        preview: document.querySelector<HTMLElement>("#preview")!.scrollTop,
        enabled: localStorage.getItem("syncScroll.enabled") !== "false",
      }));
      // A and C scroll both panes. B and D keep the editor at the top.
      // C and D disable blinking without changing the selection.
      const cursorState = () => page.evaluate(() => {
        const layer = document.querySelector<HTMLElement>("#editor .cm-cursorLayer")!;
        const caret = layer.querySelector(".cm-cursor-primary")?.getBoundingClientRect();
        const pane = layer.closest(".cm-scroller")!.getBoundingClientRect();
        return {
          active: document.hasFocus(),
          visibility: document.visibilityState,
          visible: !!caret && caret.bottom > pane.top && caret.top < pane.bottom,
          focused: !!layer.closest(".cm-focused"),
          empty: layer.matches(":empty"),
          animations: layer.getAnimations().length,
          blinking: getComputedStyle(layer).animationName !== "none",
        };
      });
      for (const arm of ["A1", "B1", "C1", "D1", "D2", "C2", "B2", "A2"]) {
        const enabled = /^[AC]/.test(arm);
        const start = 0;
        // Reset both panes in independent mode before every observation.
        if ((await position()).enabled) await clickMenuItem(application, "view-sync-scroll");
        await expect.poll(async () => (await position()).enabled).toBe(false);
        // A queued reset scroll must be delivered before sync is enabled.
        await page.evaluate(async ({ start, arm }) => {
          const editor = document.querySelector<HTMLElement>(".cm-scroller")!;
          document.getElementById("cursor-experiment")?.remove();
          if (/^[CD]/.test(arm)) {
            const style = document.createElement("style");
            style.id = "cursor-experiment";
            style.textContent = "#editor .cm-cursorLayer { animation: none !important; }";
            document.head.append(style);
          }
          await Promise.all([".cm-scroller", "#preview"].map((selector) => {
            const pane = document.querySelector<HTMLElement>(selector)!;
            const target = pane === editor ? start : 0;
            if (pane.scrollTop === target) return Promise.resolve();
            return new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error("Missing reset scroll")), 2_000);
              pane.addEventListener("scroll", () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
              pane.scrollTop = target;
            });
          }));
        }, { start, arm });
        await expect.poll(position).toEqual({ editor: start, preview: 0, enabled: false });
        if (enabled) await clickMenuItem(application, "view-sync-scroll");
        await expect.poll(position).toEqual({ editor: start, preview: 0, enabled });
        const before = await cursorState();
        const label = `pair ${size} ${arm}`;
        await traceScroll(page, label, async (probes) => {
          await startScrollProbe(page);
          try {
            const probe = await flingPreview(page);
            probes.push(probe);
            const end = await position();
            const after = await cursorState();
            console.log(label, JSON.stringify({
              end, start, before, after, steps: probe.scrollSteps.length, tasks: probe.longtasks,
            }));
            for (const state of [before, after]) {
              if (state.focused) expect(state.blinking).toBe(!/^[CD]/.test(arm));
            }
            expect(end.enabled).toBe(enabled);
            expect(end.preview).toBeGreaterThan(0);
            if (enabled) expect(end.editor).toBeGreaterThan(0);
            else expect(end.editor).toBe(start);
          } finally {
            await page.evaluate(stopScrollProbe);
          }
        });
      }
    } finally {
      await closeEditor(application, page);
    }
  });
}
