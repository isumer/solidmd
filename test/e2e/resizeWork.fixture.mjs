import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { build } from "vite";
import { installResizeWorkDiagnostic } from "../../src/shared/diagnostics/resizeWork.ts";
import { summarizeResizeWork } from "./resizeWorkOverlaps.ts";

const syntheticMeasurement = {
  timeOrigin: 1000, windowStart: 10, windowEnd: 80, longTaskDropped: 0,
  longTaskEntries: [[9, 54], [10, 60], [80, 55], [81, 60]],
};
const syntheticWork = {
  timeOrigin: 1000, startedAt: 9, readAt: 200, idleSupported: 1, idlePreexistingUnknown: 1,
  frameSupported: 1, frameDropped: 0, idle: [[41, 1, 9, 70], [42, null, 70, 80]],
  frames: [[10, 60, 40, 55, [[10, 30, 11, 0, 0]]]],
};

test("same-clock task overlap preserves boundaries and nested numeric signals", () => {
  const {tasks} = summarizeResizeWork(syntheticMeasurement, syntheticWork);
  assert.deepEqual(tasks.map(t => [t.start, t.duration]), [[10, 60], [80, 55]]);
  assert.deepEqual(tasks[0].idle.map(({id, kind, ms}) => [id, kind, ms]), [[41, 1, 60]]);
  assert.deepEqual(tasks[0].frames, [{ index: 0,
    index: 0, span: 60, beforeRender: 30, renderBeforeLayout: 15, layoutToFrameEnd: 15, scripts: [30],
  }]);
  assert.deepEqual(tasks[1].idle, []);
  assert.deepEqual(tasks[1].frames, []);
});

test("missing, foreign-clock, truncated and dropped observations retain explicit coverage", () => {
  for (const sample of [null, {...syntheticWork, timeOrigin: 900}]) {
    const {work, tasks} = summarizeResizeWork(syntheticMeasurement, sample);
    assert.equal(work, null);
    assert.deepEqual(tasks.map(t => [t.idleCovered, t.framesCovered, t.frames.length]), [[0, 0, 0], [0, 0, 0]]);
  }
  const {tasks} = summarizeResizeWork(syntheticMeasurement, {
    ...syntheticWork, readAt: 80, frameDropped: 2, frames: [[10, 60, 0, 0, null]],
  });
  assert.deepEqual(tasks.map(t => [t.idleCovered, t.framesCovered]), [[0, 0], [0, 0]]);
  assert.deepEqual(tasks[0].frames[0], {
    index: 0, span: 60, beforeRender: null, renderBeforeLayout: null, layoutToFrameEnd: null, scripts: null,
  });
});

test("real Chromium preserves idle handles and separates idle work from rendering signals", async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"});
  try {
    const page = await browser.newPage();
    await page.setContent("<main id=root></main>");
    await page.evaluate(installResizeWorkDiagnostic);
    const result = await page.evaluate(async () => {
      const work = window.resizeWorkDiagnostic;
      const originalCancel = window.cancelIdleCallback;
      const tasks = [];
      const collect = entries => {
        for (const entry of entries) tasks.push([entry.startTime, entry.duration]);
      };
      const observer = new PerformanceObserver(list => collect(list.getEntries()));
      const block = () => {
        const start = performance.now();
        while (performance.now() - start < 72) { /* Deliberate fixture workload. */ }
      };
      const root = document.querySelector("#root");
      root.innerHTML = "<p>Resize fixture</p>".repeat(400);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      observer.observe({type: "longtask"});
      work.start();
      const windowStart = performance.now();
      let cancelledRan = 0;
      const cancelled = requestIdleCallback(() => { cancelledRan++; });
      cancelIdleCallback(cancelled);
      let deadlineType = 0;
      let parserId = 0;
      let parserStart = 0;
      await new Promise(resolve => {
        const tagged = deadline => {
          parserStart = performance.now();
          deadlineType = Number(deadline instanceof IdleDeadline && typeof deadline.timeRemaining() === "number");
          block();
          resolve();
        };
        Object.defineProperty(tagged, "__solidmdResizeParser", { value: true });
        parserId = requestIdleCallback(tagged, {timeout: 1000});
      });
      const errorToken = new Error("fixture token");
      let caught = 0;
      let ordinaryId = 0;
      await new Promise(resolve => {
        window.addEventListener("error", event => {
          event.preventDefault();
          caught = Number(event.error === errorToken);
          resolve();
        }, {once: true});
        ordinaryId = requestIdleCallback(() => { throw errorToken; }, {timeout: 1000});
      });
      let drawingStart = 0;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          drawObserver.disconnect();
          reject(new Error("No rendering frame after fixture draw"));
        }, 8000);
        const drawObserver = new PerformanceObserver(list => {
          if (!list.getEntries().some(entry => entry.renderStart > 0 &&
            entry.styleAndLayoutStart > drawingStart && drawingStart > 0)) return;
          clearTimeout(timer);
          drawObserver.disconnect();
          resolve();
        });
        drawObserver.observe({type: "long-animation-frame"});
        requestAnimationFrame(() => {
          drawingStart = performance.now();
          root.style.width = "173px";
          block();
        });
      });
      collect(observer.takeRecords());
      observer.disconnect();
      const windowEnd = performance.now();
      const wrapper = window.requestIdleCallback;
      const snapshot = work.stop();
      const restored = Number(window.requestIdleCallback !== wrapper &&
        window.cancelIdleCallback === originalCancel && window.resizeWorkDiagnostic === undefined);
      return {measurement: {timeOrigin: performance.timeOrigin, windowStart, windowEnd, longTaskDropped: 0, longTaskEntries: tasks},
        snapshot, cancelledRan, cancelled, parserId, parserStart, ordinaryId, drawingStart, caught,
        deadlineType, restored};
    });
    const {snapshot, parserId, ordinaryId, cancelled} = result;
    assert.deepEqual([result.deadlineType, result.caught, result.restored, result.cancelledRan],
      [1, 1, 1, 0]);
    assert.deepEqual([snapshot.idleSupported, snapshot.frameSupported, snapshot.frameDropped], [1, 1, 0]);
    assert.equal(snapshot.idle.some(([id]) => id === cancelled), false);
    assert(snapshot.idle.some(([id, kind]) => id === ordinaryId && kind === null));
    assert(snapshot.idle.some(([id, kind]) => id === parserId && kind === 1));
    const {tasks} = summarizeResizeWork(result.measurement, snapshot);
    const idle = tasks.find(row => row.idle.some(({id, kind, ms}) => id === parserId && kind === 1 && ms >= 50));
    assert(idle, JSON.stringify(tasks));
    const draw = tasks.find(row => row.start <= result.drawingStart && row.start + row.duration > result.drawingStart + 50);
    assert(draw, JSON.stringify(tasks));
    assert.deepEqual(draw.idle, []);
    const rendering = draw.frames.find(frame => frame.span >= 50 && frame.renderBeforeLayout > 0);
    assert(rendering && rendering.scripts.some(ms => ms >= 50), JSON.stringify({draw, snapshot}));
    assert(snapshot.frames.some(([, , render, style]) => render > 0 && style > render));
    const leaves = value => Array.isArray(value) ? value.flatMap(leaves) :
      value !== null && typeof value === "object" ? Object.values(value).flatMap(leaves) : [value];
    assert(leaves({snapshot, tasks}).every(value => value === null || Number.isFinite(value)));
    console.log(JSON.stringify({idle: idle.idle, draw: rendering}));
  } finally {
    await browser.close();
  }
});

test("the minified Vite build labels actual CodeMirror parser idle callbacks", async () => {
  const entry = "virtual:resize-parser-fixture";
  const bundle = await build({
    logLevel: "error",
    plugins: [{
      name: "resize-parser-fixture",
      resolveId(id) {
        if (id === entry) return "\0" + entry;
      },
      load(id) {
        if (id !== "\0" + entry) return;
        return `
          import { EditorView } from "@codemirror/view";
          import { syntaxTreeAvailable } from "@codemirror/language";
          import { markdown } from "@codemirror/lang-markdown";
          window.createFixtureEditor = () => {
            const view = new EditorView({
              doc: "# Heading\\n\\nSome **Markdown** text.\\n\\n".repeat(1800),
              extensions: [markdown()],
              parent: document.body,
            });
            window.fixtureParsed = () => syntaxTreeAvailable(view.state, 40000);
          };
        `;
      },
    }],
    build: {
      write: false,
      rollupOptions: { input: entry, output: { format: "iife" } },
    },
  });
  const chunk = bundle.output.find(output => output.type === "chunk");
  assert(chunk);

  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"});
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: chunk.code });
    assert.equal(await page.evaluate(() => window.resizeWorkDiagnostic), undefined);
    await page.evaluate(installResizeWorkDiagnostic);
    await page.evaluate(() => {
      window.resizeWorkDiagnostic.start();
      window.createFixtureEditor();
    });
    await page.waitForFunction(() => window.fixtureParsed());
    const snapshot = await page.evaluate(() => window.resizeWorkDiagnostic.stop());
    assert.equal(snapshot.idlePreexistingUnknown, 1);
    assert(snapshot.idle.some(([, kind]) => kind === 1), JSON.stringify(snapshot.idle));
    console.log(JSON.stringify({ realParserCallbacks: snapshot.idle.filter(([, kind]) => kind === 1).length }));
  } finally {
    await browser.close();
  }
});
