type MeasuredLine = { top: number; bottom: number; text: string };

function checkGeometry(lines: readonly MeasuredLine[], message: string): void {
  if (lines.some((line) => !Number.isFinite(line.top) || !Number.isFinite(line.bottom))) {
    throw new Error(message);
  }
}

function lineNumberFor(line: MeasuredLine, gutters: readonly MeasuredLine[]): number {
  const matches = gutters.filter((gutter) => gutter.bottom > gutter.top &&
    Math.abs(gutter.top - line.top) <= 1 && /^[1-9]\d*$/.test(gutter.text));
  if (matches.length !== 1) throw new Error("Missing or ambiguous editor line number");
  return Number(matches[0]?.text);
}

function visibleLines(viewport: { top: number; bottom: number }, lines: readonly MeasuredLine[]): MeasuredLine[] {
  if (!Number.isFinite(viewport.top) || !Number.isFinite(viewport.bottom) ||
      viewport.bottom <= viewport.top) throw new Error("Invalid editor viewport");
  checkGeometry(lines, "Invalid editor line geometry");
  const visible = lines.filter((line) => line.bottom > viewport.top && line.top < viewport.bottom);
  const first = visible[0];
  if (first === undefined || first.bottom <= first.top ||
      visible.some((line, index) => index > 0 && line.top <= first.top)) {
    throw new Error("Missing or ambiguous visible editor line");
  }
  return visible;
}

export function visibleEditorSourceLine(
  source: readonly string[], viewport: { top: number; bottom: number },
  lines: readonly MeasuredLine[], gutters: readonly MeasuredLine[],
): number {
  const visible = visibleLines(viewport, lines);
  checkGeometry(gutters, "Invalid gutter geometry");
  let firstNumber: number | undefined;
  for (const [index, line] of visible.entries()) {
    const lineNumber = lineNumberFor(line, gutters);
    if (!Number.isSafeInteger(lineNumber) || source[lineNumber - 1] !== line.text ||
        (firstNumber !== undefined && lineNumber !== firstNumber + index)) {
      throw new Error("Visible editor line does not match its source position");
    }
    firstNumber ??= lineNumber;
    if (line.text.trim().length > 0) return firstNumber;
  }
  throw new Error("Visible editor lines are empty");
}
