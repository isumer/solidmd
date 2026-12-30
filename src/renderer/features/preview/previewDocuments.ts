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
  private readonly previews = new Map<string, DocumentPreview>();
  private readonly settling = new WeakMap<DocumentPreview, { epoch: number; version: number }>();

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

  display(preview: DocumentPreview): void {
    // Keep an already shown container attached: the fill pass calls this for
    // every acknowledged batch, and re-inserting the whole preview each time
    // invalidates its subtree.
    if (this.host.childNodes.length !== 1 ||
      this.host.firstChild !== preview.container) {
      this.host.replaceChildren(preview.container);
    }
    const pending = this.settling.get(preview);
    const renderComplete = pending?.epoch === preview.epoch && pending.version === preview.version
      ? "false"
      : preview.container.dataset["renderComplete"] ?? "false";
    if (this.host.dataset["renderComplete"] !== renderComplete) {
      this.host.dataset["renderComplete"] = renderComplete;
    }
  }

  displayAfterResponse(docId: string, preview: DocumentPreview, changed: boolean): void {
    if (preview.container.dataset["renderComplete"] !== "true") {
      this.settling.delete(preview);
    } else if (changed) {
      const current = this.settling.get(preview);
      if (current?.epoch !== preview.epoch || current.version !== preview.version) {
        const completion = { epoch: preview.epoch, version: preview.version };
        this.settling.set(preview, completion);
        requestAnimationFrame(() => {
          if (this.settling.get(preview) !== completion) {
            return;
          }
          this.settling.delete(preview);
          if (this.previews.get(docId) === preview &&
            preview.epoch === completion.epoch &&
            preview.version === completion.version &&
            this.host.firstChild === preview.container &&
            preview.container.dataset["renderComplete"] === "true") {
            this.host.dataset["renderComplete"] = "true";
          }
        });
      }
    }
    this.display(preview);
  }

  drop(docId: string): void {
    const preview = this.previews.get(docId);
    if (preview?.container.isConnected) {
      this.host.replaceChildren();
    }
    this.previews.delete(docId);
    this.onDiscard?.(docId);
  }

  reset(): void {
    for (const docId of this.previews.keys()) {
      this.onDiscard?.(docId);
    }
    this.previews.clear();
    this.host.replaceChildren();
  }

  show(version: ReplicatedVersion): boolean {
    const preview = this.previews.get(version.docId);
    if (!preview || preview.epoch !== version.epoch) {
      this.host.replaceChildren();
      return false;
    }
    this.display(preview);
    return preview.version >= version.version &&
      preview.container.dataset["renderComplete"] === "true";
  }
}
