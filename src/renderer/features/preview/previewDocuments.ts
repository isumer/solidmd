import type { ReplicatedVersion } from "../../core/replication";

export type BlockElements = Map<string, HTMLDivElement>;

export interface BlockLayout {
  chapter: HTMLDivElement | null;
  section: HTMLDivElement | null;
  page: HTMLDivElement | null;
  blocksInPage: number;
  pagesInSection: number;
  sectionsInChapter: number;
  pendingChapters: HTMLDivElement[];
}

export interface LineShiftRecord {
  after: string | null;
  delta: number;
  version: number;
}

export interface DocumentPreview {
  container: HTMLDivElement;
  elements: BlockElements;
  shifts: LineShiftRecord[];
  layout: BlockLayout;
  epoch: number;
  version: number;
}

interface ShiftTable {
  root: HTMLElement;
  shifts: readonly LineShiftRecord[];
}

const shiftTables = new WeakMap<HTMLElement, ShiftTable>();

export function recordShiftTable(
  element: HTMLElement,
  root: HTMLElement,
  shifts: readonly LineShiftRecord[],
): void {
  shiftTables.set(element, { root, shifts });
}

function anchorElement(root: HTMLElement, blockId: string): HTMLElement | null {
  const escaped = blockId.replaceAll('"', '\\"');
  return root.querySelector<HTMLElement>(`[data-block-id="${escaped}"]`);
}

// Resolve line shifts lazily, so patches do not rewrite every block attribute.
export function blockLine(element: HTMLElement): number {
  let line = Number(element.dataset["line"] ?? "0");
  const version = Number(element.dataset["version"] ?? "0");
  const table = shiftTables.get(element);
  for (const shift of table?.shifts ?? []) {
    if (shift.version <= version) {
      continue;
    }
    if (shift.after === null) {
      line += shift.delta;
      continue;
    }
    const anchor = table ? anchorElement(table.root, shift.after) : null;
    if (anchor && anchor !== element &&
      (anchor.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      line += shift.delta;
    }
  }
  return line;
}

export function resetLayout(layout: BlockLayout): void {
  layout.chapter = null;
  layout.section = null;
  layout.page = null;
  layout.blocksInPage = 0;
  layout.pagesInSection = 0;
  layout.sectionsInChapter = 0;
  layout.pendingChapters.length = 0;
}

function createDocumentPreview(epoch: number): DocumentPreview {
  const container = document.createElement("div");
  container.className = "preview-document";
  return {
    container,
    elements: new Map(),
    shifts: [],
    layout: {
      chapter: null,
      section: null,
      page: null,
      blocksInPage: 0,
      pagesInSection: 0,
      sectionsInChapter: 0,
      pendingChapters: [],
    },
    epoch,
    version: -1,
  };
}

export class PreviewDocuments {
  private pendingDisplay: { preview: DocumentPreview; version: number; frame: number } | undefined;
  private readonly previews = new Map<string, DocumentPreview>();

  constructor(
    private readonly host: HTMLElement,
    private readonly onDiscard?: (docId: string) => void,
  ) {}

  getOrCreate(docId: string, epoch: number): DocumentPreview {
    const current = this.previews.get(docId);
    if (current?.epoch === epoch) {
      return current;
    }
    if (current !== undefined) {
      this.onDiscard?.(docId);
    }
    const created = createDocumentPreview(epoch);
    this.previews.set(docId, created);
    return created;
  }

  display(preview: DocumentPreview, settleAfterFrame = false): void {
    const version = preview.version;
    const complete = preview.container.dataset["renderComplete"] === "true";
    if (this.pendingDisplay?.preview !== preview || this.pendingDisplay.version !== version || !complete) {
      this.cancelDisplayFrame();
    }
    // Keep an already shown container attached: the fill pass calls this for
    // every acknowledged batch, and re-inserting the whole preview each time
    // invalidates its subtree.
    if (this.host.childNodes.length !== 1 ||
      this.host.firstChild !== preview.container) {
      this.host.replaceChildren(preview.container);
    }
    if (settleAfterFrame && complete && this.pendingDisplay === undefined) {
      const pending = { preview, version, frame: 0 };
      this.pendingDisplay = pending;
      pending.frame = requestAnimationFrame(() => {
        if (this.pendingDisplay !== pending) return;
        this.pendingDisplay = undefined;
        if (this.host.firstChild === preview.container && preview.version === version &&
          preview.container.dataset["renderComplete"] === "true") {
          this.setHostComplete(true);
        }
      });
    }
    this.setHostComplete(complete && this.pendingDisplay === undefined);
  }

  private cancelDisplayFrame(): void {
    if (this.pendingDisplay === undefined) return;
    cancelAnimationFrame(this.pendingDisplay.frame);
    this.pendingDisplay = undefined;
  }

  private setHostComplete(complete: boolean): void {
    const value = complete ? "true" : "false";
    if (this.host.dataset["renderComplete"] !== value) this.host.dataset["renderComplete"] = value;
  }

  private clearDisplay(): void {
    this.cancelDisplayFrame();
    this.host.replaceChildren();
    this.setHostComplete(false);
  }

  drop(docId: string): void {
    const preview = this.previews.get(docId);
    if (preview?.container === this.host.firstChild) this.clearDisplay();
    this.previews.delete(docId);
    this.onDiscard?.(docId);
  }

  reset(): void {
    for (const docId of this.previews.keys()) {
      this.onDiscard?.(docId);
    }
    this.previews.clear();
    this.clearDisplay();
  }

  show(version: ReplicatedVersion): boolean {
    const preview = this.previews.get(version.docId);
    if (!preview || preview.epoch !== version.epoch) {
      this.clearDisplay();
      return false;
    }
    this.display(preview);
    return preview.version >= version.version &&
      preview.container.dataset["renderComplete"] === "true";
  }
}
