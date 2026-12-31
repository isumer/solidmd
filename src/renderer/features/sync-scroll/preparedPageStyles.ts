interface InlineStyleSnapshot {
  readonly style: CSSStyleDeclaration;
  readonly value: string;
  readonly priority: string;
}

function capture(nodes: readonly HTMLElement[], property: string): InlineStyleSnapshot[] {
  return nodes.map(({ style }) => ({
    style,
    value: style.getPropertyValue(property),
    priority: style.getPropertyPriority(property),
  }));
}

function restore(snapshots: readonly InlineStyleSnapshot[], property: string): void {
  for (const { style, value, priority } of snapshots) style.setProperty(property, value, priority);
}

export class PreparedPageStyles {
  private release: (() => void) | null = null;

  constructor(
    private readonly requestFrame: (callback: FrameRequestCallback) => number,
    private readonly isActive: () => boolean,
  ) {}

  open(pages: readonly HTMLElement[], ancestors: readonly HTMLElement[]): void {
    const containment = capture(pages, "contain");
    const visibility = capture([...pages, ...ancestors], "content-visibility");
    const release = (): void => {
      if (this.release !== release) return;
      this.release = null;
      restore(containment, "contain");
      restore(visibility, "content-visibility");
    };
    this.release = release;
    // Preserve the page's layout boundary while content-visibility is forced open.
    for (const { style } of containment) style.setProperty("contain", "layout", "important");
    for (const { style } of visibility) style.setProperty("content-visibility", "visible", "important");

    // Keep the selected geometry open until the browser settles its scroll range.
    const wait = (frames: number): void => {
      this.requestFrame(() => {
        if (this.release !== release) return;
        if (frames === 1 || !this.isActive()) release();
        else wait(frames - 1);
      });
    };
    wait(3);
  }

  clear(): void {
    this.release?.();
  }
}
