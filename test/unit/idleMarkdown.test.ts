// @vitest-environment jsdom
import { DocInput, language, syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDocumentState } from "../../src/renderer/core/document";
import { createEditorState } from "../../src/renderer/editor/editor";

function setup(onAdvance?: () => void) {
  const pending = new Map<number, IdleRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    pending.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelIdleCallback", (key: number) => pending.delete(key));
  const state = createEditorState("# A heading\n\n".repeat(9000), createDocumentState(), {
    onChanges: vi.fn(), onDocumentChanged: vi.fn(),
  });
  if (onAdvance) {
    const parser = state.facet(language)?.parser;
    if (!parser) throw new Error("The Markdown parser must be installed");
    const start = parser.startParse.bind(parser);
    vi.spyOn(parser, "startParse").mockImplementation((...args) => {
      const parse = start(...args);
      const advance = parse.advance.bind(parse);
      parse.advance = () => {
        onAdvance();
        return advance();
      };
      return parse;
    });
  }
  const view = new EditorView({ state });
  function run(remaining: number) {
    const current = [...pending.values()];
    pending.clear();
    current.forEach(callback => callback({ timeRemaining: () => remaining, didTimeout: false }));
  }
  return { view, pending, run };
}

describe("idle Markdown parsing", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  function firstStep(view: EditorView) {
    const parser = view.state.facet(language)?.parser;
    if (!parser) throw new Error("The Markdown parser must be installed");
    return parser.startParse(new DocInput(view.state.doc)).advance();
  }

  it("prepares a distant heading without expanding the active tree or changing selection", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { view, run, pending } = setup(() => { now += 0.005; });
    try {
      const { doc, selection } = view.state;
      const original = syntaxTree(view.state);
      expect(original.length).toBeLessThan(doc.length);
      expect(firstStep(view)).toBeNull();
      run(10);
      expect(pending.size).toBe(1);
      expect(firstStep(view)).toBeNull();
      for (let i = 0; i < 150 && pending.size; i++) run(10);
      expect(pending.size).toBe(0);
      expect(syntaxTree(view.state)).toBe(original);
      const prepared = firstStep(view);
      expect(prepared?.length).toBe(doc.length);
      expect(prepared?.resolveInner(doc.length - 4).name).toBe("ATXHeading1");
      expect(view.state.doc).toBe(doc);
      expect(view.state.selection.eq(selection)).toBe(true);
    } finally { view.destroy(); }
  });

  it("rejects a completed tree after a same-length edit", () => {
    const { view, run } = setup();
    try {
      vi.spyOn(performance, "now").mockReturnValue(performance.now());
      run(10);
      const originalLength = view.state.doc.length;
      expect(firstStep(view)?.length).toBe(originalLength);
      view.dispatch({ changes: { from: 0, to: 1, insert: "X" } });
      expect(view.state.doc.length).toBe(originalLength);
      expect(firstStep(view)).toBeNull();
      expect(syntaxTree(view.state).resolveInner(3).name).toBe("Paragraph");
    } finally { view.destroy(); }
  });

  it("yields after two milliseconds and stops after 300 ms of parser work", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { view, pending, run } = setup(() => { now++; });
    try {
      const start = now;
      run(10);
      expect(now - start).toBe(2);
      for (let i = 1; i < 150; i++) run(10);
      expect(now - start).toBe(300);
      run(10);
      expect(now - start).toBe(300);
      expect(pending.size).toBe(0);
    } finally { view.destroy(); }
  });

  it("abandons idle preparation after three seconds even without parser work", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { view, pending, run } = setup();
    try {
      now = 2999;
      run(1);
      expect(pending.size).toBe(1);
      now = 3001;
      run(10);
      expect(pending.size).toBe(0);
      expect(firstStep(view)).toBeNull();
    } finally { view.destroy(); }
  });

  it("yields to busy frames and cancels pending work on disposal", () => {
    const { view, pending, run } = setup();
    try {
      const tree = syntaxTree(view.state);
      run(1);
      expect(syntaxTree(view.state)).toBe(tree);
      expect(pending.size).toBe(1);
    } finally { view.destroy(); }
    expect(pending.size).toBe(0);
  });

  it("stops preparing an old document after a new edit", () => {
    const { view, pending, run } = setup();
    try {
      expect(pending.size).toBe(1);
      view.dispatch({ changes: { from: 0, insert: "new " } });
      const tree = syntaxTree(view.state);
      run(10);
      expect(syntaxTree(view.state)).toBe(tree);
      expect(pending.size).toBe(0);
    } finally { view.destroy(); }
  });
});
